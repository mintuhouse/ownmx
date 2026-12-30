import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { withDomains } from "../src/cloudflare-domains.ts"
import { dnsOwnership, mailSetup, setupList } from "../src/mail-setup.ts"
import { cloudflareRoute } from "../src/cloudflare-route.ts"
import { dmarcApi } from "../src/dmarc.ts"
import { database } from "./support/sqlite.mjs"

const origin = "https://ownmx.demo.workers.dev"
const domain = "sample.example"
const address = "hello@" + domain
const destination = "inbox@external.example"
const input = { domain, address, destination }
const scopes = [
  "user-details.read",
  "zone.read",
  "zone-settings.read",
  "email-routing-address.read",
  "email-routing-rule.read",
  "email-routing-rule.write",
  "zone-settings.write",
  "dns.read",
  "dns.write",
  "email-sending.read",
  "email-sending.write",
]
const account = "a".repeat(32)
const zone = "b".repeat(32)
const ruleId = "c".repeat(32)
const collectorId = "e".repeat(32)
const collectorAddress = "dmarc-reports@" + domain
const senderId = "d".repeat(32)
const ok = (result) => Response.json({ success: true, result })
const page = (result) =>
  Response.json({
    success: true,
    result,
    result_info: { page: 1, total_count: result.length, total_pages: result.length ? 1 : 0 },
  })

