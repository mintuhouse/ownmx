import assert from "node:assert/strict"
import test from "node:test"
import { cloudflareCatchall } from "../src/cloudflare-route.ts"

const account = "a".repeat(32)
const id = "b".repeat(32)
const domain = "example.com"
const scopes = ["zone.read", "zone-settings.read", "email-routing-rule.read"]
const host = "https://ownmx.account.workers.dev"
const path = "/client/v4/zones/" + id + "/email/routing"

function setup(t) {
  const env = { CF_ACCOUNT_ID: account, DOMAINS: domain + ",mail." + domain }
  const zones = [{ id, name: domain, account: { id: account }, status: "active" }]
  const settings = { enabled: true, status: "ready" }
  const rule = {
    enabled: true,
    matchers: [{ type: "all" }],
    actions: [{ type: "worker", value: ["ownmx"] }],
  }
  const mock = t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input)
    assert.equal(url.origin, "https://api.cloudflare.com")
    assert.equal(options.method, "GET")
    assert.equal(options.headers.Authorization, "Bearer delegated")
    assert.equal(options.redirect, "manual")
    assert.equal(options.body, undefined)
    if (url.pathname === "/client/v4/zones") {
      assert.equal(url.searchParams.get("account.id"), account)
      assert.equal(url.searchParams.get("name"), zones.length ? domain : "mail." + domain)
      return Response.json({ success: true, result: zones })
    }
    if (url.pathname === path) return Response.json({ success: true, result: settings })
    assert.equal(url.pathname, path + "/rules/catch_all")
    return Response.json({ success: true, result: rule })
  })
  function check({
    method = "GET",
    query = "domain=EXAMPLE.COM",
    granted = scopes,
    origin = host,
    token = "delegated",
  } = {}) {
    const request = new Request(origin + "/api/cloudflare/catchall?" + query, { method })
    return cloudflareCatchall(request, env, token, granted)
  }
  return { check, mock, zones, settings, rule }
}

test("catch-all reads only this zone and separates target from routing readiness", async (t) => {
  const { check, mock, zones, settings } = setup(t)
  const response = await check()
  assert.equal(response.headers.get("cache-control"), "no-store")
  assert.deepEqual(await response.json(), { routing: true, route: "connected" })
  assert.equal(mock.mock.callCount(), 3)
  settings.status = "misconfigured"
  assert.deepEqual(await (await check()).json(), { routing: false, route: "connected" })
  settings.status = "ready"
  settings.enabled = false
  assert.equal((await (await check()).json()).routing, false)
  settings.enabled = true
  zones[0].status = "pending"
  assert.equal((await (await check()).json()).routing, false)
})

test("catch-all distinguishes disabled, other workers, drops and private forwards", async (t) => {
  const { check, rule } = setup(t)
  rule.enabled = false
  assert.deepEqual(await (await check()).json(), { routing: true, route: "disabled" })
  rule.enabled = true
  rule.actions = [{ type: "worker", value: ["another-worker"] }]
  assert.deepEqual(await (await check()).json(), { routing: true, route: "other" })
  rule.actions = [{ type: "drop" }]
  assert.deepEqual(await (await check()).json(), { routing: true, route: "other" })
  rule.actions = [{ type: "forward", value: ["private@example.org"] }]
  assert.deepEqual(await (await check()).json(), { routing: true, route: "other" })
})

test("catch-all never falls back to the parent zone or a different account", async (t) => {
  const { check, zones, mock } = setup(t)
  const zone = zones.pop()
  const response = await check({ query: "domain=mail.example.com" })
  assert.deepEqual(await response.json(), { routing: false, route: "no_zone" })
  zones.push({ ...zone, account: { id: "c".repeat(32) } })
  assert.equal((await check()).status, 409)
  zones.push(zone)
  assert.equal((await check()).status, 409)
  assert.equal(mock.mock.callCount(), 3)
})

test("catch-all requires read consent and a single managed zone before contacting Cloudflare", async (t) => {
  const { check, mock } = setup(t)
  assert.equal((await check({ method: "POST" })).status, 405)
  assert.equal((await check({ granted: scopes.slice(0, -1) })).status, 403)
  assert.equal((await check({ token: "" })).status, 403)
  assert.equal((await check({ query: "domain=other.com" })).status, 400)
  assert.equal((await check({ query: "domain=example.com&domain=example.com" })).status, 400)
  assert.equal((await check({ origin: "https://ownmx.example.com" })).status, 400)
  assert.equal(mock.mock.callCount(), 0)
})

test("ambiguous catch-alls and provider errors do not disclose private data or claim connection", async (t) => {
  const { check, rule, mock } = setup(t)
  rule.actions[0].value.push("private")
  assert.equal((await check()).status, 502)
  rule.actions[0].value.pop()
  rule.matchers = [{ type: "literal", field: "to", value: "hello@example.com" }]
  assert.equal((await check()).status, 502)
  mock.mock.mockImplementationOnce(() =>
    Response.json({ success: false, error: "private" }, { status: 403 }),
  )
  const failure = await check()
  assert.equal(failure.status, 502)
  assert.doesNotMatch(await failure.text(), /private|delegated/)
})
