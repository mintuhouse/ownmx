import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { cloudflareRoute } from "../src/cloudflare-route.ts"
import { database } from "./support/sqlite.mjs"

const account = "a".repeat(32)
const zoneId = "b".repeat(32)
const domain = "example.com"
const address = "sales@example.com"
const origin = "https://ownmx.example.workers.dev"
const scopes = [
  "zone.read",
  "zone-settings.read",
  "email-routing-rule.read",
  "email-routing-address.read",
  "email-routing-rule.write",
]
const rule = {
  enabled: true,
  matchers: [{ type: "literal", field: "to", value: address }],
  actions: [{ type: "worker", value: ["ownmx"] }],
}
const path = "/client/v4/zones/" + zoneId + "/email/routing"
const ruleId = "c".repeat(32)
const rulePath = path + "/rules/" + ruleId
const forget = address + "&action=forget"

const reply = (result, result_info) => Response.json({ success: true, result, result_info })

function list(pages, page) {
  return reply(pages[page - 1], {
    page,
    total_count: pages.flat().length,
    total_pages: pages.length,
  })
}

async function setup(t, selected = domain, file) {
  const env = { DB: database(file), CF_ACCOUNT_ID: account, DOMAINS: selected }
  const alias = "sales@" + selected
  t.after(() => env.DB.close())
  const inbox = { email: "inbox@example.net", verified: "2026-01-01T00:00:00Z" }
  await env.DB.prepare("INSERT INTO aliases(address,destinations,enabled) VALUES (?, ?, 1)")
    .bind(alias, JSON.stringify([inbox.email]))
    .run()
  const zone = { id: zoneId, name: domain, account: { id: account }, status: "active" }
  const zones = new Map([[domain, [zone]]])
  const queries = []
  const settings = { enabled: true, status: "ready" }
  const rules = [[{ matchers: [{ type: "all" }] }], []]
  const inboxes = [[{ email: "another@example.net" }], [inbox]]
  const writes = []
  const provider = {}

  const mock = t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input)
    assert.equal(url.origin, "https://api.cloudflare.com")
    assert.equal(options.headers.Authorization, "Bearer delegated")
    assert.equal(options.redirect, "manual")
    if (options.method === "POST") {
      const body = JSON.parse(options.body)
      writes.push({ path: url.pathname, body })
      const created = { ...body, id: ruleId, priority: 0, source: "api", modified: inbox.verified }
      rules[1].push(created)
      return reply(provider.created ?? created)
    }
    if (options.method === "DELETE") {
      writes.push({ path: url.pathname, method: "DELETE" })
      assert.equal(url.pathname, rulePath)
      assert.equal(options.body, undefined)
      if (provider.failed) return Response.json({ success: false })
      return reply(rules[1].pop())
    }
    assert.equal(options.method, "GET")
    const page = Number(url.searchParams.get("page"))
    switch (url.pathname) {
      case "/client/v4/zones": {
        assert.equal(url.searchParams.get("account.id"), account)
        const name = url.searchParams.get("name")
        queries.push(name)
        return reply(zones.get(name) ?? [])
      }
      case path:
        return reply(settings)
      case path + "/rules":
        return list(rules, page)
      case rulePath:
        return reply(provider.current ?? rules[1][0])
      case "/client/v4/accounts/" + account + "/email/routing/addresses":
        return list(inboxes, page)
      default:
        throw new Error("Unexpected call")
    }
  })
  function check(method = "GET", granted = scopes, query = alias, headers = { origin }) {
    const request = new Request(origin + "/api/cloudflare/route?address=" + query, {
      method,
      headers,
    })
    return cloudflareRoute(request, env, "delegated", granted)
  }
  return { check, mock, writes, inbox, zone, settings, rules, env, alias, zones, queries, provider }
}