const today = () => new Date().toISOString()
function setup(t, file) {
  const env = { DB: database(file), CF_ACCOUNT_ID: account, CF_ADMIN_ORIGIN: origin }
  t.after(() => env.DB.close())
  const active = {
    id: zone,
    name: domain,
    account: { id: account },
    status: "active",
    type: "full",
  }
  const web = { id: "f".repeat(32), name: "www." + domain, type: "A", content: "192.0.2.1" }
  const data = {
    active,
    records: [web],
    rules: [],
    senders: [],
    fallback: { enabled: false, matchers: [{ type: "all" }], actions: [{ type: "drop" }] },
    settings: { enabled: false, status: "unconfigured", name: domain, id: zone },
    verified: true,
    ready: true,
    unknown: false,
    writes: [],
    status: "ready",
    reject: "",
    old: false,
  }
  const root = "/client/v4/zones/" + zone
  let next = 0
  function dns(values) {
    const r = {
      id: (++next).toString(16).padStart(32, "0"),
      created_on: today(),
      modified_on: today(),
      ...values,
    }
    data.records.push(r)
    return r
  }
  function group(sending) {
    const name = (sending ? "cf-bounce." : "") + domain
    for (const n of [1, 2, 3])
      dns({ type: "MX", name, priority: n, content: "route" + n + ".mx.cloudflare.net" })
    dns({ type: "TXT", name, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" })
    dns({
      type: "TXT",
      name: (sending ? "cf-bounce" : "cf2024-1") + "._domainkey." + domain,
      content: "v=DKIM1; k=rsa; p=YWJj",
    })
  }
  const s = "/email/sending/subdomains"
  const r = "/email/routing"
  const rules = r + "/rules"
  const records = "/dns_records"
  const verified = [{ email: destination, verified: today() }]
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { hostname, pathname } = new URL(url)
    if (hostname === "1.1.1.1") return Response.json({ Status: data.unknown ? 2 : 0, TC: false })
    assert.equal(hostname, "api.cloudflare.com")
    assert.equal(init.redirect, "manual")
    if (pathname === "/client/v4/zones") return page([data.active])
    if (pathname === "/client/v4/accounts/" + account + "/email/routing/addresses")
      return page(data.verified ? verified : [])
    assert.ok(pathname.startsWith(root))
    const path = pathname.slice(root.length)
    const method = init.method
    const key = method + " " + path
    if (method !== "GET") data.writes.push(key)
    if (key === data.reject) return Response.json({ success: false }, { status: 403 })
    if (method === "GET") {
      if (path === records) return page(data.records)
      if (path.startsWith(records + "/"))
        return ok(data.records.find((x) => path === records + "/" + x.id))
      if (path === r) return ok(data.settings)
      if (path === rules) return page([...data.rules, data.fallback])
      if (path === rules + "/catch_all") return ok(data.fallback)
      if (path.startsWith(rules + "/"))
        return ok(data.rules.find((x) => path === rules + "/" + x.id))
      if (path === s) return data.paginated ? page(data.senders) : ok(data.senders)
      if (path === s + "/" + senderId + "/dns/status") return ok({ status: data.status })
    }
    if (method === "POST") {
      const body = JSON.parse(init.body)
      if (path === records) return ok(dns(body))
      if (path === s) {
        assert.deepEqual(body, { name: domain })
        group(true)
        const sender = {
          name: domain,
          enabled: true,
          tag: senderId,
          created: data.old ? "2014-01-01T00:00:00Z" : today(),
          modified: data.stale ? "2014-01-01T00:00:00Z" : today(),
          dkim_selector: "cf-bounce",
          return_path_domain: "cf-bounce." + domain,
        }
        data.senders.push(sender)
        return ok(sender)
      }
      if (path === r + "/dns") {
        assert.deepEqual(body, {})
        group(false)
        if (data.touch) data.senders[0].modified = today()
        data.settings.enabled = true
        data.settings.status = data.ready ? "ready" : "syncing"
        return ok(data.settings)
      }
      if (path === rules) {
        if (data.touch) data.settings.modified = today()
        const id = body.matchers[0].value === collectorAddress ? collectorId : ruleId
        data.rules.push({ ...body, id, source: "api" })
        return ok(data.rules.at(-1))
      }
    }
    if (method === "DELETE") {
      const index = data.rules.findIndex((x) => path === rules + "/" + x.id)
      if (index >= 0) {
        if (data.touch) data.settings.modified = today()
        return ok(data.rules.splice(index, 1)[0])
      }
      if (path === r + "/dns") {
        assert.deepEqual(JSON.parse(init.body), {})
        data.records = data.records.filter(
          (x) => x.name !== domain && !x.name.startsWith("cf2024-1."),
        )
        data.settings.enabled = false
        if (data.touch) data.senders[0].modified = today()
        data.settings.status = "unconfigured"
        return ok(data.settings)
      }
      if (path === s + "/" + senderId) {
        data.senders = []
        data.records = data.records.filter((x) => !x.name.startsWith("cf-bounce."))
        return ok(undefined)
      }
      if (path.startsWith(records + "/")) {
        const idx = data.records.findIndex(
          (x) => path === records + "/" + x.id && x.name === "_dmarc." + domain,
        )
        assert.ok(idx >= 0)
        return ok(data.records.splice(idx, 1)[0])
      }
    }
    throw new Error("Unexpected request " + key)
  })
  const step = async (body = input, method = "POST", permissions = scopes, source = origin) =>
    mailSetup(
      new Request(origin + "/api/cloudflare/mail", {
        method,
        body: JSON.stringify(body),
        headers: { Origin: source, "Content-Type": "application/json" },
      }),
      await withDomains(env),
      "token",
      permissions,
    )
  const run = async (...args) => {
    const response = await step(...args)
    if (!args.length && (await response.clone().json()).status === "pending") {
      const sender = await step({ domain })
      if ((await sender.clone().json()).status === "pending") return step({ domain })
      return sender
    }
    return response
  }
  const disconnect = () => run({ domain }, "DELETE")
  return { env, data, run, step, disconnect, web }
}

test("activate and disconnect preserve unrelated records and survive a D1 reopen", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ownmx-mail-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "db.sqlite")
  const { env, data, run, disconnect, web } = setup(t, file)
  assert.deepEqual(await (await run()).json(), { domain, address, status: "active" })
  assert.equal(data.records.length, 12)
  assert.equal(await dnsOwnership(await withDomains(env), domain, "token"), "Managed by OwnMX")
  assert.equal(data.rules[0].matchers[0].value, address)
  assert.deepEqual(data.rules[0].actions, [{ type: "worker", value: ["ownmx"] }])
  assert.equal(data.senders.length, 1)
  assert.equal(data.writes.length, 4)
  env.DB.close()
  env.DB = database(file)
  assert.deepEqual(
    (await setupList(env)).map((x) => Object.assign({}, x)),
    [{ domain, address, status: "active" }],
  )
  const alias = await env.DB.prepare("SELECT * FROM aliases").first()
  assert.deepEqual(JSON.parse(alias.destinations), [destination])
  assert.equal(alias.provider, "cloudflare")
  assert.equal(alias.send_api + alias.send_smtp, 0)
  assert.equal((await run()).status, 409)
  const routeRequest = new Request(origin + "/api/cloudflare/route?address=" + address, {
    method: "DELETE",
    headers: { Origin: origin },
  })
  assert.equal(
    (await cloudflareRoute(routeRequest, await withDomains(env), "token", scopes)).status,
    409,
  )
  assert.deepEqual(await (await disconnect()).json(), { domain, status: "disconnected" })
  assert.deepEqual(data.records, [web])
  assert.equal(data.senders.length + data.rules.length, 0)
  assert.equal(data.settings.enabled, false)
  await Promise.all(
    ["aliases", "mail_setups", "route_ownership", "connected_domains"].map(async (table) =>
      assert.equal((await env.DB.prepare("SELECT count(*) n FROM " + table).first()).n, 0),
    ),
  )
  assert.equal((await disconnect()).status, 409)
  assert.equal(data.writes.length, 8)
})

