import assert from "node:assert/strict"
import test from "node:test"
import { rulesApi, resolveRecipient } from "../src/rules.ts"
import { lookup } from "../src/core.ts"
import { issueCli } from "../src/cloudflare-auth.ts"
import worker from "../src/index.ts"
import { configureCloudflare } from "./support/session.mjs"
import { database } from "./support/sqlite.mjs"

const domain = "example.org"
const target = "box@example.org"
const wildcard = {
  domain,
  target,
  kind: "wildcard",
  pattern: "sales-*",
  enabled: true,
  priority: 10,
}
const regex = {
  ...wildcard,
  kind: "regex",
  pattern: "^sales-[0-9]+$",
  target: "orders@example.org",
}
const fallback = {
  ...wildcard,
  kind: "catchall",
  pattern: "*",
  target: "other@example.org",
  priority: 1,
}

async function setup(t) {
  const env = { DB: database(), DOMAINS: "example.org,example.net" }
  t.after(() => env.DB.close())
  const aliases = [
    target,
    regex.target,
    fallback.target,
    "sales-paid@example.org",
    "sales-paused@example.org",
    "box@example.net",
  ]
  await Promise.all(
    aliases.map((address) =>
      env.DB.prepare("INSERT INTO aliases(address,destinations,enabled) VALUES (?, ?, ?)")
        .bind(address, JSON.stringify(["private@example.com"]), Number(!address.includes("paused")))
        .run(),
    ),
  )
  function api(path, method = "GET", data, type = "application/json") {
    return rulesApi(
      new Request("https://demo.example/api/" + path, {
        method,
        headers: { "Content-Type": type },
        body: JSON.stringify(data),
      }),
      env,
    )
  }
  const resolve = async (address) =>
    (await api("resolve?address=" + encodeURIComponent(address))).json()
  const list = async () => (await (await api("rules?domain=" + domain)).json()).rules
  async function add(rule) {
    const res = await api("rules", "POST", rule)
    assert.equal(res.status, 201)
    return (await res.json()).id
  }
  return { api, add, resolve, list, env }
}

test("exact aliases take precedence, patterns sort by priority then creation, catch-all always last", async (t) => {
  const { api, add, resolve, list, env } = await setup(t)
  const catchId = await add(fallback)
  const first = await add({
    ...wildcard,
    target: target.toUpperCase(),
    domain: domain.toUpperCase(),
  })
  const second = await add(regex)
  assert.deepEqual(await list(), [
    { id: first, ...wildcard },
    { id: second, ...regex },
    { id: catchId, ...fallback },
  ])
  assert.deepEqual(await resolve("SALES-PAID@EXAMPLE.ORG"), {
    match: "exact",
    target: "sales-paid@example.org",
    enabled: true,
  })
  assert.deepEqual(await resolve("sales-paused@example.org"), {
    match: "exact",
    target: "sales-paused@example.org",
    enabled: false,
  })
  assert.deepEqual(await resolve("SaLeS-123@example.org"), {
    match: "wildcard",
    pattern: wildcard.pattern,
    target,
    enabled: true,
  })
  assert.deepEqual(await resolve("info+abc@example.org"), {
    match: "catchall",
    pattern: "*",
    target: fallback.target,
    enabled: true,
  })
  assert.equal((await api("rules", "PUT", { ...regex, id: second, priority: 2 })).status, 200)
  assert.deepEqual(await resolve("sales-1@example.org"), {
    match: "regex",
    pattern: regex.pattern,
    target: regex.target,
    enabled: true,
  })
  assert.equal(await lookup(env, "sales-1@example.org"), null)
  assert.equal((await api("rules", "PUT", { ...regex, id: second, enabled: false })).status, 200)
  assert.equal((await resolve("sales-1@example.org")).match, "wildcard")
  assert.equal((await api("rules", "DELETE", { domain, id: first })).status, 200)
  assert.equal((await resolve("sales-1@example.org")).match, "catchall")
  assert.equal((await api("rules", "DELETE", { domain, id: first })).status, 404)
})

test("paused targets block fallthrough and deleting the target cascades only to its patterns", async (t) => {
  const { env, add, resolve, list } = await setup(t)
  await add(wildcard)
  await add({ ...regex, priority: 3, target })
  await add(fallback)
  await env.DB.prepare("UPDATE aliases SET enabled=0 WHERE address=?").bind(target).run()
  assert.deepEqual(await resolve("sales-4@example.org"), {
    match: "regex",
    pattern: regex.pattern,
    target,
    enabled: false,
  })
  await env.DB.prepare("DELETE FROM aliases WHERE address=?").bind(target).run()
  assert.deepEqual(
    (await list()).map((r) => r.kind),
    ["catchall"],
  )
  assert.deepEqual(await resolve("sales-4@example.org"), {
    match: "catchall",
    pattern: "*",
    target: fallback.target,
    enabled: true,
  })
})

