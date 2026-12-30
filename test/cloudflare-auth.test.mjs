import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import worker from "../src/index.ts"
import { cloudflareSession, mailSetupAccess } from "../src/cloudflare-auth.ts"
import { database } from "./support/sqlite.mjs"

const origin = "https://mail.demo.workers.dev"
const account = "a".repeat(32),
  owner = "b".repeat(32)
function setup(t) {
  const env = {
    DB: database(),
    DOMAINS: "demo.com",
    SESSION_SECRET: crypto.randomUUID(),
    CF_ACCOUNT_ID: account,
    CF_ADMIN_ID: owner,
    CF_CLIENT_ID: "demo",
    CF_ADMIN_ORIGIN: origin,
  }
  t.after(() => env.DB.close())
  const api = (path, cookie = "", method = "GET", headers = {}) =>
    worker.fetch(
      new Request(origin + "/api/" + path, {
        method,
        headers: { cookie, ...headers },
      }),
      env,
    )
  const mock = {
    owner,
    account,
    codeChallenge: null,
    access: crypto.randomUUID(),
    revoked: false,
    scope: "user-details.read zone.read",
  }
  const fetcher = t.mock.method(globalThis, "fetch", (url, init) => {
    assert.equal(init.redirect, "manual")
    if (url === "https://dash.cloudflare.com/oauth2/token") {
      assert.equal(
        new URLSearchParams(init.body).get("redirect_uri"),
        origin + "/api/cloudflare/callback",
      )
      assert.equal(new URLSearchParams(init.body).get("client_id"), env.CF_CLIENT_ID)
      assert.equal(
        createHash("sha256")
          .update(new URLSearchParams(init.body).get("code_verifier"))
          .digest("base64url"),
        mock.codeChallenge,
      )
      return Promise.resolve(
        Response.json({
          token_type: "bearer",
          access_token: mock.access,
          expires_in: 3600,
          scope: mock.scope,
        }),
      )
    }
    if (url === "https://dash.cloudflare.com/oauth2/revoke") {
      mock.revoked = new URLSearchParams(init.body).get("token") === mock.access
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    assert.equal(init.headers.Authorization, "Bearer " + mock.access)
    if (url === "https://api.cloudflare.com/client/v4/user")
      return Promise.resolve(Response.json({ success: !mock.revoked, result: { id: mock.owner } }))
    assert.equal(
      url,
      "https://api.cloudflare.com/client/v4/zones?account.id=" + account + "&per_page=1",
    )
    return Promise.resolve(
      Response.json({ success: true, result: [{ account: { id: mock.account } }] }),
    )
  })
  async function start(back = "", mode = "") {
    const res = await api(
      "cloudflare/login" +
        (back ? "?returnTo=" + encodeURIComponent(back) : "") +
        (mode ? "&setup=" + mode : ""),
    )
    assert.equal(res.status, 302)
    const url = new URL(res.headers.get("location"))
    assert.equal(url.origin + url.pathname, "https://dash.cloudflare.com/oauth2/auth")
    assert.equal(url.searchParams.get("code_challenge_method"), "S256")
    const requested = url.searchParams.get("scope").split(" ")
    assert.equal(requested.includes("dns.write"), mode === "mail")
    assert.equal(requested.includes("email-routing-rule.write"), !!mode)
    mock.codeChallenge = url.searchParams.get("code_challenge")
    const header = res.headers.get("set-cookie")
    assert.match(header, /HttpOnly; Secure; SameSite=Lax/)
    return {
      back,
      requested,
      path: "cloudflare/callback?code=stub&state=" + url.searchParams.get("state"),
      flow: header.split(";")[0],
    }
  }
  return { api, env, mock, fetcher, start }
}

test("Cloudflare IDs copied in uppercase match the provider's lowercase IDs", async (t) => {
  const { env, api, start } = setup(t)
  env.CF_ACCOUNT_ID = account.toUpperCase()
  env.CF_ADMIN_ID = owner.toUpperCase()
  const { path, flow } = await start("/#setup")
  const res = await api(path, flow)
  assert.equal(res.headers.get("location"), "/#setup")
})

test("write scopes require both an explicit setup request and a matching grant", async (t) => {
  const { api, env, mock, start } = setup(t)
  const read = [
    "user-details.read",
    "zone.read",
    "zone-settings.read",
    "email-routing-address.read",
    "email-routing-rule.read",
  ]
  const route = [...read, "email-routing-rule.write"]
  const all = [
    ...route,
    "dns.read",
    "dns.write",
    "zone-settings.write",
    "email-sending.read",
    "email-sending.write",
  ]
  assert.ok(mailSetupAccess(all))
  for (const scope of all) assert.equal(mailSetupAccess(all.filter((s) => s !== scope)), false)

  async function grant({ path, flow, back }, scope) {
    mock.scope = scope
    // Appending setup to a callback must never upgrade the initial request.
    const res = await api(path + "&setup=mail", flow)
    assert.equal(res.headers.get("location"), back)
    const cookie = res.headers
      .getSetCookie()
      .find((c) => c.startsWith("__Host-ownmx="))
      .split(";")[0]
    const session = await cloudflareSession(new Request(origin, { headers: { cookie } }), env)
    return session.scopes
  }
  const ordinary = await start("/#setup")
  assert.deepEqual(ordinary.requested, read)
  assert.deepEqual(await grant(ordinary, all.join(" ")), read)
  const routing = await start("/#setup", "route")
  assert.deepEqual(routing.requested, route)
  assert.deepEqual(await grant(routing, all.join(" ")), route)
  assert.deepEqual(await grant(await start("/#setup", "route"), read.join(" ")), read)
  assert.deepEqual(await grant(await start("/#setup", "route"), undefined), read)
  const elevated = await start("/#domains", "mail")
  assert.deepEqual(elevated.requested, all)
  assert.deepEqual(await grant(elevated, all.join(" ") + " account.write"), all)
  const partial = await grant(await start("/#domains", "mail"), all.slice(0, -1).join(" "))
  assert.equal(mailSetupAccess(partial), false)
  assert.deepEqual(await grant(await start("/#domains", "mail"), undefined), read)
})

test("write consent refuses ambiguous parameters and mismatched destinations", async (t) => {
  const { api } = setup(t)
  await Promise.all(
    [
      "setup=route",
      "setup=route&returnTo=%2F%23domains",
      "setup=route&returnTo=%2Fapi%2Fcli",
      "setup=route&returnTo=%2Foauth%2Fauthorize%3Fstate%3Dtest",
      "setup=route&setup=mail&returnTo=%2F%23setup",
      "setup=route&returnTo=%2F%23setup&extra=1",
      "setup=mail",
      "setup=mail&returnTo=%2Fapi%2Fcli",
      "setup=mail&returnTo=%2Foauth%2Fauthorize%3Fstate%3Dtest",
      "setup=mail&returnTo=%2F%23setup",
      "setup=other&returnTo=%2F%23domains",
      "setup=mail&setup=mail&returnTo=%2F%23domains",
      "setup=mail&returnTo=%2F%23domains&returnTo=%2Fapi%2Fcli",
    ].map(async (params) => {
      const res = await api("cloudflare/login?" + params)
      assert.equal(res.status, 400)
      assert.equal(res.headers.has("set-cookie"), false)
      assert.equal(res.headers.has("location"), false)
    }),
  )
})

test("OAuth is mandatory and bound to the configured HTTPS origin and browser", async (t) => {
  const { api, env, start, fetcher } = setup(t)
  const { path, flow } = await start()
  const cases = [
    [path, ""],
    [path + "x", flow],
    [path + "&code=2", flow],
    [path + "&error=denied", flow],
    [path + "&iss=https://wrong.test", flow],
  ]
  await Promise.all(
    cases.map(async ([url, cookie]) => {
      const res = await api(url, cookie)
      assert.ok(res.headers.get("location").startsWith("/?signin=denied&step="))
      assert.equal(res.headers.getSetCookie().length, 1)
    }),
  )
  assert.equal(fetcher.mock.callCount(), 0)
  env.CF_ADMIN_ORIGIN = "https://other.test"
  assert.equal((await api("cloudflare/login")).status, 503)
  env.CF_ADMIN_ORIGIN = origin
  delete env.CF_CLIENT_ID
  assert.deepEqual(await (await api("cloudflare/status")).json(), { enabled: false })
})
test("OAuth refuses a different user or account even with a working token", async (t) => {
  const { api, mock, start } = setup(t)
  const first = await start()
  mock.owner = "f".repeat(32)
  assert.equal(
    (await api(first.path, first.flow)).headers.get("location"),
    "/?signin=denied&step=owner",
  )
  const second = await start()
  mock.owner = owner
  mock.account = "f".repeat(32)
  assert.equal(
    (await api(second.path, second.flow)).headers.get("location"),
    "/?signin=denied&step=account",
  )
})
test("Cloudflare session is encrypted, origin checked, limited to delegated scopes and revocable", async (t) => {
  const { api, env, mock, start } = setup(t)
  const { path, flow } = await start()
  const res = await api(path, flow)
  assert.equal(res.headers.get("location"), "/#setup")
  const header = res.headers.getSetCookie().find((c) => c.startsWith("__Host-ownmx="))
  assert.match(header, /HttpOnly; Secure; SameSite=Strict; Max-Age=1800/)
  assert.ok(!header.includes(mock.access))
  const cookie = header.split(";")[0]
  assert.equal((await (await api("state", cookie)).json()).setup.cloudflare, true)
  assert.equal((await api("state", cookie + "X")).status, 401)
  assert.equal((await api("state", cookie, "GET", { authorization: "Bearer bad" })).status, 401)
  assert.equal((await api("aliases", cookie, "POST")).status, 403)
  assert.equal((await api("session", cookie, "POST", { origin })).status, 405)
  assert.equal((await api("mcp/grants", cookie)).status, 403)
  assert.equal(
    (await api("cloudflare/route?address=a@demo.com", cookie, "POST", { origin })).status,
    403,
  )
  assert.equal(
    (
      await api("cloudflare/route", cookie, "GET", {
        authorization: "Bearer " + env.SESSION_SECRET,
      })
    ).status,
    401,
  )
  const saved = env.SESSION_SECRET
  env.SESSION_SECRET = crypto.randomUUID()
  assert.equal((await api("state", cookie)).status, 401)
  env.SESSION_SECRET = saved
  assert.equal((await api("session", cookie, "DELETE", { origin })).status, 200)
  assert.ok(mock.revoked)
  assert.equal((await api("state", cookie)).status, 401)
})

test("only a Cloudflare owner can issue a non-renewable bounded CLI session", async (t) => {
  const { api, env, start, mock } = setup(t)
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const { path, flow } = await start("/api/cli")
  const response = await api(path, flow)
  assert.match(await response.text(), /href="\/api\/cli"/)
  const cookie = response.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-ownmx="))
    .split(";")[0]
  assert.match(await (await api("cli")).text(), /Sign in with Cloudflare/)
  assert.match(await (await api("cli", cookie)).text(), /Create CLI session/)
  function issue(options, body = "decision=issue") {
    return worker.fetch(
      new Request(origin + "/api/cli", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin,
          cookie,
          ...options,
        },
        body,
      }),
      env,
    )
  }
  assert.equal((await issue({ cookie: "" })).status, 403)
  assert.equal((await issue({ origin: "https://wrong.example" })).status, 403)
  assert.equal((await issue({}, "decision=no")).status, 403)
  const page = await issue({})
  assert.equal(page.headers.get("cache-control"), "no-store")
  assert.equal(page.headers.get("x-frame-options"), "DENY")
  const html = await page.text()
  const token = />(ownmx_cli_[A-Za-z0-9+/=]+)<\/textarea>/.exec(html)?.[1]
  assert.ok(token)
  assert.ok(!html.includes(mock.access) && !html.includes(env.SESSION_SECRET))
  const headers = { authorization: "Bearer " + token }
  const state = () => api("state", "", "GET", headers)
  assert.equal((await state()).status, 200)
  assert.equal((await issue(headers)).status, 403)
  assert.equal((await api("cloudflare/route", "", "GET", headers)).status, 403)
  assert.equal((await api("session", "", "DELETE", headers)).status, 403)
  assert.equal((await api("state", "__Host-ownmx=" + token.slice("ownmx_cli_".length))).status, 401)
  env.CF_ADMIN_ID = "e".repeat(32)
  assert.equal((await state()).status, 401)
  env.CF_ADMIN_ID = owner
  t.mock.timers.tick(900000)
  assert.equal((await state()).status, 401)
  assert.equal((await api("state", cookie)).status, 200)
  const late = await (await issue({})).text()
  headers.authorization = "Bearer " + />(ownmx_cli_[A-Za-z0-9+/=]+)<\/textarea>/.exec(late)[1]
  t.mock.timers.tick(900000)
  assert.equal((await state()).status, 401)
})