test("oversized setup requests fail validation before any provider change", async (t) => {
  const { env, data } = setup(t)
  const request = new Request(origin + "/api/cloudflare/mail", {
    method: "POST",
    body: JSON.stringify(input).padEnd(2049),
    headers: { Origin: origin, "Content-Type": "application/json" },
  })
  const response = await mailSetup(request, env, "token", scopes)
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), {
    error: "Choose one domain, an alias and a verified external inbox.",
  })
  assert.deepEqual(data.writes, [])
})

test("refuse partial consent, cross-origin, stale DNS, wrong zone, existing and unverified mail", async (t) => {
  const { run, env, data } = setup(t)
  assert.equal((await run(input, "POST", scopes.slice(1))).status, 403)
  assert.equal((await run(input, "POST", scopes, "https://evil.example")).status, 403)
  assert.equal((await run({ ...input, destination: address })).status, 400)
  for (const extra of [
    { unknown: true },
    { verified: false },
    { settings: { ...data.settings, enabled: true } },
    { senders: [{ name: domain, enabled: false }] },
    { rules: [{ enabled: false }] },
    { fallback: { enabled: true } },
    { active: { ...data.active, type: "partial" } },
    { active: { ...data.active, account: { id: zone } } },
    { records: [{ type: "MX", name: domain, id: zone, content: "external.example" }] },
  ]) {
    const old = { ...data }
    Object.assign(data, extra)
    // oxlint-disable-next-line no-await-in-loop -- Each case temporarily modifies the same provider.
    assert.equal((await run()).status, 409)
    Object.assign(data, old)
  }
  assert.deepEqual(data.writes, [])
  assert.deepEqual(await setupList(env), [])
})

test("shared zone creation time requires a fresh sender update and unchanged settings", async (t) => {
  const { data, run, disconnect } = setup(t)
  data.old = data.touch = data.paginated = true
  data.settings.created = "2014-01-01T00:00:00Z"
  assert.equal((await (await run()).json()).status, "active")
  data.settings.synced = true
  assert.equal((await (await disconnect()).json()).status, "disconnected")
  data.stale = true
  assert.equal((await (await run()).json()).status, "review")
})

test("duplicate catch-all entries block activation", async (t) => {
  const { data, run } = setup(t)
  data.rules.push(data.fallback)
  assert.equal((await run()).status, 409)
  assert.deepEqual(data.writes, [])
})

test("each checkpoint starts with a fresh inventory and leaves external rules alone", async (t) => {
  const { data, step } = setup(t)
  assert.equal((await (await step()).json()).status, "pending")
  assert.deepEqual(data.writes, ["POST /dns_records"])
  assert.equal((await (await step({ domain })).json()).status, "pending")
  assert.equal(data.writes.length, 2)
  data.rules.push({ enabled: false })
  assert.equal((await (await step({ domain })).json()).status, "review")
  assert.equal(data.writes.length, 2)
})

test("sync and retries do not repeat writes or accept a changed alias", async (t) => {
  const { data, run, env } = setup(t)
  data.ready = false
  const answers = await Promise.all([run(), run()])
  assert.equal(answers.filter((x) => x.ok).length, 1)
  assert.equal(data.writes.length, 3)
  data.settings.status = "ready"
  await env.DB.prepare("UPDATE aliases SET enabled=0").run()
  assert.equal((await run({ domain })).status, 409)
  await env.DB.prepare("UPDATE aliases SET enabled=1").run()
  assert.equal((await (await run({ domain })).json()).status, "active")
  assert.equal(data.writes.length, 4)
})