test("subdomain checks read only the nearest visible parent and match the full alias", async (t) => {
  const subdomain = "inbox.mail.example.com"
  const { check, rules, queries, zones, zone, alias, writes } = await setup(t, subdomain)
  const parentZone = "mail.example.com"
  zones.set(parentZone, [{ ...zone, name: parentZone }])
  rules[1] = [rule]
  const expected = {
    routing: true,
    verified: true,
    route: "missing",
    ownership: "empty",
    canCreate: false,
    canDisconnect: false,
    canForget: false,
    parentZone,
  }
  assert.deepEqual(await (await check()).json(), expected)
  assert.deepEqual(queries, [subdomain, parentZone])
  rules[1].push({ ...rule, matchers: [{ type: "literal", field: "to", value: alias }] })
  assert.deepEqual(await (await check("GET", scopes.slice(0, -1))).json(), {
    ...expected,
    route: "connected",
    ownership: "external",
  })
  queries.length = 0
  assert.equal((await check("POST")).status, 409)
  assert.deepEqual(queries, [subdomain])
  assert.deepEqual(writes, [])
})

test("parent lookup stops on missing aliases, ambiguous zones and account mismatches", async (t) => {
  const subdomain = "mail.example.com"
  const { check, queries, zones, zone, writes } = await setup(t, subdomain)
  assert.equal((await check("GET", scopes, "missing@" + subdomain)).status, 404)
  assert.deepEqual(queries, [])
  zones.set(subdomain, [
    { ...zone, name: subdomain },
    { ...zone, name: subdomain },
  ])
  assert.equal((await check()).status, 409)
  assert.deepEqual(queries, [subdomain])
  queries.length = 0
  zones.delete(subdomain)
  zone.account.id = "c".repeat(32)
  assert.equal((await check()).status, 409)
  assert.deepEqual(queries, [subdomain, domain])
  assert.deepEqual(writes, [])
})

test("parent lookups stop after four ancestors and never query one-label names", async (t) => {
  const subdomain = "a.b.c.d.e.example.com"
  const { check, queries, env, writes } = await setup(t, subdomain)
  assert.equal((await check()).status, 409)
  assert.deepEqual(queries, [
    subdomain,
    "b.c.d.e.example.com",
    "c.d.e.example.com",
    "d.e.example.com",
    "e.example.com",
  ])
  queries.length = 0
  env.DOMAINS = "another.example"
  await env.DB.prepare("UPDATE aliases SET address='sales@another.example'").run()
  assert.equal((await check("GET", scopes, "sales@another.example")).status, 409)
  assert.deepEqual(queries, ["another.example"])
  assert.deepEqual(writes, [])
})

test("Cloudflare route creation uses only a verified inbox, exact alias and current Worker", async (t) => {
  const { check, writes } = await setup(t)
  assert.deepEqual(await (await check()).json(), {
    routing: true,
    verified: true,
    route: "missing",
    ownership: "empty",
    canCreate: true,
    canDisconnect: false,
    canForget: false,
  })
  assert.equal(writes.length, 0)
  const response = await check("POST")
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), {
    routing: true,
    verified: true,
    route: "connected",
    ownership: "managed",
    canCreate: false,
    canDisconnect: true,
    canForget: false,
  })
  const { name, ...submitted } = writes[0].body
  assert.match(name, /^OwnMX [\da-f-]{36}$/)
  assert.deepEqual(
    writes.map((w) => w.path),
    [path + "/rules"],
  )
  assert.deepEqual(submitted, rule)
})

test("Cloudflare control requires consent, one managed alias and same-origin POST", async (t) => {
  const { check, mock, writes } = await setup(t)
  assert.equal((await check("POST", scopes, address, {})).status, 403)
  assert.equal(
    (await check("POST", scopes, address, { origin: "https://another.test" })).status,
    403,
  )
  assert.equal((await check("GET", [])).status, 403)
  const read = scopes.slice(0, -1)
  assert.equal((await check("POST", read)).status, 403)
  assert.equal((await check("PUT")).status, 405)
  assert.equal((await check("DELETE", read)).status, 403)
  assert.equal((await check("DELETE", scopes, address, {})).status, 403)
  assert.equal((await check("POST", read, forget)).status, 403)
  assert.equal((await check("GET", scopes, forget)).status, 400)
  assert.equal((await check("DELETE", scopes, forget)).status, 400)
  assert.equal((await check("POST", scopes, address + "&action=delete")).status, 400)
  assert.equal((await check("POST", scopes, address + "&address=" + address)).status, 400)
  assert.equal((await check("POST", scopes, "sales@other.com")).status, 400)
  assert.equal((await check("POST", scopes, "missing@example.com")).status, 404)
  assert.equal(mock.mock.callCount(), 0)
  assert.equal((await (await check("GET", read)).json()).canCreate, false)
  assert.equal(writes.length, 0)
})

