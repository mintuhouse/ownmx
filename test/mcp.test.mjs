import { issueCli } from "../src/cloudflare-auth.ts"
import { configureCloudflare, browserSession } from "./support/session.mjs"
import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import test from "node:test"
import worker from "../src/index.ts"
import { record } from "../src/journal.ts"
import { database } from "./support/sqlite.mjs"

const origin = "https://route.example.org"
const callback = "https://chatgpt.com"
const address = "hello@example.org"
const alias = { address, enabled: true, destinations: ["private@example.net"], provider: null }
const grantPath = "/api/mcp/grants"
const initialize = {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "test", version: "1" },
}

async function setup(t) {
  const env = {
    DB: database(),
    SESSION_SECRET: randomBytes(32).toString("base64url"),
    DOMAINS: "example.org",
    MCP_ORIGIN: origin,
    MCP_WEBHOOK_ORIGINS: callback,
  }
  t.after(() => env.DB.close())
  configureCloudflare(env, origin)
  const admin = { authorization: "Bearer " + (await issueCli(env, Infinity)).token }
  const request = (path, method = "GET", data, headers = admin, ctx) =>
    worker.fetch(
      new Request(origin + path, {
        method,
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...headers,
        },
        body: typeof data === "string" ? data : JSON.stringify(data),
      }),
      env,
      ctx,
    )
  const issue = async (options = {}) => {
    const response = await request(grantPath, "POST", options)
    assert.equal(response.status, 201)
    return response.json()
  }
  const grant = await issue()
  const auth = { authorization: "Bearer " + grant.token }
  const rpc = (method, params = {}, headers = auth) =>
    request("/mcp", "POST", { jsonrpc: "2.0", id: 0, method, params }, headers)
  const call = async (name, args) => {
    const response = await rpc("tools/call", { name, arguments: args })
    const body = await response.json()
    assert.equal(body.id, 0)
    assert.equal(body.jsonrpc, "2.0")
    assert.ok(body.result)
    assert.deepEqual(JSON.parse(body.result.content[0].text), body.result.structuredContent)
    return body.result.structuredContent
  }
  return { env, admin, auth, grant, request, issue, rpc, call }
}

test("MCP and admin credentials are separate, time-limited and revocable", async (t) => {
  const { env, admin, auth, grant, request, issue, rpc } = await setup(t)
  assert.equal(grant.scope, "ownmx:read")
  assert.equal(grant.resource, origin + "/mcp")
  const unauth = await rpc("initialize", initialize, admin)
  assert.equal(unauth.status, 401)
  assert.match(unauth.headers.get("www-authenticate"), /oauth-protected-resource\/mcp/)
  assert.equal((await request("/api/state", "GET", undefined, auth)).status, 401)
  const cookie = await browserSession(t, env, origin)
  assert.equal((await request(grantPath, "POST", {}, { origin, cookie })).status, 403)
  assert.equal((await request(grantPath, "POST", {}, { cookie, authorization: "" })).status, 401)
  assert.equal((await rpc("ping", {}, { cookie })).status, 401)
  assert.equal((await request(grantPath, "POST", { expiresIn: 86401 })).status, 400)
  assert.equal((await request(grantPath, "POST", { scope: "admin" })).status, 400)
  assert.equal((await request(grantPath, "DELETE", { id: grant.id }, auth)).status, 401)
  const listing = await (await request(grantPath)).json()
  assert.equal(listing.grants[0].id, grant.id)
  assert.equal(listing.grants[0].kind, "personal")
  assert.equal(listing.grants[0].resource, grant.resource)
  assert.ok(!JSON.stringify(listing).includes(grant.token))
  const row = await env.DB.prepare("SELECT * FROM mcp_grants").first()
  assert.ok(!JSON.stringify(row).includes(grant.token))
  assert.equal((await rpc("ping")).status, 200)
  assert.deepEqual(await (await request(grantPath, "DELETE", { id: grant.id })).json(), {
    revoked: true,
  })
  assert.equal((await rpc("ping")).status, 401)
  const expiring = await issue({ expiresIn: 60 })
  await env.DB.prepare("UPDATE mcp_grants SET expires_at=unixepoch()").run()
  assert.equal((await rpc("ping", {}, { authorization: "Bearer " + expiring.token })).status, 401)
  await worker.scheduled({}, env)
  assert.equal(await env.DB.prepare("SELECT * FROM mcp_grants").first(), null)
})

