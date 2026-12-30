import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { eventRequest, publish, retry } from "../src/events.ts"
import { callbackWarning } from "../src/grants.ts"
import { database } from "./support/sqlite.mjs"

const alias = "alerts@example.org"
const secret = (n) => "whsec_" + Buffer.alloc(32, n).toString("base64")
const delivery = {
  mode: "webhook",
  url: "https://chatgpt.com/callback/test_key",
  secret: secret(1),
}
const subscription = { name: "mail.forwarded", arguments: { alias }, delivery, cursor: null }

function setup(t, path) {
  const env = {
    DB: database(path),
    SESSION_SECRET: crypto.randomUUID(),
    DOMAINS: "example.org",
    MCP_WEBHOOK_ORIGINS: "https://chatgpt.com",
    MCP_ORIGIN: "https://example.org",
  }
  t.after(() => env.DB.close())
  const run = (sql, ...values) =>
    env.DB.prepare(sql)
      .bind(...values)
      .run()
  const first = (sql) => env.DB.prepare(sql).first()
  const grant = (id = "test") =>
    run(
      `INSERT INTO mcp_grants(id,expires_at,resource,access_hash)
    VALUES (?,unixepoch()+864000,'https://example.org/mcp',?)`,
      id,
      crypto.randomUUID(),
    )
  const calls = []
  const handler = {
    verify: (body) => Response.json({ challenge: body.challenge }),
    deliver: () => new Response(null, { status: 204 }),
  }
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body)
    calls.push({ url, ...options })
    return body.type === "verification" ? handler.verify(body) : handler.deliver(body)
  })
  const subscribe = (overrides = {}, id = "test") =>
    eventRequest(env, id, "events/subscribe", { ...subscription, ...overrides })
  const unsubscribe = (id = "test") =>
    eventRequest(env, id, "events/unsubscribe", {
      ...subscription,
      delivery: { mode: "webhook", url: delivery.url },
    })
  const fire = async (address = alias, name = subscription.name) => {
    const event = {
      eventId: crypto.randomUUID(),
      name,
      timestamp: new Date().toISOString(),
      cursor: null,
      data: { alias: address, action: "forward", succeeded: 1, failed: 0 },
    }
    await run(
      "INSERT INTO route_events(event_id,payload,delivery_resource) VALUES (?,?,'https://example.org/mcp')",
      event.eventId,
      JSON.stringify(event),
    )
    await publish(env, event)
    return event
  }
  return { env, first, run, grant, calls, handler, subscribe, unsubscribe, fire }
}

function signed(call, id, keys = [1]) {
  assert.equal(call.redirect, "manual")
  assert.equal(call.method, "POST")
  assert.equal(call.url, delivery.url)
  assert.equal(call.headers["Content-Type"], "application/json")
  assert.equal(call.headers["X-MCP-Subscription-Id"], id)
  const message =
    call.headers["webhook-id"] + "." + call.headers["webhook-timestamp"] + "." + call.body
  const signatures = keys.map(
    (n) => "v1," + createHmac("sha256", Buffer.alloc(32, n)).update(message).digest("base64"),
  )
  assert.equal(call.headers["webhook-signature"], signatures.join(" "))
}

test("event catalog and signed challenge protect callback and filter by alias", async (t) => {
  const { env, grant, subscribe, calls, first, fire, unsubscribe } = setup(t)
  await grant()
  const {
    result: { events },
  } = await eventRequest(env, "test", "events/list", {})
  assert.deepEqual(
    events.map((e) => e.name),
    ["mail.forwarded", "mail.failed", "mail.submitted", "alias.changed"],
  )
  const { result } = await subscribe()
  assert.equal(result.cursor, null)
  assert.equal(result.truncated, false)
  assert.equal(
    (await subscribe({ arguments: { alias: alias.toUpperCase() } })).result.id,
    result.id,
  )
  assert.equal(calls.length, 1)
  signed(calls[0], result.id)
  assert.equal(JSON.parse(calls[0].body).type, "verification")
  const row = JSON.stringify(await first("SELECT * FROM mcp_subscriptions"))
  assert.ok(!row.includes(delivery.secret) && !row.includes("test_key"))
  await fire("other@example.org")
  await fire(alias, "mail.failed")
  assert.equal(calls.length, 1)
  await unsubscribe("anotherGrant")
  const event = await fire()
  assert.equal(calls.length, 2)
  signed(calls[1], result.id)
  assert.equal(calls[1].headers["webhook-id"], event.eventId)
  assert.deepEqual(JSON.parse(calls[1].body), event)
  assert.deepEqual(await unsubscribe(), { result: {} })
  assert.deepEqual(await unsubscribe(), { result: {} })
  await fire()
  assert.equal(calls.length, 2)
})