test("Cloudflare skips disabled, conflicting and matching rules on later pages", async (t) => {
  const { check, rules, writes } = await setup(t)
  rules[1] = [{ ...rule, enabled: false }]
  assert.equal((await (await check()).json()).route, "conflict")
  assert.equal((await (await check()).json()).ownership, "conflict")
  assert.equal((await check("POST")).status, 409)
  rules[1] = [{ ...rule, actions: [{ type: "worker", value: ["other"] }] }]
  assert.equal((await check("POST")).status, 409)
  rules[1] = [{ ...rule, name: "OwnMX " + crypto.randomUUID(), id: ruleId }]
  const status = await (await check()).json()
  assert.equal(status.route, "connected")
  assert.equal(status.ownership, "external")
  assert.equal(status.canDisconnect, false)
  assert.equal((await check("POST")).status, 409)
  assert.equal((await check("DELETE")).status, 409)
  assert.equal((await check("POST", scopes, forget)).status, 409)
  assert.equal(writes.length, 0)
})

test("only the created exact rule can be disconnected and local deletion is protected", async (t) => {
  const { check, env, writes, rules, mock, inbox } = await setup(t)
  assert.equal((await check("POST")).status, 201)
  const entry = await env.DB.prepare("SELECT * FROM route_ownership").first()
  assert.equal(entry.address, address)
  assert.equal(entry.account_id, account)
  assert.equal(entry.zone_id, zoneId)
  assert.equal(entry.worker, "ownmx")
  assert.equal(entry.rule_id, ruleId)
  assert.deepEqual(JSON.parse(entry.snapshot), rules[1][0])
  await assert.rejects(env.DB.prepare("DELETE FROM aliases").run(), /FOREIGN KEY/)
  rules[1][0] = Object.fromEntries(Object.entries(rules[1][0]).toReversed())
  const read = await (await check("GET", scopes.slice(0, -1))).json()
  assert.equal(read.ownership, "managed")
  assert.equal(read.canDisconnect, false)
  assert.equal((await check("POST", scopes, forget)).status, 409)
  assert.equal((await check("POST")).status, 409)
  inbox.verified = null
  await env.DB.prepare("UPDATE aliases SET enabled=0").run()
  const result = await check("DELETE")
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), {
    routing: true,
    verified: false,
    route: "missing",
    ownership: "empty",
    canCreate: false,
    canDisconnect: false,
    canForget: false,
  })
  assert.deepEqual(
    mock.mock.calls
      .slice(-2)
      .map(({ arguments: [url, opts] }) => [new URL(url).pathname, opts.method]),
    [
      [rulePath, "GET"],
      [rulePath, "DELETE"],
    ],
  )
  assert.deepEqual(writes.slice(1), [{ path: rulePath, method: "DELETE" }])
  assert.deepEqual(rules[0], [{ matchers: [{ type: "all" }] }])
  assert.equal(await env.DB.prepare("SELECT * FROM route_ownership").first(), null)
  assert.equal((await check("DELETE")).status, 409)
  assert.equal((await env.DB.prepare("DELETE FROM aliases").run()).meta.changes, 1)
})