test("personal tokens stay separate from OAuth revocation and cannot move to another origin", async (t) => {
  const { env, grant, auth, request, rpc } = await setup(t)
  const revoke = await request(
    "/oauth/revoke",
    "POST",
    new URLSearchParams({ client_id: "ownmx-chatgpt", token: grant.token }).toString(),
    { "content-type": "application/x-www-form-urlencoded" },
  )
  assert.equal(revoke.status, 200)
  assert.equal((await rpc("ping")).status, 200)
  env.MCP_ORIGIN = "https://other.example.org"
  const target = env.MCP_ORIGIN + "/mcp"
  await env.DB.prepare("UPDATE mcp_grants SET resource=?").bind(target).run()
  const moved = await worker.fetch(new Request(target, { headers: auth }), env)
  assert.equal(moved.status, 401)
})

test("stateless MCP negotiates versions, validates transport and rejects untrusted input", async (t) => {
  const { request, auth, rpc, env } = await setup(t)
  for (const protocolVersion of ["2025-03-26", "2025-06-18", "2025-11-25", "2099-01-01"]) {
    // oxlint-disable-next-line no-await-in-loop -- Exercise protocol negotiation in order.
    const response = await rpc("initialize", { ...initialize, protocolVersion })
    // oxlint-disable-next-line no-await-in-loop -- Each response belongs to the current handshake.
    const { result } = await response.json()
    assert.equal(
      result.protocolVersion,
      protocolVersion.startsWith("2099") ? "2025-11-25" : protocolVersion,
    )
    assert.deepEqual(result.capabilities, { tools: {}, events: {} })
  }
  const notification = await request(
    "/mcp",
    "POST",
    { jsonrpc: "2.0", method: "notifications/initialized" },
    auth,
  )
  assert.equal(notification.status, 202)
  assert.equal(await notification.text(), "")
  assert.equal((await request("/mcp", "GET", undefined, auth)).status, 405)
  assert.equal(
    (await rpc("ping", {}, { ...auth, origin: "https://elsewhere.example" })).status,
    403,
  )
  assert.equal((await rpc("ping", {}, { ...auth, "mcp-protocol-version": "unknown" })).status, 400)
  assert.equal((await rpc("ping", {}, { ...auth, "content-type": "text/plain" })).status, 415)
  assert.equal((await rpc("ping", {}, { ...auth, accept: "text/event-stream" })).status, 406)
  assert.equal((await request("/mcp", "POST", " ".repeat(32769), auth)).status, 413)
  assert.equal((await (await request("/mcp", "POST", "{", auth)).json()).error.code, -32700)
  assert.equal((await (await request("/mcp", "POST", [], auth)).json()).error.code, -32600)
  assert.equal((await (await rpc("mail/send")).json()).error.code, -32601)
  assert.equal((await (await rpc("events/list")).json()).result.events.length, 4)
  delete env.MCP_WEBHOOK_ORIGINS
  assert.deepEqual((await (await rpc("initialize", initialize)).json()).result.capabilities, {
    tools: {},
  })
  assert.equal((await (await rpc("events/list")).json()).error.code, -32601)
  delete env.MCP_ORIGIN
  assert.equal((await rpc("ping")).status, 404)
  assert.equal((await request("/.well-known/oauth-authorization-server")).status, 404)
})

test("read tools page through managed aliases only and project no private fields", async (t) => {
  const { env, request, rpc, call } = await setup(t)
  await request("/api/aliases", "POST", alias)
  await request("/api/aliases", "POST", { ...alias, address: "more@example.org", enabled: false })
  await env.DB.prepare(
    "INSERT INTO aliases(address,destinations,enabled) VALUES('removed@example.net','[\"hidden@example.com\"]',1)",
  ).run()
  const { result } = await (await rpc("tools/list")).json()
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ["get_status", "list_aliases", "preview_route", "list_events"],
  )
  assert.ok(
    result.tools.every((tool) => tool.annotations.readOnlyHint && !tool.annotations.openWorldHint),
  )
  assert.deepEqual(await call("get_status"), {
    aliases: 2,
    enabled: 1,
    domains: ["example.org"],
    providers: { cloudflare: false, ses: false },
    smtp: false,
  })
  const first = await call("list_aliases", { limit: 1 })
  assert.deepEqual(first, {
    aliases: [
      {
        address,
        enabled: true,
        provider: null,
        sendApi: false,
        sendSmtp: false,
        destinationCount: 1,
      },
    ],
    nextCursor: address,
  })
  const second = await call("list_aliases", { limit: 1, cursor: first.nextCursor })
  assert.equal(second.nextCursor, null)
  assert.equal(second.aliases[0].enabled, false)
  await Promise.all(
    [
      ["send", {}],
      ["get_status", { includeSecrets: true }],
      ["list_aliases", { limit: 0 }],
      ["preview_route", {}],
      ["preview_route", { address: [address] }],
      ["preview_route", { address: "bad..name@example.org" }],
      ["preview_route", { address: "removed@example.net" }],
      ["preview_route", { address, includePattern: true }],
      ["list_events", { name: "inbox" }],
      ["list_events", { cursor: null }],
      ["list_events", { alias: "a@example.net" }],
      ["list_events", { after: "0" }],
      ["list_aliases", JSON.parse('{"__proto__":{}}')],
    ].map(async ([name, args]) => {
      const response = await (await rpc("tools/call", { name, arguments: args })).json()
      assert.equal(response.error.code, -32602)
    }),
  )
})