test("reject invalid schemas, unapproved and malformed origins before contacting a callback", async (t) => {
  const { grant, subscribe, calls, env } = setup(t)
  await grant()
  await Promise.all(
    [
      { arguments: { alias: "oops@example.net" } },
      { arguments: { all: true } },
      { ttlMs: -1 },
      { name: "new" },
      { cursor: "old" },
      { delivery: { ...delivery, secret: "whsec_a" } },
      { delivery: { ...delivery, secret: "whsec_" + Buffer.alloc(65).toString("base64") } },
    ].map(async (invalid) => {
      assert.equal((await subscribe(invalid)).error.code, -32602)
    }),
  )
  env.MCP_WEBHOOK_ORIGINS += ",https://127.0.0.1,https://example.org"
  await Promise.all(
    [
      "http://chatgpt.com/",
      "https://127.0.0.1/",
      "https://chatgpt.com:9001/",
      "https://chatgpt.com@example.org/",
      "https://a.b@example.org/",
      "https://example.org/",
      "https://chatgpt.com\\@example.org/",
      "https://chatgpt.com/test#fragment",
      "https://999999999999/",
      "https://../",
      "https://999.999.999.999/",
      "https://xn--/",
    ].map(async (url) => {
      const { error } = await subscribe({ delivery: { ...delivery, url } })
      assert.equal(error.code, -32015)
      assert.deepEqual(error.data, { reason: "origin_not_allowed" })
    }),
  )
  const other = await subscribe({
    delivery: { ...delivery, url: "https://api.openai.com/private?key=redacted" },
  })
  assert.deepEqual(other.error.data, {
    reason: "origin_not_allowed",
    requestedOrigin: "https://api.openai.com",
  })
  assert.equal(calls.length, 0)
})

test("challenge rejection, redirect, oversized echo and timeout never activate delivery", async (t) => {
  const { grant, handler, subscribe, calls, first } = setup(t)
  await grant()
  handler.verify = () => Response.json({ challenge: "wrong" })
  assert.equal((await subscribe()).error.data.reason, "challenge_failed")
  handler.verify = () => Response.redirect("https://example.org/")
  assert.equal((await subscribe()).error.code, -32015)
  handler.verify = (body) => Response.json({ ...body, noise: "a".repeat(2048) })
  assert.equal((await subscribe()).error.code, -32015)
  handler.verify = () => {
    throw new DOMException("Timed out", "TimeoutError")
  }
  assert.equal((await subscribe()).error.data.reason, "timeout")
  assert.equal(new Set(calls.map((c) => JSON.parse(c.body).challenge)).size, 4)
  assert.equal(await first("SELECT * FROM mcp_subscriptions"), null)
})

test("refresh persists, rotates both signatures briefly and isolates verification by grant", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ownmx-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "state.sqlite")
  const { env, grant, subscribe, calls, fire, run } = setup(t, path)
  await grant()
  const { result } = await subscribe({ ttlMs: 120000 })
  assert.ok(Math.abs(Date.parse(result.refreshBefore) - Date.now() - 120000) < 3000)
  env.DB.close()
  env.DB = database(path)
  const args = { delivery: { ...delivery, secret: secret(2) } }
  assert.equal((await subscribe(args)).result.id, result.id)
  await fire()
  signed(calls[1], result.id, [2, 1])
  await run("UPDATE mcp_subscriptions SET previous_until=0, verified_at=0")
  await retry(env)
  await fire()
  signed(calls[2], result.id, [2])
  await subscribe(args)
  await grant("other")
  assert.notEqual((await subscribe(args, "other")).result.id, result.id)
  assert.equal(calls.length, 5)
  env.SESSION_SECRET = crypto.randomUUID()
  await subscribe(args)
  assert.equal(calls.length, 6)
})

test("retries survive transient errors, competing cron runs and grant revocation", async (t) => {
  const { env, grant, subscribe, calls, fire, run, handler, first } = setup(t)
  await grant()
  await subscribe()
  handler.deliver = () => new Response(null, { status: 503 })
  const event = await fire()
  const queued = () => first("SELECT * FROM mcp_deliveries")
  assert.equal((await queued()).attempts, 1)
  await retry(env)
  assert.equal(calls.length, 2)
  await run("UPDATE mcp_deliveries SET due_at=0")
  await Promise.all([retry(env), retry(env)])
  assert.equal((await queued()).attempts, 2)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].headers["webhook-id"], event.eventId)
  assert.equal(calls[2].body, calls[1].body)
  await run("DELETE FROM mcp_grants")
  assert.equal(await queued(), null)
  await fire()
  assert.equal(calls.length, 3)
})

