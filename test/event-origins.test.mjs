import assert from "node:assert/strict"
import test from "node:test"
import { eventRequest, publish, retry } from "../src/events.ts"
import { database } from "./support/sqlite.mjs"

// Two deployments can temporarily share a D1 binding while their origins differ.
async function setup(t) {
  const DB = database()
  t.after(() => DB.close())
  const sent = []
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body)
    if (body.type === "verification") return Response.json({ challenge: body.challenge })
    sent.push([url, body.eventId])
    return new Response(null, { status: 204 })
  })

  async function deployment(id) {
    const env = {
      DB,
      DOMAINS: "example.org",
      SESSION_SECRET: crypto.randomUUID(),
      MCP_ORIGIN: "https://" + id + ".example.org",
      MCP_WEBHOOK_ORIGINS: "https://chatgpt.com",
    }
    const resource = env.MCP_ORIGIN + "/mcp"
    const url = env.MCP_WEBHOOK_ORIGINS + "/" + id
    await DB.prepare(
      "INSERT INTO mcp_grants(id,resource,access_hash,expires_at) VALUES (?,?,?,unixepoch()+3600)",
    )
      .bind(id, resource, crypto.randomUUID())
      .run()
    const { result } = await eventRequest(env, id, "events/subscribe", {
      name: "mail.forwarded",
      delivery: { mode: "webhook", url, secret: "whsec_" + Buffer.alloc(32).toString("base64") },
    })
    assert.ok(result.id)
    async function queue(eventId) {
      const event = { eventId, name: "mail.forwarded", data: { alias: "mail@example.org" } }
      await DB.prepare(
        "INSERT INTO route_events(event_id,payload,delivery_resource) VALUES (?,?,?)",
      )
        .bind(eventId, JSON.stringify(event), resource)
        .run()
      return event
    }
    return { env, url, queue }
  }

  const old = await deployment("old")
  const current = await deployment("current")
  const pending = async () => {
    const { results } = await DB.prepare("SELECT * FROM mcp_deliveries ORDER BY event_id").all()
    return results
  }
  return { DB, sent, old, current, pending }
}

test("cron skips another origin's backlog before limiting the batch and preserves its leases", async (t) => {
  const { DB, sent, old, current, pending } = await setup(t)
  await Promise.all(Array.from({ length: 10 }, (_, index) => old.queue("old-" + index)))
  await DB.prepare("UPDATE mcp_deliveries SET due_at=0, attempts=1").run()
  const backlog = await pending()
  assert.equal(backlog.length, 10)
  await current.queue("new")
  await retry(current.env)
  assert.deepEqual(sent, [[current.url, "new"]])
  assert.deepEqual(await pending(), backlog)
  await retry(old.env)
  assert.deepEqual(await pending(), [])
  assert.deepEqual(
    sent.slice(1).toSorted((a, b) => a[1].localeCompare(b[1])),
    backlog.map((row) => [old.url, row.event_id]),
  )
})

test("immediate delivery and final-attempt cleanup respect the queued event's origin", async (t) => {
  const { DB, sent, old, current, pending } = await setup(t)
  const event = await old.queue("pending")
  const before = await pending()
  assert.equal(before.length, 1)
  await publish(current.env, event)
  assert.deepEqual(await pending(), before)
  await DB.prepare("UPDATE mcp_deliveries SET attempts=5, due_at=0").run()
  await retry(current.env)
  assert.equal((await pending()).length, 1)
  await retry(old.env)
  assert.deepEqual(await pending(), [])
  assert.deepEqual(sent, [])
})

test("subscription cleanup stays with the granting origin", async (t) => {
  const { DB, old, current } = await setup(t)
  const previous = () =>
    DB.prepare("SELECT previous FROM mcp_subscriptions WHERE grant_id='old'").first()
  await DB.prepare("UPDATE mcp_subscriptions SET previous=credentials, previous_until=0").run()
  await retry(current.env)
  assert.ok((await previous()).previous)
  await retry(old.env)
  assert.equal((await previous()).previous, null)
  await DB.prepare("UPDATE mcp_subscriptions SET expires_at=0").run()
  await retry(current.env)
  assert.ok(await previous())
  await retry(old.env)
  assert.equal(await previous(), null)
})