test("route previews expose only the decision and never send mail or record delivery", async (t) => {
  const { env, request, call } = await setup(t)
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 500 }))
  const preview = (recipient) => call("preview_route", { address: recipient })
  assert.equal((await request("/api/aliases", "POST", alias)).status, 201)
  const rule = {
    domain: "example.org",
    kind: "wildcard",
    pattern: "hello+*",
    target: address,
    enabled: true,
    priority: 20,
  }
  assert.equal((await request("/api/rules", "POST", rule)).status, 201)
  const events = await call("list_events")
  const match = { match: "wildcard", target: address, enabled: true, blocked: null }
  const tagged = "HeLLo+orders@EXAMPLE.ORG"
  assert.deepEqual(await preview(tagged), match)
  assert.deepEqual(await preview(address), { ...match, match: "exact" })
  assert.deepEqual(await preview("unknown@example.org"), {
    match: "none",
    target: null,
    enabled: false,
    blocked: null,
  })
  env.DOMAINS += ",example.net"
  assert.deepEqual(await preview(tagged), { ...match, blocked: "loop" })
  env.DOMAINS = "example.org"
  assert.deepEqual(await call("list_events"), events)
  assert.equal((await request("/api/aliases", "PATCH", { address, enabled: false })).status, 200)
  assert.deepEqual(await preview(tagged), { ...match, enabled: false })
  assert.equal(fetch.mock.callCount(), 0)
})

test("subscription through MCP issues a signed webhook and queues only its failed delivery", async (t) => {
  const { request, env, grant, auth, rpc, call } = await setup(t)
  const key = randomBytes(32)
  const url = callback + "/test-fixture"
  const delivery = { mode: "webhook", url, secret: "whsec_" + key.toString("base64") }
  const params = { name: "mail.failed", arguments: { alias: address }, delivery }
  const sent = []
  t.mock.method(globalThis, "fetch", async (dest, options) => {
    const { headers, body } = options
    assert.equal(dest, url)
    assert.equal(options.redirect, "manual")
    const signature = createHmac("sha256", key)
      .update([headers["webhook-id"], headers["webhook-timestamp"], body].join("."))
      .digest("base64")
    assert.equal(headers["webhook-signature"], "v1," + signature)
    const event = JSON.parse(body)
    if (event.type === "verification") return Response.json({ challenge: event.challenge })
    sent.push(event)
    return new Response(null, { status: 503 })
  })
  assert.equal(
    (await request("/mcp", "POST", { jsonrpc: "2.0", method: "events/subscribe", params }, auth))
      .status,
    202,
  )
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM mcp_subscriptions").first()).n, 0)
  const subscription = await (await rpc("events/subscribe", params)).json()
  assert.ok(subscription.result.id)
  const destinations = ["one@example.net", "two@example.net"]
  assert.equal((await request("/api/aliases", "POST", { ...alias, destinations })).status, 201)
  const pending = []
  const forward = t.mock.fn(async (to) => {
    if (to === destinations[0]) throw new Error(to)
  })
  t.mock.method(console, "warn", () => {})
  const message = { to: address, from: "secret@example.com", subject: "private", forward }
  await worker.email(message, env, { waitUntil: (promise) => pending.push(promise) })
  assert.equal(pending.length, 1)
  await Promise.all(pending)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].data, { alias: address, action: "forward", succeeded: 1, failed: 1 })
  const page = await call("list_events", { name: "mail.failed", alias: address })
  assert.deepEqual(page, { events: sent, nextCursor: null })
  assert.doesNotMatch(JSON.stringify(page), /private|secret|example\.net|webhook|whsec_/)
  const list = await (await request(grantPath)).json()
  assert.equal(list.grants[0].queued, 1)
  assert.equal(list.grants[0].subscriptions, 1)
  await env.DB.prepare("UPDATE mcp_deliveries SET due_at=unixepoch()").run()
  await Promise.all([worker.scheduled({}, env), worker.scheduled({}, env)])
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[0], sent[1])
  assert.equal(forward.mock.callCount(), 2)
  await request(grantPath, "DELETE", { id: grant.id })
  assert.equal(await env.DB.prepare("SELECT * FROM mcp_deliveries").first(), null)
  assert.equal(await env.DB.prepare("SELECT * FROM mcp_subscriptions").first(), null)
  assert.equal((await rpc("events/list")).status, 401)
})

