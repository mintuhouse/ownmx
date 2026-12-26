import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import { oauth, challenge, authenticateMcp, randomSecret } from "../src/oauth.ts"
import { browserSession } from "./support/session.mjs"
import { database } from "./support/sqlite.mjs"

const origin = "https://admin.example.org"
const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect"
const resource = origin + "/mcp"
const hash = (secret) => createHash("sha256").update(secret).digest("base64")
const client_id = "ownmx-chatgpt"
const scope = "ownmx:read"

async function setup(t) {
  const env = { DB: database(), MCP_ORIGIN: origin, SESSION_SECRET: randomSecret() }
  t.after(() => env.DB.close())
  const cookie = await browserSession(t, env, origin)
  const code_verifier = randomSecret()
  const query = {
    client_id,
    redirect_uri,
    resource,
    scope,
    response_type: "code",
    state: "opaque &<script>state",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(code_verifier).digest("base64url"),
  }
  const get = (path, headers = {}) => oauth(new Request(origin + path, { headers }), env)
  const post = (path, data, headers = {}) =>
    oauth(
      new Request(origin + path, {
        method: "POST",
        headers,
        body: new URLSearchParams(data),
      }),
      env,
    )
  const path = "/oauth/authorize?" + new URLSearchParams(query)
  const approve = { decision: "approve" }
  async function consent() {
    const response = await post(path, approve, { origin, cookie })
    assert.equal(response.status, 303)
    const location = new URL(response.headers.get("Location"))
    assert.equal(location.origin + location.pathname, redirect_uri)
    assert.equal(location.searchParams.get("state"), query.state)
    assert.equal(location.searchParams.get("iss"), origin)
    const code = location.searchParams.get("code")
    assert.ok(code)
    return code
  }
  const exchange = (code, options = {}) =>
    post("/oauth/token", {
      client_id,
      resource,
      grant_type: "authorization_code",
      code,
      code_verifier,
      ...options,
    })
  const refresh = (refresh_token, options = {}) =>
    post("/oauth/token", {
      client_id,
      resource,
      grant_type: "refresh_token",
      refresh_token,
      ...options,
    })
  const check = (token, url = resource) =>
    authenticateMcp(new Request(url, { headers: { Authorization: "Bearer " + token } }), env)
  return { env, cookie, query, path, approve, get, post, consent, exchange, refresh, check }
}

test("OAuth discovery advertises only the pinned HTTPS resource and public-client PKCE", async (t) => {
  const { env, get } = await setup(t)
  const metadata = "/.well-known/oauth-protected-resource"
  const error = challenge(env)
  assert.equal(error.status, 401)
  assert.equal(
    error.headers.get("WWW-Authenticate"),
    `Bearer resource_metadata="${origin}${metadata}/mcp", scope="${scope}"`,
  )
  const res = await (await get(metadata + "/mcp")).json()
  assert.deepEqual(res, await (await get(metadata)).json())
  assert.equal(res.resource, resource)
  assert.deepEqual(res.scopes_supported, [scope])
  assert.deepEqual(res.authorization_servers, [origin])
  const issuer = await (await get("/.well-known/oauth-authorization-server")).json()
  assert.equal(issuer.issuer, origin)
  assert.deepEqual(issuer.scopes_supported, [scope])
  assert.equal(issuer.authorization_response_iss_parameter_supported, true)
  assert.deepEqual(issuer.code_challenge_methods_supported, ["S256"])
  assert.deepEqual(issuer.token_endpoint_auth_methods_supported, ["none"])
  assert.equal(await get("/api/state"), null)
  assert.equal((await oauth(new Request("https://other.example.org" + metadata), env)).status, 404)
  env.MCP_ORIGIN = undefined
  assert.equal((await get(metadata)).status, 404)
})

test("the example plugin uses the registered public client, scope and resource", () => {
  const file = new URL("../examples/plugin/.mcp.json", import.meta.url)
  const { ownmx } = JSON.parse(readFileSync(file, "utf8")).mcpServers
  const { auth } = ownmx.extensions["com.openai"]
  assert.equal(auth.client.clientId, client_id)
  assert.equal(auth.client.tokenEndpointAuthMethod, "none")
  assert.equal(auth.resource, ownmx.url)
  assert.deepEqual(auth.baseScopes, [scope])
})