test("stop on permanent responses, attempt cap, expired grants, or removed domain", async (t) => {
  const { env, grant, subscribe, calls, fire, run, handler, first } = setup(t)
  const queued = () => first("SELECT * FROM mcp_deliveries")
  await grant()
  await subscribe()
  assert.equal(await callbackWarning(env), null)
  handler.deliver = () => new Response(null, { status: 413 })
  await fire()
  assert.equal(await queued(), null)
  handler.deliver = () => {
    throw new Error("Unreachable")
  }
  await fire()
  await run("UPDATE mcp_deliveries SET due_at=0, attempts=4")
  await retry(env)
  assert.equal(await queued(), null)
  const warning = await callbackWarning(env)
  assert.equal(warning.count, 2)
  assert.ok(warning.latest > 0)
  assert.deepEqual(Object.keys(warning).toSorted(), ["count", "latest"])
  env.DOMAINS = "example.net"
  await fire()
  assert.equal(calls.length, 4)
  env.DOMAINS = "example.org"
  await run("UPDATE mcp_grants SET expires_at=0")
  await fire()
  assert.equal(calls.length, 4)
  await run("UPDATE mcp_grants SET expires_at=unixepoch()+3600")
  handler.deliver = () => new Response(null, { status: 410 })
  await fire()
  assert.equal(await first("SELECT * FROM mcp_subscriptions"), null)
  assert.equal(await queued(), null)
  await subscribe()
  await run("UPDATE mcp_subscriptions SET expires_at=0")
  await retry(env)
  assert.equal(await first("SELECT * FROM mcp_subscriptions"), null)
})

test("subscription cap allows renewal and filters are independent across bursts", async (t) => {
  const { grant, subscribe, calls, fire, run, handler, first } = setup(t)
  await grant()
  const { result } = await subscribe({ ttlMs: 987654321 })
  assert.ok(Math.abs(Date.parse(result.refreshBefore) - Date.now() - 604800000) < 3000)
  const results = await Promise.all(
    Array.from({ length: 15 }, (_, n) =>
      subscribe({
        arguments: { alias: "user" + n + "@example.org" },
      }),
    ),
  )
  assert.ok(results.every((response) => response.result))
  assert.equal(calls.length, 1)
  assert.equal((await subscribe({ arguments: {} })).error.code, -32000)
  assert.equal((await subscribe()).result.id, result.id)
  handler.deliver = () =>
    new Response(
      new ReadableStream({
        cancel() {
          throw new Error("Body interrupted")
        },
      }),
      { status: 202 },
    )
  await Promise.all([fire(), fire("user2@example.org"), fire("other@example.org")])
  assert.equal(calls.length, 3)
  assert.equal(await first("SELECT * FROM mcp_deliveries"), null)
  await run("DELETE FROM mcp_subscriptions")
  await subscribe({ arguments: {} })
  await fire("other@example.org")
  assert.equal(calls.length, 5)
})

test("expired subscriptions and journal deletion discard undelivered data", async (t) => {
  const { env, grant, subscribe, fire, handler, first, run, calls } = setup(t)
  await grant()
  handler.deliver = () => new Response(null, { status: 429 })
  await subscribe()
  await fire()
  const queued = () => first("SELECT * FROM mcp_deliveries")
  assert.equal((await queued()).attempts, 1)
  await run("UPDATE mcp_subscriptions SET expires_at=0")
  await subscribe()
  assert.equal(await queued(), null)
  await fire()
  await run("DELETE FROM route_events")
  assert.equal(await queued(), null)
  await fire()
  await run("UPDATE mcp_deliveries SET due_at=0")
  env.MCP_WEBHOOK_ORIGINS = "discover"
  await retry(env)
  assert.equal(await queued(), null)
  assert.equal(calls.length, 5)
})

test("journal atomically enqueues for the correct resource and cron recovers missed work", async (t) => {
  const { env, grant, subscribe, first, run, calls } = setup(t)
  await grant()
  await subscribe()
  const insert = (resource) => {
    const eventId = crypto.randomUUID()
    const payload = {
      eventId,
      name: "mail.forwarded",
      timestamp: new Date().toISOString(),
      cursor: null,
      data: { alias, action: "forward", succeeded: 1, failed: 0 },
    }
    return run(
      "INSERT INTO route_events(event_id,payload,delivery_resource) VALUES (?,?,?)",
      eventId,
      JSON.stringify(payload),
      resource,
    )
  }
  await insert(null)
  await insert("https://other.example.org/mcp")
  assert.equal(await first("SELECT * FROM mcp_deliveries"), null)
  await insert("https://example.org/mcp")
  const job = await first("SELECT * FROM mcp_deliveries")
  assert.equal(job.attempts, 0)
  await retry(env)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].headers["webhook-id"], job.event_id)
  await insert("https://example.org/mcp")
  await run("UPDATE mcp_grants SET resource='https://other.example.org/mcp'")
  await retry(env)
  assert.equal(calls.length, 2)
  assert.equal(await first("SELECT * FROM mcp_deliveries"), null)
})
