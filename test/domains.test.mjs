import assert from "node:assert/strict"
import test from "node:test"
import { cloudflareDomains, disconnectableDomains, withDomains } from "../src/cloudflare-domains.ts"
import { domains } from "../src/core.ts"
import { database } from "./support/sqlite.mjs"

const account = "a".repeat(32)
const origin = "https://admin.example.com"
const endpoint = origin + "/api/cloudflare/domains"
const token = "private-token"
const scope = ["zone.read"]
const zone = (name, status = "active") => ({
  name,
  status,
  id: "private",
  account: { id: account },
})
const page = (result, info = {}) =>
  Response.json({
    success: true,
    result,
    result_info: { page: 1, count: result.length, total_count: result.length, ...info },
  })
function setup(t) {
  const DB = database()
  t.after(() => DB.close())
  return { DB, CF_ACCOUNT_ID: account, DOMAINS: "existing.org" }
}
function post(domain, options = {}) {
  return new Request(endpoint, {
    method: "POST",
    body: JSON.stringify({ domain }),
    headers: { Origin: origin, "Content-Type": "application/json; charset=utf-8" },
    ...options,
  })
}
const send = (env, req = new Request(endpoint)) => cloudflareDomains(req, env, token, scope)

const remove = (domain, options) => post(domain, { method: "DELETE", ...options })

test("discovery pages through the signed-in account without importing or exposing zone metadata", async (t) => {
  const env = setup(t)
  const calls = []
  t.mock.method(globalThis, "fetch", async (input, init) => {
    calls.push([new URL(input), init])
    const result = calls.length === 1 ? [zone("existing.org")] : [zone("New.org", "Pending")]
    return page(result, { page: calls.length, total_count: 2, total_pages: 2 })
  })
  const response = await send(env)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  assert.deepEqual(await response.json(), {
    zones: [
      { domain: "existing.org", status: "active", managed: true },
      { domain: "new.org", status: "pending", managed: false },
    ],
  })
  assert.equal(calls.length, 2)
  for (const [index, [url, init]] of calls.entries()) {
    assert.equal(url.origin + url.pathname, "https://api.cloudflare.com/client/v4/zones")
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      "account.id": account,
      per_page: "50",
      order: "name",
      match: "all",
      page: String(index + 1),
    })
    assert.equal(init.redirect, "manual")
    assert.equal(init.method, "GET")
    assert.equal(init.headers.Authorization, "Bearer " + token)
  }
  assert.equal(await withDomains(env), env)
})

test("preview checks exact visibility, then public DNS without OAuth or any writes", async (t) => {
  const env = setup(t)
  const calls = []
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input)
    calls.push([url, init])
    return url.hostname === "api.cloudflare.com"
      ? page([zone("new.org", "pending")])
      : Response.json({ Status: 3, TC: false })
  })
  const response = await send(env, new Request(endpoint + "?domain=NEW.ORG"))
  assert.deepEqual(await response.json(), {
    domain: "new.org",
    mx: "missing",
    spf: "missing",
    bounceMx: "missing",
    bounceSpf: "missing",
    dkim: "missing",
    dmarc: "missing",
  })
  assert.equal(calls.length, 7)
  assert.equal(calls[0][0].searchParams.get("name"), "new.org")
  assert.equal(calls[0][1].headers.Authorization, "Bearer " + token)
  for (const [url, init] of calls.slice(1)) {
    assert.equal(url.origin, "https://1.1.1.1")
    assert.equal(new Headers(init.headers).has("Authorization"), false)
  }
  assert.equal(await withDomains(env), env)
})

test("only an explicitly selected active domain joins the request-local managed list for this account", async (t) => {
  const env = setup(t)
  const lookups = []
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input)
    const name = url.searchParams.get("name")
    lookups.push([init.method, url.searchParams.get("account.id"), name])
    return page(name ? [zone(name)] : [zone("new.org"), zone("unselected.org")])
  })
  const added = await send(env, post("New.Org"))
  assert.equal(added.status, 201)
  assert.deepEqual(await added.json(), { domain: "new.org" })
  assert.equal((await send(env, post("new.org"))).status, 409)
  assert.equal((await send(env, post("existing.org"))).status, 409)
  const merged = await withDomains(env)
  assert.deepEqual(domains(merged), ["existing.org", "new.org"])
  assert.equal(env.DOMAINS, "existing.org")
  assert.deepEqual(domains(await withDomains({ ...env, DOMAINS: "new.org" })), ["new.org"])
  assert.deepEqual(domains(await withDomains({ ...env, CF_ACCOUNT_ID: "b".repeat(32) })), [
    "existing.org",
  ])
  assert.deepEqual(await withDomains({}), {})
  assert.deepEqual(await (await send(merged)).json(), {
    zones: [
      { domain: "new.org", status: "active", managed: true },
      { domain: "unselected.org", status: "active", managed: false },
    ],
  })
  assert.deepEqual(lookups, [
    ["GET", account, "new.org"],
    ["GET", account, "new.org"],
    ["GET", account, "existing.org"],
    ["GET", account, null],
  ])
})