test("changed, replaced, ambiguous or missing rules are never deleted or silently adopted", async (t) => {
  const { check, rules, writes } = await setup(t)
  assert.equal((await check("POST")).status, 201)
  const original = rules[1][0]
  for (const replacement of [
    [{ ...original, priority: 5 }],
    [{ ...original, modified: "2026-01-02T00:00:00Z" }],
    [{ ...original, name: "other" }],
    [{ ...original, id: "d".repeat(32) }],
    [{ ...original, enabled: false }],
    [{ ...original, actions: [{ type: "drop" }] }],
    [original, { id: ruleId, matchers: [{ type: "all" }] }],
    [original, rule],
    [],
  ]) {
    rules[1] = replacement
    // oxlint-disable-next-line no-await-in-loop -- Each case uses the same persisted snapshot.
    const [read, create, remove] = await Promise.all([check(), check("POST"), check("DELETE")])
    // oxlint-disable-next-line no-await-in-loop -- Inspect the response before changing the fixture.
    const status = await read.json()
    assert.equal(status.ownership, "changed")
    assert.equal(status.canDisconnect, false)
    assert.equal(status.canCreate, false)
    assert.equal(status.canForget, true)
    assert.equal(create.status, 409)
    assert.equal(remove.status, 409)
  }
  const readOnly = scopes.slice(0, -1)
  const changed = await (await check("GET", readOnly)).json()
  assert.equal(changed.canForget, false)
  assert.equal(changed.canAuthorizeForget, true)
  assert.equal((await check("POST", readOnly, forget)).status, 403)
  const released = await (await check("POST", scopes, forget)).json()
  assert.equal(released.ownership, "empty")
  assert.equal(released.canCreate, true)
  rules[1] = [original]
  assert.equal((await (await check()).json()).ownership, "external")
  assert.equal((await check("DELETE")).status, 409)
  assert.equal(writes.length, 1)
})

test("a changed provider scope never authorizes a delete or local release", async (t) => {
  const { check, env, writes } = await setup(t)
  assert.equal((await check("POST")).status, 201)
  await env.DB.prepare("UPDATE route_ownership SET zone_id=?").bind("d".repeat(32)).run()
  assert.equal((await (await check("GET", scopes.slice(0, -1))).json()).canAuthorizeForget, false)
  const status = await (await check()).json()
  assert.equal(status.ownership, "changed")
  assert.equal(status.canForget, false)
  assert.equal((await check("DELETE")).status, 409)
  assert.equal((await check("POST", scopes, forget)).status, 409)
  assert.equal(writes.length, 1)
})

test("upgrades preserve existing aliases without adopting routes, confirmed ownership survives reopening", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ownmx-routes-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, "routes.sqlite")
  const { check, rules, env } = await setup(t, domain, file)
  // Recreate the previous migration boundary with a populated aliases table.
  await env.DB.prepare("DROP TABLE route_ownership").run()
  await env.DB.prepare("DELETE FROM local_migrations WHERE name='0008_route_ownership.sql'").run()
  env.DB.close()
  env.DB = database(file)
  rules[1] = [{ ...rule, id: ruleId }]
  assert.equal((await (await check()).json()).ownership, "external")
  rules[1] = []
  assert.equal((await check("POST")).status, 201)
  env.DB.close()
  env.DB = database(file)
  assert.equal((await (await check()).json()).ownership, "managed")
  assert.equal((await check("DELETE")).status, 200)
})

test("the by-ID read catches late edits and unconfirmed deletion retains provenance", async (t) => {
  const { check, rules, provider, writes } = await setup(t)
  assert.equal((await check("POST")).status, 201)
  provider.current = { ...rules[1][0], priority: 1 }
  assert.equal((await check("DELETE")).status, 409)
  assert.equal(writes.length, 1)
  provider.current = undefined
  provider.failed = true
  assert.equal((await check("DELETE")).status, 502)
  assert.equal((await (await check()).json()).ownership, "managed")
  provider.failed = false
  assert.equal((await check("DELETE")).status, 200)
})

test("concurrent creates serialize and an ambiguous result never grants ownership", async (t) => {
  const { check, writes, env, provider } = await setup(t)
  provider.created = { ...rule, id: ruleId }
  const results = await Promise.all([check("POST"), check("POST")])
  assert.deepEqual(
    results.map((r) => r.status).toSorted((a, b) => a - b),
    [409, 502],
  )
  const status = await (await check()).json()
  assert.equal(status.ownership, "changed")
  assert.equal(status.canForget, false)
  assert.equal((await check("POST", scopes, forget)).status, 409)
  assert.equal((await check("DELETE")).status, 409)
  assert.equal((await (await check("GET", scopes.slice(0, -1))).json()).canAuthorizeForget, false)
  await env.DB.prepare("UPDATE route_ownership SET created_at=unixepoch()-61").run()
  assert.equal((await (await check("GET", scopes.slice(0, -1))).json()).canAuthorizeForget, true)
  const released = await (await check("POST", scopes, forget)).json()
  assert.equal(released.ownership, "external")
  assert.equal((await check("DELETE")).status, 409)
  assert.equal(writes.length, 1)
})