test("no teardown on drift, unlock, new rules, or another local alias", async (t) => {
  const { env, run, disconnect, data } = setup(t)
  await run()
  for (const update of [
    () => {
      data.records[1].ttl = 3600
    },
    () => {
      data.records[3].id = "e".repeat(32)
    },
    () => {
      data.rules[0].name = "Changed"
    },
    () => {
      data.rules.push({ enabled: true })
    },
    () => {
      data.fallback.enabled = true
    },
    () => {
      data.settings.status = "unlocked"
    },
    () => {
      data.status = "unlocked"
    },
    () => {
      data.senders[0].preview_enabled = false
    },
  ]) {
    const old = structuredClone(data)
    update()
    // oxlint-disable-next-line no-await-in-loop -- Each case temporarily modifies the same provider.
    assert.equal((await (await disconnect()).json()).status, "review")
    assert.equal(data.writes.length, 4)
    Object.assign(data, old)
  }
  await env.DB.prepare("INSERT INTO aliases(address,destinations,enabled) VALUES(?,?,1)")
    .bind("extra@" + domain, JSON.stringify([destination]))
    .run()
  assert.equal((await disconnect()).status, 409)
  assert.equal(data.writes.length, 4)
})

test("disconnect preview lists only local blocker codes and clears them after repairs", async (t) => {
  const { env, run, data } = setup(t)
  const active = { domain, address, status: "active" }
  assert.deepEqual(await (await run()).json(), active)
  const writes = [...data.writes]
  const extra = "extra@" + domain
  await env.DB.prepare(
    "UPDATE aliases SET enabled=0, destinations=json_array(?), provider='ses', send_api=1 WHERE address=?",
  )
    .bind("changed@external.example", address)
    .run()
  await env.DB.prepare(
    "INSERT INTO aliases(address,destinations,enabled) VALUES(?,json_array(?),0)",
  )
    .bind(extra, destination)
    .run()
  await env.DB.prepare(
    "INSERT INTO inbound_rules(domain,kind,pattern,target,priority,enabled) VALUES(?,'catchall','*',?,1,0)",
  )
    .bind(domain, address)
    .run()
  await env.DB.prepare("INSERT INTO dmarc_collectors(domain,generation) VALUES(?,'manual')")
    .bind(domain)
    .run()
  const [{ disconnectBlockers, ...details }] = await setupList(env)
  assert.deepEqual(details, active)
  assert.deepEqual(
    disconnectBlockers.toSorted((a, b) => a.localeCompare(b, "en")),
    ["destination", "extra_aliases", "manual_reports", "paused", "provider", "rules", "sending"],
  )
  await env.DB.prepare(
    "UPDATE aliases SET enabled=1, destinations=json_array(?), provider='cloudflare', send_api=0 WHERE address=?",
  )
    .bind(destination, address)
    .run()
  await env.DB.prepare("DELETE FROM aliases WHERE address=?").bind(extra).run()
  await env.DB.prepare("DELETE FROM inbound_rules WHERE domain=?").bind(domain).run()
  assert.deepEqual(await setupList(env), [{ ...active, disconnectBlockers: ["manual_reports"] }])
  await env.DB.prepare("DELETE FROM dmarc_collectors WHERE domain=?").bind(domain).run()
  assert.deepEqual(await setupList(env), [active])
  const configured = await withDomains({ ...env, DOMAINS: domain })
  assert.deepEqual(await setupList(configured), [{ ...active, disconnectBlockers: ["configured"] }])
  assert.deepEqual(data.writes, writes)
})

test("disconnect preview checks report ownership and keeps sending details private", async (t) => {
  const { env, data, step } = setup(t)
  await startReports(step)
  const active = { domain, address, status: "active", reports: true }
  assert.deepEqual(await (await step({ domain })).json(), active)
  const writes = [...data.writes]
  const blocked = [{ ...active, disconnectBlockers: ["sending"] }]
  await env.DB.prepare("UPDATE aliases SET send_smtp=1").run()
  assert.deepEqual(await setupList(env), blocked)
  await env.DB.prepare("UPDATE aliases SET send_smtp=0, secret='private-test-hash'").run()
  assert.deepEqual(await setupList(env), blocked)
  await env.DB.prepare("UPDATE aliases SET secret=NULL").run()
  assert.deepEqual(await setupList(env), [active])
  await env.DB.prepare("UPDATE dmarc_collectors SET generation='changed'").run()
  assert.deepEqual(await setupList(env), [{ ...active, disconnectBlockers: ["report_ownership"] }])
  assert.deepEqual(data.writes, writes)
})