test("sign-in preserves only approved local destinations and fails closed without configuration", async (t) => {
  const { api, env, start } = setup(t)
  await Promise.all(
    [
      "//example.org/",
      "https://example.org",
      "/api/session",
      '/oauth/authorize?x="a',
      "/oauth/authorize?x=" + "a".repeat(2000),
    ].map(async (invalid) => {
      assert.equal(
        (await api("cloudflare/login?returnTo=" + encodeURIComponent(invalid))).status,
        400,
      )
    }),
  )
  const rules = await start("/#rules")
  assert.equal((await api(rules.path, rules.flow)).headers.get("location"), "/#rules")
  const mcp = await start("/oauth/authorize?state=opaque&client_id=ownmx-chatgpt")
  const page = await api(mcp.path, mcp.flow)
  assert.match(
    await page.text(),
    /href="\/oauth\/authorize\?state=opaque&amp;client_id=ownmx-chatgpt"/,
  )
  const old = crypto.randomUUID()
  env.ADMIN_TOKEN = old
  assert.equal((await api("state", "", "GET", { authorization: "Bearer " + old })).status, 401)
  delete env.SESSION_SECRET
  assert.equal((await api("state")).status, 503)
  assert.equal((await api("cloudflare/login")).status, 503)
})

test("owner lookup discloses only the caller's ID and never opens the admin portal", async (t) => {
  const { api, env, mock, fetcher } = setup(t)
  assert.equal((await api("cloudflare/identify")).status, 401)
  delete env.CF_ADMIN_ID
  assert.deepEqual(await (await api("cloudflare/status")).json(), { enabled: false })
  const state = await api("state")
  assert.equal(state.status, 503)
  assert.equal((await state.json()).setup, "owner")
  assert.equal((await api("cloudflare/login")).status, 503)
  assert.equal((await api("cloudflare/identify?setup=mail")).status, 503)
  const begin = await api("cloudflare/identify")
  assert.equal(begin.status, 302)
  const query = new URL(begin.headers.get("location")).searchParams
  assert.equal(query.get("scope"), "user-details.read")
  mock.codeChallenge = query.get("code_challenge")
  const cookie = begin.headers.get("set-cookie").split(";")[0]
  const path = "cloudflare/callback?code=stub&state=" + query.get("state")
  const res = await api(path, cookie)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("cache-control"), "no-store")
  const body = await res.text()
  assert.ok(body.includes(owner))
  assert.match(body, /wrangler\.jsonc/)
  assert.match(body, /Variables and Secrets/)
  assert.ok(!body.includes(mock.access) && !body.includes(account))
  assert.equal(mock.revoked, true)
  assert.equal(fetcher.mock.callCount(), 3)
  assert.equal(res.headers.getSetCookie().length, 1)
  assert.match(res.headers.get("set-cookie"), /^__Host-ownmx-flow=;/)
  assert.equal((await api("state", cookie)).status, 503)
  env.CF_ADMIN_ID = owner
  const replay = await api(path, cookie)
  assert.match(replay.headers.get("location"), /signin=denied/)
  assert.equal((await api("state", cookie)).status, 401)
  assert.equal(fetcher.mock.callCount(), 3)
})

test("an incomplete or malformed installation stays locked without disclosing IDs", async (t) => {
  const { api, env } = setup(t)
  env.CF_ADMIN_ID = "invalid"
  const res = await api("state")
  assert.equal(res.status, 503)
  assert.deepEqual(await res.json(), {
    error: "Finish Cloudflare sign-in configuration.",
    setup: "client",
  })
  assert.equal((await api("cloudflare/identify")).status, 503)
  delete env.CF_ADMIN_ID
  env.CF_ADMIN_ORIGIN = "https://other.example.com"
  assert.equal((await api("cloudflare/identify")).status, 503)
})
