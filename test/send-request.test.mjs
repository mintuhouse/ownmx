import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { database } from "./support/sqlite.mjs"
import { aliasesApi } from "../src/aliases.ts"
import { scheduled } from "../src/journal.ts"

const message = {
  address: "one@example.org",
  to: "private@example.net",
  subject: "fixture subject",
  text: "private text",
}
const key = "test-request-123"
async function setup(t) {
  const folder = mkdtempSync(join(tmpdir(), "ownmx-key-"))
  const file = join(folder, "copy.sqlite")
  const env = {
    DB: database(file),
    DOMAINS: "example.org",
    SESSION_SECRET: crypto.randomUUID(),
    CF_ACCOUNT_ID: "a".repeat(32),
    CF_EMAIL_TOKEN: "fixture",
  }
  t.after(() => {
    env.DB.close()
    rmSync(folder, { recursive: true, force: true })
  })
  await env.DB.prepare(`INSERT INTO aliases(address,destinations,enabled,provider,send_api) VALUES
 ('one@example.org','["recipient@example.net"]',1,'cloudflare',1),
 ('two@example.org','["recipient@example.net"]',1,'cloudflare',1)`).run()
  const provider = t.mock.method(globalThis, "fetch", () =>
    Response.json({ success: true, result: { message_id: "sample", queued: [message.to] } }),
  )
  function send(id = key, body = message) {
    const headers = { "Content-Type": "application/json" }
    if (id !== null) headers["Idempotency-Key"] = id
    return aliasesApi(
      new Request("https://admin.example.org/api/send", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
      "/api/send",
      env,
    )
  }
  return { env, provider, send, file }
}

test("concurrent and replayed API submissions call the provider once and store no raw mail", async (t) => {
  const { env, provider, send, file } = await setup(t)
  const answers = await Promise.all([send(), send(), send()])
  assert.equal(answers.filter((r) => !r.headers.get("Idempotency-Replayed")).length, 1)
  assert.equal(provider.mock.callCount(), 1)
  env.DB.close()
  env.DB = database(file)
  const replay = await send()
  assert.equal(replay.status, 202)
  assert.equal(replay.headers.get("Idempotency-Replayed"), "true")
  assert.equal((await send(key, { ...message, text: "different" })).status, 409)
  assert.equal((await send("bad key!")).status, 400)
  assert.equal(provider.mock.callCount(), 1)
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM route_events").first()).n, 1)
  const row = await env.DB.prepare("SELECT * FROM send_requests").first()
  for (const secret of [key, ...Object.values(message)])
    assert.ok(!JSON.stringify(row).includes(secret))
  assert.equal((await send(key, { ...message, address: "two@example.org" })).status, 202)
  env.SESSION_SECRET = crypto.randomUUID()
  assert.equal((await send()).status, 409)
  await env.DB.prepare("UPDATE aliases SET send_api=0").run()
  assert.equal((await send()).status, 403)
  assert.equal(provider.mock.callCount(), 2)
})

test("uncertain and suppressed submissions are remembered, keys expire, and unkeyed sends stay independent", async (t) => {
  const { env, provider, send } = await setup(t)
  provider.mock.mockImplementationOnce(() => {
    throw new Error("unknown")
  })
  assert.equal((await (await send()).json()).outcome, "unknown")
  assert.equal((await (await send()).json()).outcome, "unknown")
  provider.mock.mockImplementationOnce(() =>
    Response.json({ success: false, errors: [{ code: 10205 }] }, { status: 400 }),
  )
  assert.equal((await (await send("suppressed")).json()).outcome, "suppressed")
  assert.equal((await (await send("suppressed")).json()).outcome, "suppressed")
  assert.equal(provider.mock.callCount(), 2)
  await env.DB.prepare("UPDATE send_requests SET expires_at=0").run()
  assert.equal((await send()).status, 202)
  await scheduled({}, env)
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM send_requests").first()).n, 1)
  assert.equal((await send(null)).status, 202)
  assert.equal((await send(null)).status, 202)
  assert.equal(provider.mock.callCount(), 5)
})

test("failure to persist a receipt keeps the reservation and never replays the send", async (t) => {
  const { env, provider, send } = await setup(t)
  t.mock.method(console, "warn", () => {})
  await env.DB.prepare(
    "CREATE TRIGGER break_receipt BEFORE UPDATE ON send_requests BEGIN SELECT RAISE(ABORT,'test'); END",
  ).run()
  assert.equal((await send()).status, 202)
  assert.equal((await (await send()).json()).outcome, "unknown")
  assert.equal(provider.mock.callCount(), 1)
})

test("pausing an alias during reservation blocks the submission even if it is later resumed", async (t) => {
  const { env, provider, send } = await setup(t)
  await env.DB.prepare(
    "CREATE TRIGGER pause_during_claim AFTER INSERT ON send_requests BEGIN UPDATE aliases SET enabled=0; END",
  ).run()
  assert.equal((await send()).status, 409)
  await env.DB.prepare("UPDATE aliases SET enabled=1").run()
  assert.equal((await (await send()).json()).outcome, "unknown")
  assert.equal(provider.mock.callCount(), 0)
})