test("the DMARC collector blocks teardown before any provider removal", async (t) => {
  const { env, data, run, disconnect } = setup(t)
  assert.equal((await (await run()).json()).status, "active")
  await env.DB.prepare("INSERT INTO dmarc_collectors(domain,generation) VALUES (?,?)")
    .bind(domain, "private")
    .run()
  assert.equal((await disconnect()).status, 409)
  assert.equal(data.writes.length, 4)
  assert.equal(data.rules.length, 1)
  await env.DB.prepare("DELETE FROM dmarc_collectors WHERE domain=?").bind(domain).run()
  assert.equal((await (await disconnect()).json()).status, "disconnected")
})

test("partial creation can be cleaned up, ambiguous identities are never adopted", async (t) => {
  const { data, run, disconnect } = setup(t)
  data.reject = "POST /email/sending/subdomains"
  assert.equal((await (await run()).json()).status, "review")
  assert.equal(data.records.length, 2)
  assert.equal((await (await disconnect()).json()).status, "disconnected")
  data.reject = ""
  data.old = true
  assert.equal((await (await run()).json()).status, "review")
  const count = data.writes.length
  assert.equal((await (await disconnect()).json()).status, "review")
  assert.equal(data.writes.length, count)
})

test("resume an interrupted disconnect without deleting another rule or repeating a write", async (t) => {
  const { data, run, disconnect, web } = setup(t)
  await run()
  data.reject = "DELETE /email/sending/subdomains/" + senderId
  assert.equal((await (await disconnect()).json()).status, "disconnecting")
  assert.equal(data.rules.length, 0)
  assert.equal(data.settings.enabled, false)
  assert.equal(data.senders.length, 1)
  assert.equal((await run({ domain })).status, 409)
  data.reject = ""
  assert.equal((await (await disconnect()).json()).status, "disconnected")
  assert.deepEqual(data.records, [web])
  assert.equal(data.writes.filter((x) => x === "DELETE /email/routing/dns").length, 1)
})

test("failed route creation is never replayed while outstanding", async (t) => {
  const { env, data, run } = setup(t)
  data.reject = "POST /email/routing/rules"
  assert.equal((await (await run()).json()).status, "review")
  data.reject = ""
  assert.equal((await (await run({ domain })).json()).status, "review")
  assert.equal(data.writes.length, 4)
  await env.DB.prepare("UPDATE route_ownership SET created_at=unixepoch()-65").run()
  assert.equal((await (await run({ domain })).json()).status, "active")
  assert.equal(data.writes.length, 5)
})

async function startReports(step) {
  const pending = { domain, address, reports: true, status: "pending" }
  assert.deepEqual(await (await step({ ...input, reports: true })).json(), pending)
  assert.deepEqual(await (await step({ domain })).json(), pending)
  assert.deepEqual(await (await step({ domain })).json(), pending)
}