test("event checkpoints tolerate concurrent inserts, filter by domain and expire", async (t) => {
  const { request, env, call } = await setup(t)
  const page = async (query) => (await request("/api/events" + query)).json()
  assert.deepEqual(await page(""), { events: [], nextCursor: null, checkpoint: "0" })
  await request("/api/aliases", "POST", alias)
  await request("/api/aliases", "POST", alias)
  await request("/api/aliases", "PUT", { ...alias, enabled: false })
  const first = await page("?limit=1")
  assert.equal(first.events[0].data.action, "updated")
  await request("/api/aliases", "DELETE", { address })
  const second = await page("?limit=1&cursor=" + first.nextCursor)
  assert.equal(second.events[0].data.action, "created")
  assert.equal(second.nextCursor, null)
  const newest = await page("?after=" + first.checkpoint)
  assert.deepEqual(
    newest.events.map((event) => event.data.action),
    ["deleted"],
  )
  assert.equal((await page("?after=" + newest.checkpoint)).checkpoint, newest.checkpoint)
  const initial = await page("?after=0&limit=2")
  assert.equal(initial.nextCursor, first.checkpoint)
  assert.deepEqual(
    initial.events.map((event) => event.data.action),
    ["created", "updated"],
  )
  await Promise.all(
    [
      "?limit=0",
      "?limit=5&limit=4",
      "?cursor=1&after=0",
      "?cursor=-2",
      "?name=unknown",
      "?other=x",
      "?limit=51",
    ].map(async (query) => {
      assert.equal((await request("/api/events" + query)).status, 400)
    }),
  )
  assert.equal((await request("/api/events", "GET", undefined, {})).status, 401)
  env.DOMAINS = "different.example"
  assert.equal((await call("list_events")).events.length, 0)
  env.DOMAINS = "example.org"
  await env.DB.prepare("UPDATE route_events SET created_at=unixepoch()-604801").run()
  assert.equal((await page("")).events.length, 0)
  await worker.scheduled({}, env)
  assert.equal(await env.DB.prepare("SELECT seq FROM route_events").first(), null)
  await request("/api/aliases", "POST", alias)
  assert.equal((await page("?after=" + newest.checkpoint)).events.length, 1)
})

test("filtered checkpoints advance through managed events without skipping pending matches", async (t) => {
  const { request, env } = await setup(t)
  env.DOMAINS = "example.org,other.example,removed.example"
  const page = async (query) => (await request("/api/events?" + query)).json()
  await record(env, undefined, address, "forward", 0, 1)
  await record(env, undefined, "a@other.example", "forward", 1)
  await record(env, undefined, address, "submit", 0, 1)
  await record(env, undefined, "b@other.example", "forward", 1)
  await record(env, undefined, "c@removed.example", "forward", 1)
  env.DOMAINS = "example.org,other.example"
  const empty = { events: [], nextCursor: null, checkpoint: "4" }
  const start = await page("name=mail.submitted")
  assert.deepEqual(start, empty)
  await Promise.all(
    ["name=mail.failed", "alias=" + address, "domain=example.org"].map(async (filter) => {
      const first = await page(filter + "&after=0&limit=1")
      assert.equal(first.events[0].data.action, "forward")
      assert.equal(first.checkpoint, "1")
      assert.equal(first.nextCursor, "1")
      const last = await page(filter + "&after=" + first.checkpoint + "&limit=1")
      assert.equal(last.events[0].data.action, "submit")
      assert.equal(last.nextCursor, null)
      assert.equal(last.checkpoint, "4")
      assert.deepEqual(await page(filter + "&after=3"), empty)
    }),
  )
  await record(env, undefined, "b@other.example", "forward", 1)
  const poll = await page("name=mail.submitted&after=" + start.checkpoint)
  assert.deepEqual(poll, { ...empty, checkpoint: "6" })
  await env.DB.prepare("UPDATE route_events SET created_at=unixepoch()-604801 WHERE seq<6").run()
  assert.deepEqual(await page("name=mail.submitted&after=" + poll.checkpoint), poll)
})

