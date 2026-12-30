import assert from "node:assert/strict"
import test from "node:test"
import { stateAliases } from "../src/aliases.ts"
import { issueCli } from "../src/cloudflare-auth.ts"
import worker from "../src/index.ts"
import { configureCloudflare } from "./support/session.mjs"
import { database } from "./support/sqlite.mjs"

async function setup(t) {
  const origin = "https://admin.example.org"
  const env = { DB: database(), SESSION_SECRET: crypto.randomUUID() }
  t.after(() => env.DB.close())
  configureCloudflare(env, origin)
  const authorization = "Bearer " + (await issueCli(env, Infinity)).token
  const request = new Request(origin + "/api/state", { headers: { authorization } })
  return { env, state: async () => (await worker.fetch(request, env)).json() }
}

test("first-run state skips alias and collector reads before a domain is connected", async (t) => {
  const { env, state } = await setup(t)
  const reads = t.mock.method(env.DB, "prepare")
  const result = await state()
  assert.deepEqual(result.aliases, [])
  assert.deepEqual(result.dmarcDomains, [])
  for (const call of reads.mock.calls) {
    assert.doesNotMatch(
      call.arguments[0],
      /\b(aliases|effective_aliases|inbound_rules|dmarc_collectors)\b/i,
    )
  }
})

test("state reads only scoped aliases and password indicators, preserving disconnect checks", async (t) => {
  const { env, state } = await setup(t)
  env.DOMAINS = "static.example"
  await env.DB.prepare(
    "INSERT INTO connected_domains VALUES (?, 'busy.example'), (?, 'empty.example'), (?, 'legacy.example')",
  )
    .bind(env.CF_ACCOUNT_ID, env.CF_ACCOUNT_ID, env.CF_ACCOUNT_ID)
    .run()
  await env.DB.prepare(
    `INSERT INTO aliases(address, destinations, enabled, provider, secret) VALUES
     ('a@BUSY.example', '["a@example.org"]', 1, 'ses', 'private'),
     ('b@static.example', '["b@example.org"]', 0, NULL, NULL),
     ('bad..name@legacy.example', '["b@example.org"]', 0, NULL, NULL),
     ('c@outside.example', '["private@example.org"]', 1, NULL, NULL)`,
  ).run()
  await env.DB.prepare(
    "INSERT INTO dmarc_collectors VALUES ('static.example', 'a'), ('outside.example', 'b')",
  ).run()
  const result = await state()
  assert.deepEqual(result.disconnectableDomains, ["empty.example"])
  assert.deepEqual(result.dmarcDomains, ["static.example"])
  assert.deepEqual(
    result.aliases.map(({ address, hasPassword }) => [address, hasPassword]),
    [
      ["a@BUSY.example", true],
      ["b@static.example", false],
    ],
  )
  const rows = await stateAliases(env, result.domains)
  // Even malformed legacy records still occupy the domain and prevent disconnect.
  assert.equal(rows.length, 3)
  for (const row of rows) assert.ok(!Object.hasOwn(row, "secret"))
})

test("state counts enabled rules even when the target is paused or expired", async (t) => {
  const { env, state } = await setup(t)
  env.DOMAINS = "example.org"
  await env.DB.prepare(
    `INSERT INTO aliases(address, destinations, enabled, expires_at) VALUES
     ('expired@example.org', '["inbox@example.net"]', 1, 1),
     ('paused@example.org', '["inbox@example.net"]', 0, NULL),
     ('unused@example.org', '["inbox@example.net"]', 1, NULL)`,
  ).run()
  await env.DB.prepare(
    `INSERT INTO inbound_rules(domain, kind, pattern, target, priority, enabled) VALUES
     ('example.org', 'regex', 'private-[0-9]+', 'expired@example.org', 1, 1),
     ('example.org', 'wildcard', 'private-*', 'paused@example.org', 2, 1),
     ('example.org', 'wildcard', 'private-old*', 'paused@example.org', 3, 0),
     ('example.org', 'catchall', '*', 'paused@example.org', 4, 1),
     ('example.org', 'wildcard', 'private-test*', 'unused@example.org', 5, 0)`,
  ).run()
  const { aliases } = await state()
  const [expired, paused, unused] = aliases
  assert.equal(expired.enabled, false)
  assert.deepEqual(expired.ruleUsage, { count: 1, catchAll: false })
  assert.equal(paused.enabled, false)
  assert.deepEqual(paused.ruleUsage, { count: 2, catchAll: true })
  assert.ok(!Object.hasOwn(unused, "ruleUsage"))
  assert.doesNotMatch(JSON.stringify(aliases), /private-/)
})