test("draft rules use the real priority and tie order without writing to the database", async (t) => {
  const { api, add, resolve, env } = await setup(t)
  const address = "sales-42@example.org"
  await add(fallback)
  const id = await add(wildcard)
  const preview = async (rule) => {
    const response = await api("rules/preview", "POST", { address, rule })
    assert.equal(response.status, 200)
    return response.json()
  }
  const changes = () => env.DB.prepare("SELECT total_changes() AS writes").first()
  const before = await resolve(address)
  const initial = await changes()
  assert.deepEqual(await preview(regex), { before, after: before })
  const first = { ...regex, priority: 2, target: "sales-paused@example.org" }
  assert.deepEqual(await preview(first), {
    before,
    after: { match: "regex", pattern: regex.pattern, target: first.target, enabled: false },
  })
  assert.deepEqual(await changes(), initial)

  await add(regex)
  const saved = await changes()
  const edit = { ...wildcard, id, target: first.target }
  assert.deepEqual(await preview(edit), {
    before,
    after: { ...before, target: first.target, enabled: false },
  })
  const disabled = { ...edit, enabled: false }
  const result = await preview(disabled)
  assert.deepEqual(await changes(), saved)
  assert.equal((await api("rules", "PUT", disabled)).status, 200)
  assert.deepEqual(result, { before, after: await resolve(address) })
})

test("only authorized previews can check an exact alias or DMARC collector", async (t) => {
  const { env } = await setup(t)
  const origin = "https://admin.example.org"
  configureCloudflare(env, origin)
  env.SESSION_SECRET = crypto.randomUUID()
  await env.DB.prepare("INSERT INTO dmarc_collectors VALUES ('example.org', 'sample')").run()
  const authorization = "Bearer " + (await issueCli(env, Infinity)).token
  const preview = (address, auth = authorization) =>
    worker.fetch(
      new Request(origin + "/api/rules/preview", {
        method: "POST",
        headers: { origin, "Content-Type": "application/json", authorization: auth },
        body: JSON.stringify({ address, rule: fallback }),
      }),
      env,
    )
  assert.equal((await preview(target, "")).status, 401)
  const paused = { match: "exact", enabled: false, target: "sales-paused@example.org" }
  const collector = { match: "dmarc", enabled: true, target: null }
  assert.deepEqual(await (await preview(paused.target)).json(), { before: paused, after: paused })
  assert.deepEqual(await (await preview("dmarc-reports@example.org")).json(), {
    before: collector,
    after: collector,
  })
})

test("DMARC previews show ordinary routing without changing the reservation or exposing reports", async (t) => {
  const { env, add, resolve } = await setup(t)
  const origin = "https://admin.example.org"
  configureCloudflare(env, origin)
  env.SESSION_SECRET = crypto.randomUUID()
  const authorization = "Bearer " + (await issueCli(env, Infinity)).token
  const url = origin + "/api/dmarc/preview?domain=example.org"
  const address = "dmarc-reports@example.org"
  const preview = async () => {
    const response = await worker.fetch(new Request(url, { headers: { authorization } }), env)
    assert.equal(response.status, 200)
    return response.json()
  }
  assert.equal((await worker.fetch(new Request(url), env)).status, 401)
  await add(fallback)
  assert.deepEqual(await preview(), {
    address,
    enabled: false,
    automatic: false,
    reports: 0,
    withoutProcessor: { match: "catchall", pattern: "*", target: fallback.target, enabled: true },
  })

  await add({ ...wildcard, pattern: "dmarc-*" })
  const withoutProcessor = { match: "wildcard", pattern: "dmarc-*", target, enabled: true }
  await env.DB.prepare(
    "INSERT INTO dmarc_collectors VALUES ('example.org','manual'), ('example.net','other')",
  ).run()
  // Disabling also erases expired summaries awaiting scheduled cleanup.
  await env.DB.prepare(`INSERT INTO dmarc_reports(generation,fingerprint,received,report)
    VALUES ('manual','one',unixepoch(),'{"reporter":"private"}'),
           ('manual','old',1,'{}'), ('other','two',unixepoch(),'{}')`).run()
  const changes = () => env.DB.prepare("SELECT total_changes() AS writes").first()
  const initial = await changes()
  assert.deepEqual(await preview(), {
    address,
    enabled: true,
    automatic: false,
    reports: 2,
    withoutProcessor,
  })
  assert.deepEqual(await changes(), initial)
  assert.equal((await resolve(address)).match, "dmarc")
})