test("adding a domain cannot reclaim old senders or cause loops, including disabled aliases", async (t) => {
  const env = setup(t)
  await env.DB.prepare("INSERT INTO aliases(address,destinations,enabled) VALUES (?,?,0)")
    .bind("old@ORPHAN.org", JSON.stringify(["first@outside.org", "second@LOOP.org"]))
    .run()
  t.mock.method(globalThis, "fetch", async (input) =>
    page([zone(new URL(input).searchParams.get("name"))]),
  )
  assert.equal((await send(env, post("orphan.org"))).status, 409)
  assert.equal((await send(env, post("loop.org"))).status, 409)
  assert.equal((await send(env, post("sub.loop.org"))).status, 201)
  assert.deepEqual(domains(await withDomains(env)), ["existing.org", "sub.loop.org"])
})

test("invalid, missing, or cross-account results cannot authorize preview or selection", async (t) => {
  const env = setup(t)
  const result = zone("new.org")
  const responses = [
    page([]),
    page([zone("new.org", "pending")]),
    page([zone("another.org")]),
    page([{ ...result, account: { id: "b".repeat(32) } }]),
    page([result, result]),
    page([result], { count: 0 }),
    page([result], { total_count: 1001 }),
    Response.redirect("https://elsewhere.org"),
    new Response("x".repeat(1048577)),
  ]
  const calls = t.mock.method(globalThis, "fetch", async () => responses.shift())
  assert.equal((await send(env, new Request(endpoint + "?domain=new.org"))).status, 404)
  assert.equal((await send(env, post("new.org"))).status, 409)
  const rejected = await Promise.all(responses.map(() => send(env, post("new.org"))))
  assert.deepEqual(
    rejected.map((res) => res.status),
    Array(7).fill(502),
  )
  assert.equal(calls.mock.callCount(), 9)
  assert.equal(await withDomains(env), env)
})

test("scope, origin, account, and single-domain guards run before any Cloudflare calls", async (t) => {
  const env = setup(t)
  const calls = t.mock.method(globalThis, "fetch", async () => page([]))
  const request = new Request(endpoint)
  assert.equal((await cloudflareDomains(request, env, token, [])).status, 403)
  assert.equal((await cloudflareDomains(request, env, "", scope)).status, 403)
  assert.equal((await send({ ...env, CF_ACCOUNT_ID: "bad" })).status, 400)
  assert.equal((await send(env, new Request(endpoint, { method: "PATCH" }))).status, 405)
  assert.equal(
    (await send(env, post("new.org", { headers: { Origin: "https://elsewhere.org" } }))).status,
    403,
  )
  assert.equal((await send(env, post("new.org", { headers: { Origin: origin } }))).status, 415)
  assert.equal((await send(env, post("new.org", { body: "x".repeat(1025) }))).status, 413)
  assert.equal(
    (await send(env, post("new.org", { body: '{"domain":"new.org","active":true}' }))).status,
    400,
  )
  assert.equal((await send(env, post("*.new.org"))).status, 400)
  assert.equal((await send(env, new Request(endpoint + "?domain=a.org&domain=b.org"))).status, 400)
  assert.equal(calls.mock.callCount(), 0)
  assert.deepEqual(await (await send(env)).json(), { zones: [] })
})

test("disconnect only forgets an empty D1 selection for the current account, without provider calls", async (t) => {
  const env = setup(t)
  const other = "b".repeat(32)
  await env.DB.prepare(
    "INSERT INTO connected_domains(account_id, domain) VALUES (?, 'new.org'), (?, 'existing.org'), (?, 'new.org')",
  )
    .bind(account, account, other)
    .run()
  const view = await withDomains(env)
  assert.deepEqual(disconnectableDomains(view, [], []), ["new.org"])
  assert.equal(env.importedDomains, undefined)
  const calls = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("No Cloudflare requests expected")
  })
  assert.equal((await send(view, remove("new.org", { headers: {} }))).status, 403)
  assert.equal((await send(view, remove("new.org", { headers: { Origin: origin } }))).status, 415)
  const extra = remove("new.org", { body: '{"domain":"new.org","force":true}' })
  assert.equal((await send(view, extra)).status, 400)
  assert.equal((await cloudflareDomains(remove("new.org"), view, token, [])).status, 403)
  assert.equal((await send(view, remove("existing.org"))).status, 409)
  assert.equal((await send(view, remove("unknown.org"))).status, 409)
  const response = await send(view, remove("NEW.ORG"))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { domain: "new.org" })
  assert.equal((await send(view, remove("new.org"))).status, 409)
  assert.deepEqual(domains(await withDomains(env)), ["existing.org"])
  assert.deepEqual(domains(await withDomains({ ...env, DOMAINS: "" })), ["existing.org"])
  assert.deepEqual(domains(await withDomains({ ...env, CF_ACCOUNT_ID: other })), [
    "existing.org",
    "new.org",
  ])
  assert.equal(calls.mock.callCount(), 0)
})

test("a newly added paused alias blocks disconnect even with stale state", async (t) => {
  const env = setup(t)
  await env.DB.prepare("INSERT INTO connected_domains(account_id,domain) VALUES (?, 'new.org')")
    .bind(account)
    .run()
  const view = await withDomains(env)
  assert.deepEqual(disconnectableDomains(view, [], []), ["new.org"])
  const address = "hello@NEW.org"
  await env.DB.prepare("INSERT INTO aliases(address,destinations,enabled) VALUES (?, ?, 0)")
    .bind(address, JSON.stringify(["outside@example.net"]))
    .run()
  assert.deepEqual(disconnectableDomains(view, [{ address }], []), [])
  assert.equal((await send(view, post("new.org", { method: "DELETE" }))).status, 409)
  assert.deepEqual(domains(await withDomains(env)), ["existing.org", "new.org"])
})