test("opt-in report policy and rule survive reopen and require explicit disconnect consent", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ownmx-report-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "db.sqlite")
  const { env, data, step, web, disconnect } = setup(t, file)
  await startReports(step)
  const pattern = await env.DB.prepare(
    "INSERT INTO inbound_rules(domain,kind,pattern,target,priority,enabled) VALUES(?,'catchall','*',?,1,1)",
  )
    .bind(domain, address)
    .run()
  assert.equal(pattern.meta.changes, 0)
  const active = { domain, address, reports: true, status: "active" }
  assert.deepEqual(await (await step({ domain })).json(), active)
  assert.equal(
    data.records[1].content,
    '"v=DMARC1; p=reject; rua=mailto:' + collectorAddress + ';"',
  )
  assert.deepEqual(
    data.rules.map((x) => x.matchers[0].value),
    [address, collectorAddress],
  )
  assert.deepEqual(data.rules[1].actions, [{ type: "worker", value: ["ownmx"] }])
  assert.equal(
    await env.DB.prepare("SELECT 1 FROM aliases WHERE address=?").bind(collectorAddress).first(),
    null,
  )
  await env.DB.prepare(
    "INSERT INTO dmarc_reports(generation,fingerprint,report) SELECT generation,'one','{}' FROM dmarc_collectors",
  ).run()
  env.DB.close()
  env.DB = database(file)
  assert.deepEqual(await setupList(env), [active])
  const disable = new Request(origin + "/api/dmarc", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ domain, enabled: false }),
  })
  assert.equal((await dmarcApi(disable, await withDomains(env))).status, 409)
  assert.equal((await disconnect()).status, 409)
  const cleanup = () => step({ domain, reports: true }, "DELETE")
  const writes = data.writes.length
  async function blockChange(item, key, value) {
    const before = item[key]
    item[key] = value
    assert.equal((await (await cleanup()).json()).status, "review")
    assert.equal(data.writes.length, writes)
    item[key] = before
  }
  await blockChange(data.rules[1], "name", "edited")
  await blockChange(data.fallback, "enabled", true)
  await blockChange(data.records[1], "content", "v=DMARC1; p=reject;")
  assert.ok(await env.DB.prepare("SELECT 1 FROM dmarc_reports").first())
  assert.deepEqual(await (await cleanup()).json(), { domain, status: "disconnected" })
  assert.deepEqual(data.records, [web])
  assert.deepEqual(data.rules, [])
  assert.equal(await env.DB.prepare("SELECT 1 FROM dmarc_collectors").first(), null)
  assert.equal(await env.DB.prepare("SELECT 1 FROM dmarc_reports").first(), null)
})

test("setup never adopts a collector or an existing route even if it targets this Worker", async (t) => {
  const { env, data, step } = setup(t)
  const opted = { ...input, reports: true }
  assert.equal((await step({ ...input, reports: "true" })).status, 400)
  assert.equal((await step({ ...opted, address: collectorAddress })).status, 400)
  await env.DB.prepare("INSERT INTO dmarc_collectors(domain,generation) VALUES(?,'manual')")
    .bind(domain)
    .run()
  assert.equal((await step(opted)).status, 409)
  assert.equal(data.writes.length, 0)
  await env.DB.prepare("DELETE FROM dmarc_collectors").run()
  await startReports(step)
  const writes = data.writes.length
  data.rules.push({
    ...data.rules[0],
    id: collectorId,
    matchers: [{ type: "literal", field: "to", value: collectorAddress }],
  })
  assert.equal((await (await step({ domain })).json()).status, "review")
  assert.equal((await (await step({ domain, reports: true }, "DELETE")).json()).status, "review")
  assert.equal(data.writes.length, writes)
})

test("ambiguous report rule creation suspends both retries and teardown", async (t) => {
  const { data, step } = setup(t)
  await startReports(step)
  data.reject = "POST /email/routing/rules"
  assert.equal((await (await step({ domain })).json()).status, "review")
  data.reject = ""
  const writes = data.writes.length
  assert.equal((await (await step({ domain })).json()).status, "review")
  assert.equal((await (await step({ domain, reports: true }, "DELETE")).json()).status, "review")
  assert.equal(data.writes.length, writes)
})

test("upgrading a managed domain keeps its manual report collector independent", (t) => {
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  const directory = new URL("../migrations/", import.meta.url)
  const apply = (name) => db.exec(readFileSync(new URL(name, directory), "utf8"))
  for (const name of readdirSync(directory).toSorted()) {
    if (name.endsWith(".sql") && name < "0011") apply(name)
  }
  db.prepare(`INSERT INTO mail_setups(domain,account_id,zone_id,worker,address,destination,operation,status)
      VALUES(?,?,?,'ownmx',?,?,'initial','active')`).run(
    domain,
    account,
    zone,
    address,
    destination,
  )
  db.prepare("INSERT INTO dmarc_collectors(domain,generation) VALUES(?,'manual')").run(domain)
  apply("0011_report_setup.sql")
  const setupRow = db.prepare("SELECT * FROM mail_setups").get()
  assert.equal(setupRow.reports, 0)
  assert.equal(setupRow.report_route, "")
  db.exec("DELETE FROM mail_setups")
  assert.equal(db.prepare("SELECT generation FROM dmarc_collectors").get().generation, "manual")
})
