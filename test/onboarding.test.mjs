import assert from "node:assert/strict"
import test from "node:test"
import { issueCli } from "../src/cloudflare-auth.ts"
import { cloudflareInboxes } from "../src/cloudflare-route.ts"
import worker from "../src/index.ts"
import { browserSession } from "./support/session.mjs"
import { database } from "./support/sqlite.mjs"

const origin = "https://admin.example.org"
const discovery = "/api/cloudflare/domains"
const alias = {
  address: "hello@selected.org",
  enabled: true,
  destinations: ["private@external.org"],
  provider: null,
}

async function setup(t, inboxPages) {
  const env = { DB: database(), SESSION_SECRET: crypto.randomUUID(), MCP_ORIGIN: origin }
  t.after(() => env.DB.close())
  const browser = { origin, cookie: await browserSession(t, env, origin) }
  const cli = { authorization: "Bearer " + (await issueCli(env, Infinity)).token }
  t.mock.restoreAll()
  const zones = ["other.org", "selected.org"].map((name) => ({
    name,
    account: { id: env.CF_ACCOUNT_ID },
    status: "active",
  }))
  const calls = t.mock.fn()
  t.mock.method(globalThis, "fetch", async (input, init) => {
    if (input === "https://api.cloudflare.com/client/v4/user")
      return Response.json({ success: true, result: { id: env.CF_ADMIN_ID } })
    calls()
    const url = new URL(input)
    if (inboxPages && url.pathname.endsWith("/email/routing/addresses")) {
      assert.equal(url.origin, "https://api.cloudflare.com")
      assert.equal(
        url.pathname,
        "/client/v4/accounts/" + env.CF_ACCOUNT_ID + "/email/routing/addresses",
      )
      assert.equal(init.method, "GET")
      assert.equal(init.redirect, "manual")
      const page = Number(url.searchParams.get("page"))
      return Response.json({
        success: true,
        result: inboxPages[page - 1],
        result_info: {
          page,
          total_pages: inboxPages.length,
          total_count: inboxPages.flat().length,
        },
      })
    }
    assert.equal(url.origin + url.pathname, "https://api.cloudflare.com/client/v4/zones")
    assert.equal(init.method, "GET")
    const name = url.searchParams.get("name")
    const result = name ? zones.filter((zone) => zone.name === name) : zones
    return Response.json({
      success: true,
      result,
      result_info: { page: 1, total_count: result.length },
    })
  })
  const request = (path, body, headers = browser, method = body ? "POST" : "GET") =>
    worker.fetch(
      new Request(origin + path, {
        method,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      env,
    )
  return { env, request, cli, calls }
}

test("only the browser owner can list verified external inboxes across pages", async (t) => {
  const path = "/api/cloudflare/inboxes"
  const verified = "2026-01-01T00:00:00Z"
  const pages = [
    [
      { email: "inbox@external.org", verified, id: "private" },
      { email: "pending@external.org", verified: null },
      { email: "invalid", verified },
      { email: "loop@STATIC.ORG", verified },
    ],
    [
      { email: "bad@external.org", verified: "pending" },
      { email: alias.address, verified },
      { email: "Second@external.org", verified },
    ],
  ]
  const { env, request, cli, calls } = await setup(t, pages)
  const get = new Request(origin + path)
  env.DOMAINS = "static.org"
  assert.equal((await request(path, undefined, cli)).status, 403)
  assert.equal((await request(path, undefined, {})).status, 401)
  assert.equal((await request(path, {})).status, 405)
  assert.equal((await request(path + "?account=other")).status, 400)
  assert.equal((await cloudflareInboxes(get, env, "token", ["zone.read"])).status, 403)
  assert.equal(calls.mock.callCount(), 0)
  assert.equal((await request(discovery, { domain: "selected.org" })).status, 201)
  const response = await request(path)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  assert.deepEqual(await response.json(), {
    inboxes: ["inbox@external.org", "Second@external.org"],
  })
  assert.equal(calls.mock.callCount(), 3)
  pages[0] = []
  const incomplete = await cloudflareInboxes(get, env, "token", ["email-routing-address.read"])
  assert.equal(incomplete.status, 502)
  assert.doesNotMatch(await incomplete.text(), /external.org|private/)
})

test("an empty deployment can onboard through OAuth and use only the selected zone for forwarding and MCP", async (t) => {
  const { env, request, cli, calls } = await setup(t)
  const selected = { domain: "selected.org" }
  assert.equal((await request(discovery, undefined, {})).status, 401)
  assert.equal((await request(discovery, undefined, cli)).status, 403)
  assert.equal((await request(discovery, selected, cli)).status, 403)
  assert.equal(calls.mock.callCount(), 0)
  const list = await (await request(discovery)).json()
  assert.deepEqual(
    list.zones.map(({ domain }) => domain),
    ["other.org", "selected.org"],
  )
  assert.deepEqual((await (await request("/api/state")).json()).domains, [])
  assert.equal((await request("/api/aliases", alias)).status, 400)
  assert.equal((await request(discovery, selected)).status, 201)
  assert.equal((await request("/api/aliases", alias)).status, 201)
  const other = "hello@other.org"
  assert.equal((await request("/api/aliases", { ...alias, address: other })).status, 400)
  const state = await (await request("/api/state")).json()
  assert.deepEqual(state.domains, ["selected.org"])
  assert.deepEqual(
    state.aliases.map(({ address }) => address),
    [alias.address],
  )
  assert.equal(env.DOMAINS, undefined)

  const delivered = []
  const rejected = []
  const message = {
    forward: async (to) => delivered.push(to),
    setReject: (reason) => rejected.push(reason),
  }
  await worker.email({ ...message, to: alias.address }, env)
  await worker.email({ ...message, to: other }, env)
  assert.deepEqual(delivered, alias.destinations)
  assert.deepEqual(rejected, ["Recipient unavailable"])

  const grant = await (await request("/api/mcp/grants", {}, cli)).json()
  const rpc = await request(
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_status", arguments: {} },
    },
    { authorization: "Bearer " + grant.token },
  )
  const { result } = await rpc.json()
  assert.deepEqual(result.structuredContent.domains, ["selected.org"])
  assert.equal(result.structuredContent.enabled, 1)
  assert.equal(calls.mock.callCount(), 2)
})

// Load the domain list, then let a second session change it before the
// Worker finishes reading the alias request body.
function concurrentWrite(env, cli, method, change, duringRead) {
  const body = new ReadableStream(
    {
      async pull(controller) {
        await duringRead()
        controller.enqueue(new TextEncoder().encode(JSON.stringify(change)))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  return worker.fetch(
    new Request(origin + "/api/aliases", {
      method,
      headers: { ...cli, "content-type": "application/json" },
      body,
      duplex: "half",
    }),
    env,
  )
}

for (const method of ["POST", "PUT"]) {
  test(method + " cannot save a loop if a domain is added during an alias request", async (t) => {
    const { env, request, cli } = await setup(t)
    assert.equal((await request(discovery, { domain: "selected.org" })).status, 201)
    if (method === "PUT") assert.equal((await request("/api/aliases", alias)).status, 201)
    let added
    const change = { ...alias, destinations: ["user@OTHER.ORG"] }
    const response = await concurrentWrite(env, cli, method, change, async () => {
      added = await request(discovery, { domain: "other.org" })
    })
    assert.equal(added?.status, 201)
    assert.equal(response.status, 409)
    const state = await (await request("/api/state")).json()
    assert.deepEqual(
      state.aliases.map((row) => row.destinations),
      method === "PUT" ? [alias.destinations] : [],
    )
  })
}

test("the owner can disconnect an empty imported domain and reconnect it later", async (t) => {
  const { env, request, cli, calls } = await setup(t)
  env.DOMAINS = "manual.example"
  const selected = { domain: "selected.org" }
  const remove = (headers) => request(discovery, selected, headers, "DELETE")
  const state = async () => (await request("/api/state")).json()
  assert.equal((await request(discovery, selected)).status, 201)
  assert.deepEqual((await state()).importedDomains, ["selected.org"])
  assert.deepEqual((await state()).disconnectableDomains, ["selected.org"])
  assert.equal((await remove(cli)).status, 403)
  assert.equal((await remove({ origin })).status, 401)
  assert.equal((await remove()).status, 200)
  assert.equal(calls.mock.callCount(), 1)
  assert.deepEqual((await state()).domains, ["manual.example"])
  assert.deepEqual((await state()).importedDomains, [])
  assert.deepEqual((await state()).disconnectableDomains, [])
  assert.equal((await request("/api/aliases", alias)).status, 400)
  assert.equal((await request(discovery, selected)).status, 201)
  assert.equal((await request("/api/aliases", alias)).status, 201)
  const rule = {
    ...selected,
    target: alias.address,
    kind: "catchall",
    pattern: "*",
    priority: 1,
    enabled: true,
  }
  assert.equal((await request("/api/rules", rule)).status, 201)
  assert.deepEqual((await state()).importedDomains, ["selected.org"])
  assert.deepEqual((await state()).disconnectableDomains, [])
  assert.equal((await remove()).status, 409)
  assert.deepEqual((await state()).domains, ["manual.example", "selected.org"])
  assert.equal((await (await request("/api/rules?domain=selected.org")).json()).rules.length, 1)
  const deleted = await request("/api/aliases", { address: alias.address }, undefined, "DELETE")
  assert.equal(deleted.status, 200)
  assert.deepEqual((await state()).disconnectableDomains, ["selected.org"])
  assert.equal((await remove()).status, 200)
  assert.equal(calls.mock.callCount(), 2)
})

test("a reserved DMARC collector blocks disconnect even on a domain with no aliases", async (t) => {
  const { env, request } = await setup(t)
  const domain = "selected.org"
  const state = async () => (await request("/api/state")).json()
  const collect = (enabled) => request("/api/dmarc", { domain, enabled }, undefined, "PUT")
  const remove = () => request(discovery, { domain }, undefined, "DELETE")
  assert.equal((await request(discovery, { domain })).status, 201)
  assert.deepEqual((await state()).disconnectableDomains, [domain])
  await env.DB.prepare("INSERT INTO dmarc_collectors VALUES ('hidden.example', 'private')").run()
  assert.equal((await collect(true)).status, 200)
  const active = await state()
  assert.deepEqual(active.dmarcDomains, [domain])
  assert.deepEqual(active.disconnectableDomains, [])
  assert.equal((await remove()).status, 409)
  assert.equal((await collect(false)).status, 200)
  assert.deepEqual((await state()).dmarcDomains, [])
  assert.deepEqual((await state()).disconnectableDomains, [domain])
  assert.equal((await remove()).status, 200)
})

test("an in-flight alias creation cannot restore an orphaned sender after disconnect", async (t) => {
  const { env, request, cli } = await setup(t)
  const selected = { domain: "selected.org" }
  assert.equal((await request(discovery, selected)).status, 201)
  let removed
  const response = await concurrentWrite(env, cli, "POST", alias, async () => {
    removed = await request(discovery, selected, undefined, "DELETE")
  })
  assert.equal(removed?.status, 200)
  assert.equal(response.status, 409)
  assert.equal(await env.DB.prepare("SELECT address FROM aliases").first(), null)
})

test("alias removal waits for an owned or pending route to disconnect", async (t) => {
  const { env, request, calls } = await setup(t)
  env.DOMAINS = "selected.org"
  assert.equal((await request("/api/aliases", alias)).status, 201)
  await env.DB.prepare(
    `INSERT INTO route_ownership(address, account_id, zone_id, worker, operation)
     VALUES (?, ?, ?, 'ownmx', 'operation')`,
  )
    .bind(alias.address, env.CF_ACCOUNT_ID, "c".repeat(32))
    .run()
  const remove = () => request("/api/aliases", { address: alias.address }, undefined, "DELETE")
  const pending = await remove()
  assert.equal(pending.status, 409)
  assert.match((await pending.json()).error, /Disconnect.*Setup/)
  await env.DB.prepare("UPDATE route_ownership SET rule_id='example', snapshot='{}'").run()
  assert.equal((await remove()).status, 409)
  assert.equal((await env.DB.prepare("SELECT address FROM aliases").first()).address, alias.address)
  await env.DB.prepare("DELETE FROM route_ownership").run()
  assert.equal((await remove()).status, 200)
  assert.equal(await env.DB.prepare("SELECT address FROM aliases").first(), null)
  assert.equal((await remove()).status, 200)
  assert.equal(calls.mock.callCount(), 0)
})

test("ordinary browser and CLI sessions cannot activate or tear down mail", async (t) => {
  const { request, cli, calls } = await setup(t)
  const path = "/api/cloudflare/mail"
  const payload = { domain: "selected.org" }
  const responses = await Promise.all([
    request(path, payload),
    request(path, payload, cli),
    request(path, payload, cli, "DELETE"),
  ])
  assert.deepEqual(
    responses.map((r) => r.status),
    [403, 403, 403],
  )
  assert.equal(calls.mock.callCount(), 0)
})