test("DMARC previews distinguish exact conflicts and automatic collection", async (t) => {
  const { api, env } = await setup(t)
  const address = "dmarc-reports@example.org"
  await env.DB.prepare("INSERT INTO aliases(address,destinations,enabled) VALUES (?, ?, 0)")
    .bind(address, JSON.stringify(["private@example.com"]))
    .run()
  assert.deepEqual(await (await api("dmarc/preview?domain=example.org")).json(), {
    address,
    enabled: false,
    automatic: false,
    reports: 0,
    withoutProcessor: { match: "exact", target: address, enabled: false },
  })
  await env.DB.prepare(`INSERT INTO mail_setups(domain,account_id,worker,zone_id,address,destination,operation,status,reports)
    VALUES ('example.net','sample','ownmx','zone','test@example.net','private@example.com','auto','active',1)`).run()
  assert.deepEqual(await (await api("dmarc/preview?domain=example.net")).json(), {
    address: "dmarc-reports@example.net",
    enabled: true,
    automatic: true,
    reports: 0,
    withoutProcessor: { match: "none", target: null, enabled: false },
  })
})

test("rule previews reject invalid, conflicting and out-of-scope drafts", async (t) => {
  const { api, add, list } = await setup(t)
  await add(wildcard)
  const id = await add(regex)
  const rules = await list()
  await Promise.all(
    ["PUT", "DELETE", "GET"].map(async (method) => {
      const body = method === "GET" ? undefined : { domain, id }
      assert.equal((await api("rules/preview", method, body)).status, 405)
    }),
  )
  const cases = [
    [400, { ...fallback, id: null }],
    [400, { ...fallback, id: String(id) }],
    [400, { ...fallback, extra: true }],
    [400, { ...fallback, priority: 0 }],
    [400, { ...regex, pattern: "(?=bad)" }],
    [400, { ...fallback, target: "box@example.net" }],
    [400, fallback, "box@example.net"],
    [400, fallback, "box@outside.example"],
    [404, { ...fallback, target: "absent@example.org" }],
    [404, { ...fallback, id: 999 }],
    [409, { ...wildcard, pattern: "SALES-*" }],
    [409, { ...wildcard, id }],
  ]
  await Promise.all(
    cases.map(async ([status, rule, address = target]) => {
      const response = await api("rules/preview", "POST", { address, rule })
      assert.equal(response.status, status, JSON.stringify({ address, rule }))
    }),
  )
  assert.deepEqual(await list(), rules)
})

test("deletion preview excludes cascaded rules and predicts the real fallback without changing mail", async (t) => {
  const { api, add, resolve, list, env } = await setup(t)
  const address = "sales-paused@example.org"
  await add({ ...wildcard, target: address })
  await add({ ...regex, target: address, enabled: false })
  await add(fallback)
  const rules = await list()
  const path = "resolve?address=SALES-PAUSED%40EXAMPLE.ORG&preview=delete"
  const result = await (await api(path)).json()
  assert.deepEqual(result, {
    before: { match: "exact", target: address, enabled: false },
    after: { match: "catchall", pattern: "*", target: fallback.target, enabled: true },
    requiresDisconnect: false,
    removedRules: [
      { kind: "wildcard", pattern: wildcard.pattern },
      { kind: "regex", pattern: regex.pattern },
    ],
  })
  assert.deepEqual(await resolve(address), result.before)
  assert.deepEqual(await list(), rules)
  await env.DB.prepare("DELETE FROM aliases WHERE address=?").bind(address).run()
  assert.deepEqual(await resolve(address), result.after)
  assert.equal((await api(path)).status, 404)
})

test("a reserved Cloudflare route requires disconnect even before its provider ID is confirmed", async (t) => {
  const { api, env } = await setup(t)
  await env.DB.prepare(
    "INSERT INTO route_ownership(address,account_id,zone_id,worker,operation) VALUES (?, 'sample', 'demo', 'ownmx', 'test')",
  )
    .bind(target)
    .run()
  const result = await (await api("resolve?address=box@example.org&preview=delete")).json()
  assert.equal(result.requiresDisconnect, true)
})

test("deletion previews distinguish no match, paused targets and loops without falling through", async (t) => {
  const { api, add, env } = await setup(t)
  const preview = async () =>
    (await (await api("resolve?address=sales-paid@example.org&preview=delete")).json()).after
  assert.deepEqual(await preview(), { match: "none", target: null, enabled: false })
  await add(fallback)
  await add(wildcard)
  await env.DB.prepare("UPDATE aliases SET enabled=0 WHERE address=?").bind(target).run()
  const matched = { match: "wildcard", pattern: wildcard.pattern, target }
  assert.deepEqual(await preview(), { ...matched, enabled: false })
  await env.DB.prepare("UPDATE aliases SET enabled=1, destinations=? WHERE address=?")
    .bind(JSON.stringify(["loop@example.net"]), target)
    .run()
  assert.deepEqual(await preview(), { ...matched, enabled: true, blocked: "loop" })
})