test("Cloudflare writes require a matching account and zone, active routing, verified inbox and active alias", async (t) => {
  const { check, zone, settings, inbox, env, writes } = await setup(t)
  zone.account.id = "c".repeat(32)
  assert.equal((await check("POST")).status, 409)
  zone.account.id = account
  zone.name = "other.com"
  assert.equal((await check("POST")).status, 409)
  zone.name = domain
  settings.status = "misconfigured"
  assert.equal((await check("POST")).status, 409)
  settings.status = "ready"
  inbox.verified = null
  assert.equal((await check("POST")).status, 409)
  inbox.verified = "2026-01-01T00:00:00Z"
  await env.DB.prepare("UPDATE aliases SET enabled=0").run()
  assert.equal((await check("POST")).status, 409)
  assert.equal(writes.length, 0)
})

test("Cloudflare fails closed on provider errors, malformed rules and incomplete pagination", async (t) => {
  const { check, mock, rules, writes } = await setup(t)
  mock.mock.mockImplementationOnce(() =>
    Response.json({
      success: false,
      errors: [{ message: "sensitive provider data" }],
    }),
  )
  const response = await check("POST")
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /sensitive|delegated/)
  rules[1] = [{}]
  assert.equal((await check("POST")).status, 502)
  rules[1] = []
  rules.push([rule])
  assert.equal((await check("POST")).status, 502)
  assert.equal(writes.length, 0)
})

test("check all exact routes shares a single scoped inventory without disclosing destinations", async (t) => {
  const { env, check, mock, queries, rules, writes } = await setup(t)
  assert.equal((await check("POST")).status, 201)
  await Promise.all(
    ["unverified", "conflict", "external", "paused", "loop", "elsewhere"].map((name) => {
      const to =
        name === "loop" ? address : name === "unverified" ? "new@example.net" : "inbox@example.net"
      return env.DB.prepare("INSERT INTO aliases(address,destinations,enabled) VALUES(?,?,?)")
        .bind(
          name + "@" + (name === "elsewhere" ? "example.org" : domain),
          JSON.stringify([to]),
          Number(name !== "paused"),
        )
        .run()
    }),
  )
  for (const name of ["conflict", "external"])
    rules[1].push({
      ...rule,
      enabled: name === "external",
      matchers: [{ type: "literal", field: "to", value: name + "@" + domain }],
    })
  const batch = async (
    method = "GET",
    query = "?domain=" + domain,
    granted = scopes.slice(0, -1),
  ) =>
    cloudflareRoute(
      new Request(origin + "/api/cloudflare/route" + query, { method, headers: { origin } }),
      env,
      "delegated",
      granted,
    )
  const before = mock.mock.callCount()
  const result = await (await batch()).json()
  assert.equal(mock.mock.callCount() - before, 6)
  assert.equal(queries.length, 2)
  assert.equal(result.checks.length, 6)
  assert.doesNotMatch(
    JSON.stringify(result),
    /example.net|elsewhere|snapshot|secret|operation|zone_id|rule_id|destinations/,
  )
  const find = (name) => result.checks.find((row) => row.address === name + "@" + domain)
  assert.equal(find("sales").ownership, "managed")
  assert.equal(find("unverified").verified, false)
  assert.equal(find("conflict").ownership, "conflict")
  assert.equal(find("external").ownership, "external")
  assert.equal(find("paused").enabled, false)
  assert.equal(find("loop").loop, true)
  assert.equal(find("loop").ownership, "empty")
  rules[1][0].name = "externally changed"
  assert.equal(
    (await (await batch()).json()).checks.find((row) => row.address === address).ownership,
    "changed",
  )
  assert.equal((await batch("GET", "?domain=example.org")).status, 400)
  assert.equal((await batch("GET", "?domain=" + domain + "&address=" + address)).status, 400)
  assert.equal((await batch("GET", "?domain=" + domain, scopes.slice(0, 3))).status, 403)
  assert.equal((await batch("DELETE", "?domain=" + domain, scopes)).status, 400)
  rules[1].push({})
  assert.equal((await batch()).status, 502)
  assert.equal(writes.length, 1)
})