test("authorization pins the client and callback before reflecting any OAuth errors", async (t) => {
  const { get, query, path } = await setup(t)
  const ask = (options) => get("/oauth/authorize?" + new URLSearchParams({ ...query, ...options }))
  assert.equal((await ask({ client_id: "other" })).status, 400)
  assert.equal((await ask({ redirect_uri: redirect_uri + "?next=x" })).status, 400)
  assert.equal((await get(path + "&scope=admin")).status, 400)
  const invalidRequests = [
    [{ scope: "ownmx:read admin" }, "invalid_scope"],
    [{ resource: "https://other.example.org/mcp" }, "invalid_target"],
    [{ response_type: "token" }, "unsupported_response_type"],
    [{ code_challenge_method: "plain" }, "invalid_request"],
    [{ code_challenge: "x" }, "invalid_request"],
  ]
  await Promise.all(
    invalidRequests.map(async ([options, error]) => {
      const response = await ask(options)
      const url = new URL(response.headers.get("Location"))
      assert.equal(url.searchParams.get("error"), error)
      assert.equal(url.searchParams.get("iss"), origin)
      assert.equal(url.searchParams.get("state"), query.state)
      assert.equal(url.searchParams.has("code"), false)
    }),
  )
})

test("consent requires same-origin explicit approval and never echoes credentials or markup", async (t) => {
  const { env, cookie, path, get, post, approve } = await setup(t)
  const page = await get(path)
  assert.equal(page.headers.get("Cache-Control"), "no-store")
  assert.match(page.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/)
  const html = await page.text()
  assert.equal(html.includes(env.SESSION_SECRET), false)
  assert.equal(html.includes("<script>"), false)
  assert.doesNotMatch(html, /password|Allow read access|name="admin"/)
  const href = html.match(/href="([^"]+)"/)[1]
  const link = new URL(href, origin)
  assert.equal(link.origin, origin)
  assert.equal(link.pathname, "/api/cloudflare/login")
  assert.equal(link.searchParams.get("returnTo"), path)
  const signedIn = await (await get(path, { cookie })).text()
  assert.match(signedIn, /Allow read access/)
  assert.doesNotMatch(signedIn, /<script>|name="admin"|password|returnTo=/)
  assert.equal(signedIn.includes(env.SESSION_SECRET), false)
  assert.equal((await post(path, approve, { cookie })).status, 403)
  assert.equal((await post(path, approve, { origin })).status, 403)
  assert.equal((await post(path, approve, { origin, cookie: cookie + "X" })).status, 403)
  assert.equal(
    (await post(path, approve, { origin, cookie, authorization: "Bearer test" })).status,
    403,
  )
  assert.equal(
    (await post(path, approve, { cookie, origin: "https://untrusted.example.org" })).status,
    403,
  )
  assert.equal(
    (await post(path, { ...approve, admin: env.SESSION_SECRET }, { origin })).status,
    403,
  )
  assert.equal((await post(path, { ...approve, admin: "old" }, { origin, cookie })).status, 403)
  assert.equal((await post(path, { ...approve, decision: "" }, { origin })).status, 400)
  assert.equal((await post(path, approve, { origin, "Content-Type": "text/plain" })).status, 400)
  assert.equal((await post(path, { ...approve, extra: "z".repeat(8192) }, { origin })).status, 400)
  const denied = await post(path, { decision: "deny" }, { origin })
  const params = new URL(denied.headers.get("Location")).searchParams
  assert.equal(params.get("error"), "access_denied")
  assert.equal(params.get("iss"), origin)
  assert.equal(await env.DB.prepare("SELECT id FROM mcp_grants").first(), null)
})

test("long OAuth state stays out of the Cloudflare login session", async (t) => {
  const { path, get, cookie } = await setup(t)
  const long = path + "&hint=" + "z".repeat(2000)
  const html = await (await get(long)).text()
  assert.match(html, /Sign in with Cloudflare in a new tab/)
  assert.doesNotMatch(html, /returnTo=|Allow read access/)
  assert.match(await (await get(long, { cookie })).text(), /Allow read access/)
})

test("approval rechecks the Cloudflare owner even after rendering the form", async (t) => {
  const { env, cookie, path, get, post, approve } = await setup(t)
  assert.match(await (await get(path, { cookie })).text(), /Allow read access/)
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: true, result: { id: "another-account" } }),
  )
  assert.equal((await post(path, approve, { origin, cookie })).status, 403)
  assert.equal(await env.DB.prepare("SELECT id FROM mcp_grants").first(), null)
})

test("PKCE binds one code to this client, callback and resource; detected reuse revokes the grant", async (t) => {
  const { env, consent, exchange, check } = await setup(t)
  const code = await consent()
  assert.equal(await check(code), null)
  assert.equal((await exchange(code, { code_verifier: randomSecret() })).status, 400)
  assert.equal((await exchange(code, { client_id: "other" })).status, 400)
  assert.equal((await exchange(code, { scope: "other:read" })).status, 400)
  assert.equal((await exchange(code, { redirect_uri: redirect_uri + "/" })).status, 400)
  assert.equal((await exchange(code, { resource: origin })).status, 400)
  const response = await exchange(code, { redirect_uri })
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  const token = await response.json()
  assert.equal(token.token_type, "Bearer")
  assert.equal(token.scope, scope)
  assert.equal(token.expires_in, 3600)
  const row = await env.DB.prepare("SELECT * FROM mcp_grants").first()
  assert.equal(await check(token.access_token), row.id)
  assert.equal(await check(token.access_token, origin + "/api/state"), null)
  assert.equal(await check(token.refresh_token), null)
  assert.equal(await check(env.SESSION_SECRET), null)
  for (const secret of [code, token.access_token, token.refresh_token, env.SESSION_SECRET])
    assert.equal(JSON.stringify(row).includes(secret), false)
  env.MCP_ORIGIN = "https://other.example.org"
  assert.equal(await check(token.access_token), null)
  assert.equal(await check(token.access_token, env.MCP_ORIGIN + "/mcp"), null)
  env.MCP_ORIGIN = origin
  assert.equal((await exchange(code)).status, 400)
  assert.equal(await check(token.access_token), null)
})