test("Cloudflare suppression advice stays in the admin response, with no provider details", async (t) => {
  const { request, env } = await setup(t)
  env.CF_ACCOUNT_ID = "a".repeat(32)
  env.CF_EMAIL_TOKEN = "fixture"
  await request("/api/aliases", "POST", { ...alias, provider: "cloudflare" })
  const to = "someone@example.net"
  const fetch = t.mock.method(globalThis, "fetch", () =>
    Response.json(
      { success: false, errors: [{ code: 10205, message: "sensitive " + to }] },
      { status: 400 },
    ),
  )
  const result = await request("/api/send", "POST", {
    address,
    to,
    subject: "test",
    text: "private",
  })
  assert.equal(result.status, 502)
  const { error, outcome } = await result.json()
  assert.equal(outcome, "suppressed")
  assert.match(error, /Email Sending → Suppressions/)
  assert.doesNotMatch(error, /sensitive|someone|private/)
  const events = (await (await request("/api/events")).json()).events
  assert.deepEqual(events[0].data, { alias: address, action: "submit", succeeded: 0, failed: 1 })
  assert.doesNotMatch(JSON.stringify(events), /sensitive|someone|private|suppression/i)
  assert.equal(fetch.mock.callCount(), 1)
})

test("journal failures leave completed forwards and submissions successful, failure counts contain no PII", async (t) => {
  const { request, env } = await setup(t)
  env.CF_ACCOUNT_ID = "a".repeat(32)
  env.CF_EMAIL_TOKEN = "fixture"
  const payload = { address, to: "someone@example.net", subject: "private", text: "sample body" }
  await request("/api/aliases", "POST", { ...alias, provider: "cloudflare" })
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("sensitive", { status: 502 }),
  )
  const uncertain = await request("/api/send", "POST", payload)
  assert.equal(uncertain.status, 502)
  assert.equal((await uncertain.json()).outcome, "unknown")
  const events = (await (await request("/api/events")).json()).events
  assert.equal(events[0].name, "mail.failed")
  assert.deepEqual(events[0].data, { alias: address, action: "submit", succeeded: 0, failed: 1 })
  assert.doesNotMatch(JSON.stringify(events), /sensitive|example\.net|private|sample body/)
  fetch.mock.mockImplementation(async () =>
    Response.json({ success: true, result: { message_id: "id", queued: [payload.to] } }),
  )
  const warn = t.mock.method(console, "warn", () => {})
  await env.DB.prepare(
    "CREATE TRIGGER block_journal BEFORE INSERT ON route_events BEGIN SELECT RAISE(ABORT,'db failure'); END",
  ).run()
  assert.equal((await request("/api/send", "POST", payload)).status, 202)
  const forward = t.mock.fn(async () => {})
  await worker.email({ to: address, forward }, env)
  assert.equal(forward.mock.callCount(), 1)
  assert.equal(warn.mock.callCount(), 2)
})

test("retention keeps the newest 1,000 events, preserves checkpoints and prevents cross-domain reads", async (t) => {
  const { request, env } = await setup(t)
  await env.DB.prepare(`WITH RECURSIVE fixtures(n) AS (
    SELECT 1 UNION ALL SELECT n+1 FROM fixtures WHERE n<1025
  ) INSERT INTO route_events(event_id,payload)
    SELECT 'evt_'||n, json_object('eventId','evt_'||n,'name','mail.forwarded',
      'data',json_object('alias','test@example.org','action','forward','succeeded',1,'failed',0)) FROM fixtures`).run()
  const counts = await env.DB.prepare(
    "SELECT MIN(seq) AS start,COUNT(*) AS entries FROM route_events",
  ).first()
  assert.equal(counts.start, 26)
  assert.equal(counts.entries, 1000)
  const page = async (q) => (await request("/api/events?" + q)).json()
  assert.equal((await page("after=3")).possibleGap, true)
  assert.equal((await page("after=25")).possibleGap, undefined)
  assert.equal((await page("after=1026")).possibleGap, true)
  const oldest = await page("after=0&limit=50")
  assert.equal(oldest.events[0].eventId, "evt_26")
  assert.equal(oldest.checkpoint, "75")
  assert.equal(oldest.nextCursor, "75")
  const next = await page("after=" + oldest.checkpoint)
  assert.equal(next.events[0].eventId, "evt_76")
  const latest = await page("limit=1")
  assert.equal(latest.checkpoint, "1025")
  env.DOMAINS = "new.example"
  const changed = await page("after=0")
  assert.equal(changed.events.length, 0)
})