test("bad patterns, invalid request shapes and cross-domain references never mutate rules", async (t) => {
  const { api, env, resolve, add, list } = await setup(t)
  const id = await add(wildcard)
  const foreign = { ...wildcard, domain: "example.net", target: "box@example.net" }
  const invalid = [
    { priority: 0 },
    { priority: 10000 },
    { priority: 1.1 },
    { priority: "5" },
    { enabled: 0 },
    { kind: "unknown" },
    { pattern: "*" },
    { pattern: "x@y" },
    { kind: "regex", pattern: "(?=bad)" },
    { kind: "catchall", pattern: "x" },
    { target: "box@example.net" },
    { target: "outside@example.com" },
    { domain: "unmanaged.org" },
    { id },
    { provider: "cloudflare" },
    { priority: undefined },
    { target: null },
  ]
  await Promise.all(
    invalid.map(async (change) => {
      assert.equal((await api("rules", "POST", { ...wildcard, ...change })).status, 400)
    }),
  )
  assert.equal(
    (await api("rules", "POST", { ...wildcard, target: "missing@example.org" })).status,
    404,
  )
  assert.equal((await api("rules", "PUT", { ...foreign, id })).status, 404)
  assert.equal((await api("rules", "DELETE", { domain: foreign.domain, id })).status, 404)
  assert.equal((await api("rules", "DELETE", { domain, id, extra: true })).status, 400)
  assert.equal((await api("rules", "PUT", { ...wildcard, id: "1" })).status, 400)
  assert.deepEqual(await resolve("sales-x@example.net"), {
    match: "none",
    target: null,
    enabled: false,
  })
  assert.deepEqual(await resolveRecipient(env, "sales-x@example.com"), {
    match: "none",
    alias: null,
  })
  assert.deepEqual(await list(), [{ ...wildcard, id }])
})

test("duplicate patterns and catch-alls are refused, including disabled rules and updates", async (t) => {
  const { api, add, list } = await setup(t)
  await add({ ...fallback, enabled: false })
  assert.equal((await api("rules", "POST", fallback)).status, 409)
  const id = await add(wildcard)
  assert.equal(
    (await api("rules", "POST", { ...wildcard, pattern: "SALES-*", target: regex.target })).status,
    409,
  )
  assert.equal((await api("rules", "PUT", { ...fallback, id })).status, 409)
  assert.equal((await list()).length, 2)
})

test("rules API validates query, JSON and method boundaries", async (t) => {
  const { api } = await setup(t)
  const paths = [
    "dmarc/preview",
    "dmarc/preview?domain=outside.example",
    "dmarc/preview?domain=example.org&domain=example.net",
    "rules",
    "rules?domain=unknown.dev",
    "rules?domain=example.org&domain=example.org",
    "resolve?address=x",
    "resolve?address=a@example.org&extra=1",
    "resolve?address=a@example.org&preview=edit",
    "resolve?address=a@example.org&preview=delete&preview=delete",
    "resolve?address=a@invalid.example&preview=delete",
    "resolve?address=a..b@example.org",
    "resolve?address=a@invalid.example",
  ]
  await Promise.all(
    paths.map(async (p) => {
      assert.equal((await api(p)).status, 400, p)
    }),
  )
  assert.equal((await api("rules", "POST", wildcard, "text/plain")).status, 415)
  assert.equal((await api("rules", "POST", "a".repeat(5000))).status, 413)
  assert.equal((await api("rules", "POST")).status, 400)
  assert.equal((await api("rules", "PATCH", {})).status, 405)
  assert.equal((await api("resolve", "POST", {})).status, 405)
  assert.equal((await api("dmarc/preview?domain=example.org", "PUT", {})).status, 405)
})

test("the 50-pattern limit is atomic and independent per domain", async (t) => {
  const { api, list, add } = await setup(t)
  const responses = await Promise.all(
    Array.from({ length: 51 }, (_, i) =>
      api("rules", "POST", { ...wildcard, pattern: "a" + i + "*" }),
    ),
  )
  assert.equal(responses.filter((r) => r.status === 201).length, 50)
  assert.equal(responses.filter((r) => r.status === 409).length, 1)
  const rules = await list()
  assert.equal(rules.length, 50)
  const preview = (rule) => api("rules/preview", "POST", { address: "a1@example.org", rule })
  assert.equal((await preview(wildcard)).status, 409)
  assert.equal((await preview({ ...rules[0], priority: 9999 })).status, 200)
  assert.equal((await api("rules", "PUT", { ...rules[0], priority: 9999 })).status, 200)
  await add({ ...wildcard, domain: "example.net", target: "box@example.net" })
})
