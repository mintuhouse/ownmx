// Opt in with node --test test/soak/retries.test.mjs. About 35 minutes, no network.
import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import worker from "../../src/index.ts"
import { eventRequest } from "../../src/events.ts"
import { database } from "../support/sqlite.mjs"

test("real-time retry across SQLite reopenings, no duplicate mail", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ownmx-retry-"))
  const file = join(dir, "fixture.db")
  const env = {
    DB: database(file),
    SESSION_SECRET: crypto.randomUUID(),
    DOMAINS: "example.org",
    MCP_ORIGIN: "https://ownmx.example",
    MCP_WEBHOOK_ORIGINS: "https://chatgpt.com",
  }
  t.after(() => {
    env.DB.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const key = randomBytes(32)
  const attempts = []
  t.mock.method(globalThis, "fetch", async (_url, { headers, body }) => {
    const timestamp = headers["webhook-timestamp"]
    const eventId = headers["webhook-id"]
    const signature = createHmac("sha256", key)
      .update([eventId, timestamp, body].join("."))
      .digest("base64")
    assert.equal(headers["webhook-signature"], "v1," + signature)
    const event = JSON.parse(body)
    if (event.type === "verification") return Response.json({ challenge: event.challenge })
    assert.equal(event.eventId, eventId)
    attempts.push(body)
    return new Response(null, { status: attempts.length < 4 ? 503 : 204 })
  })
  const address = "mail@example.org"
  await env.DB.prepare("INSERT INTO aliases(address,destinations,enabled) VALUES(?,?,1)")
    .bind(address, '["inbox@example.net"]')
    .run()
  await env.DB.prepare(
    "INSERT INTO mcp_grants(id,expires_at,access_hash,resource) VALUES('test',unixepoch()+7200,'fake',?)",
  )
    .bind(env.MCP_ORIGIN + "/mcp")
    .run()
  const result = await eventRequest(env, "test", "events/subscribe", {
    name: "mail.forwarded",
    delivery: {
      mode: "webhook",
      url: "https://chatgpt.com/mock",
      secret: "whsec_" + key.toString("base64"),
    },
  })
  assert.ok(result.result?.id)
  const forward = t.mock.fn(async () => {})
  await worker.email({ to: address, forward }, env)
  const next = () =>
    env.DB.prepare("SELECT attempts, due_at, unixepoch() AS now FROM mcp_deliveries").first()
  async function resume(number, seconds) {
    const row = await next()
    assert.equal(row.attempts, number)
    assert.equal(attempts.length, number)
    assert.ok(Math.abs(row.due_at - row.now - seconds) <= 5)
    const due = row.due_at * 1000
    t.diagnostic("Attempt " + number + " persisted. Next due " + new Date(due).toISOString())
    env.DB.close()
    await delay(due - Date.now() - 10000)
    env.DB = database(file)
    await worker.scheduled({}, env)
    assert.equal(attempts.length, number)
    await delay(due - Date.now() + 1000)
    await Promise.all([worker.scheduled({}, env), worker.scheduled({}, env)])
    assert.equal(attempts.length, number + 1)
    assert.equal(attempts.at(-1), attempts[0])
    assert.equal(forward.mock.callCount(), 1)
  }
  await resume(1, 300)
  await resume(2, 600)
  await resume(3, 1200)
  assert.equal(await next(), null)
})