test("refresh rotates both tokens while preserving grant identity and detects older token reuse", async (t) => {
  const { env, consent, exchange, check, refresh } = await setup(t)
  const first = await (await exchange(await consent())).json()
  const id = await check(first.access_token)
  assert.ok(id)
  assert.equal((await refresh(first.refresh_token, { resource: origin })).status, 400)
  assert.equal((await refresh(first.refresh_token, { scope: "admin" })).status, 400)
  assert.equal((await refresh(first.refresh_token, { client_id: "other" })).status, 400)
  const second = await (await refresh(first.refresh_token)).json()
  assert.equal(await check(first.access_token), null)
  assert.equal(await check(second.access_token), id)
  const third = await (await refresh(second.refresh_token)).json()
  assert.equal(await check(third.access_token), id)
  assert.equal((await refresh(first.refresh_token)).status, 400)
  assert.equal(await check(third.access_token), null)
  assert.equal(await env.DB.prepare("SELECT token_hash FROM mcp_used_refresh").first(), null)
})

test("changing the saved audience cannot transfer access or refresh tokens", async (t) => {
  const { env, consent, exchange, check } = await setup(t)
  const tokens = await (await exchange(await consent())).json()
  const other = "https://other.example.org"
  const target = other + "/mcp"
  await env.DB.prepare("UPDATE mcp_grants SET resource=?").bind(target).run()
  env.MCP_ORIGIN = other
  assert.equal(await check(tokens.access_token, target), null)
  const response = await oauth(
    new Request(other + "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id,
        scope,
        resource: target,
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
      }),
    }),
    env,
  )
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { error: "invalid_grant" })
})

test("credentials stored without a client and scope binding require new approval", async (t) => {
  const { env, check, refresh } = await setup(t)
  const access = randomSecret()
  const previous = randomSecret()
  await env.DB.prepare(
    `INSERT INTO mcp_grants(id, resource, access_hash, refresh_hash, expires_at, access_expires_at)
     VALUES ('stale', ?, ?, ?, unixepoch()+300, unixepoch()+300)`,
  )
    .bind(resource, hash(access), hash(previous))
    .run()
  assert.equal(await check(access), null)
  assert.equal((await refresh(previous)).status, 400)
})

test("codes, access tokens, and refresh grants expire independently", async (t) => {
  const { env, consent, exchange, check, refresh } = await setup(t)
  const expire = () => env.DB.prepare("UPDATE mcp_grants SET expires_at=unixepoch()").run()
  const code = await consent()
  await expire()
  assert.equal((await exchange(code)).status, 400)
  const first = await (await exchange(await consent())).json()
  await env.DB.prepare(
    "UPDATE mcp_grants SET access_expires_at=unixepoch(),expires_at=unixepoch()+90",
  ).run()
  assert.equal(await check(first.access_token), null)
  const second = await (await refresh(first.refresh_token)).json()
  assert.ok(second.expires_in > 0 && second.expires_in <= 90)
  await expire()
  assert.equal(await check(second.access_token), null)
  assert.equal((await refresh(second.refresh_token)).status, 400)
})

test("revocation is idempotent and isolated to the connection", async (t) => {
  const { post, consent, exchange, check, refresh } = await setup(t)
  const one = await (await exchange(await consent())).json()
  const two = await (await exchange(await consent())).json()
  const revoke = (token) => post("/oauth/revoke", { client_id, token })
  assert.equal((await revoke(one.refresh_token)).status, 200)
  assert.equal((await revoke(one.refresh_token)).status, 200)
  assert.equal(await check(one.access_token), null)
  assert.equal((await refresh(one.refresh_token)).status, 400)
  assert.ok(await check(two.access_token))
  assert.equal((await revoke(two.access_token)).status, 200)
  assert.equal(await check(two.access_token), null)
})

test("two simultaneous code exchanges cannot produce two live grants", async (t) => {
  const { consent, exchange, check } = await setup(t)
  const code = await consent()
  const responses = await Promise.all([exchange(code), exchange(code)])
  assert.deepEqual(
    responses.map((r) => r.status).toSorted((a, b) => a - b),
    [200, 400],
  )
  const winner = await responses.find((r) => r.ok).json()
  assert.equal(await check(winner.access_token), null)
})
