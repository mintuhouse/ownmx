import { issueCli } from "../src/cloudflare-auth.ts"
import { configureCloudflare } from "./support/session.mjs"
import assert from "node:assert/strict"
import test from "node:test"
import worker from "../src/index.ts"
import { dnsSummary, catchallSummary } from "../public/setup.js"
import { database } from "./support/sqlite.mjs"

const domain = "example.org"
const env = { DB: database(), SESSION_SECRET: crypto.randomUUID(), DOMAINS: domain }
configureCloudflare(env, "https://route.example.org")
const headers = { Authorization: "Bearer " + (await issueCli(env, Infinity)).token }
const request = (path, init = { headers }) =>
  worker.fetch(new Request("https://route.example.org/api/" + path, init), env)

const answer = (type, data) => ({ type, data })
const status = (route, routing = true) => catchallSummary({ route, routing })
function dns(t, overrides = {}) {
  const mx = [answer(15, "20 route3.mx.cloudflare.net.")]
  const spf = [answer(16, '"v=spf1 include:_spf.mx.cloudflare.net ~all"')]
  const answers = {
    "example.org:MX": mx,
    "example.org:TXT": [answer(16, '"other-private-value"'), ...spf],
    "cf-bounce.example.org:MX": mx,
    "cf-bounce.example.org:TXT": spf,
    "cf-bounce._domainkey.example.org:TXT": [answer(16, '"v=DKIM1; p=YWJj" "ZGVm;"')],
    "_dmarc.example.org:TXT": [answer(16, '"v=DMARC1; p=reject;"')],
    ...overrides,
  }
  return t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.origin, "https://1.1.1.1")
    assert.equal(url.pathname, "/dns-query")
    assert.deepEqual(options.headers, { Accept: "application/dns-json" })
    assert.equal(options.redirect, "manual")
    assert.equal(url.searchParams.size, 2)
    const rows = answers[url.searchParams.get("name") + ":" + url.searchParams.get("type")]
    if (rows instanceof Response) return rows
    if (!rows) throw new Error("unknown or unavailable")
    return Response.json({ Status: 0, TC: false, Answer: rows })
  })
}

test("public DNS and delegated checks enforce authentication and managed domain boundaries", async (t) => {
  const mock = dns(t)
  assert.equal((await request("dns?domain=example.org", {})).status, 401)
  assert.equal((await request("cloudflare/catchall?domain=example.org")).status, 403)
  assert.equal((await request("dns?domain=example.org", { headers, method: "POST" })).status, 405)
  await Promise.all(
    [
      "",
      "domain=example.net",
      "domain=example.org&domain=example.net",
      "domain=example.org&extra=1",
    ].map(async (query) => assert.equal((await request("dns?" + query)).status, 400)),
  )
  assert.equal(mock.mock.callCount(), 0)
})

test("DNS check joins TXT chunks and reports mail signals without exposing TXT or credentials", async (t) => {
  const mock = dns(t)
  const response = await request("dns?domain=EXAMPLE.ORG")
  assert.equal(response.headers.get("cache-control"), "no-store")
  const report = await response.json()
  assert.deepEqual(report, {
    domain,
    mx: "cloudflare",
    spf: "cloudflare",
    bounceMx: "cloudflare",
    bounceSpf: "cloudflare",
    dkim: "published",
    dmarc: "reject",
  })
  assert.equal(mock.mock.callCount(), 6)
  assert.equal(dnsSummary(report, "cloudflare").length, 6)
  for (const provider of ["ses", "postmark", "smtp"]) {
    const summary = dnsSummary(report, provider)
    assert.equal(summary.length, 3)
    assert.doesNotMatch(JSON.stringify(summary), /Bounce|DKIM/)
  }
})

test("DNS check separates conflicts, missing records and inconclusive responses", async (t) => {
  dns(t, {
    "example.org:MX": [
      { type: 15, data: "1 route2.mx.cloudflare.net." },
      { type: 15, data: "10 mx.example.com." },
    ],
    "example.org:TXT": [
      { type: 16, data: "v=spf1 -all" },
      { type: 16, data: "v=spf1 ~all" },
    ],
    "cf-bounce.example.org:MX": Response.json({ Status: 3, TC: false }),
    "cf-bounce.example.org:TXT": Response.json({ Status: 2, TC: false }),
    "cf-bounce._domainkey.example.org:TXT": Response.json({ Status: 0, TC: true }),
    "_dmarc.example.org:TXT": [{ type: 16, data: "v=DMARC1; p=none; p=reject" }],
  })
  const report = await (await request("dns?domain=example.org")).json()
  assert.deepEqual(report, {
    domain,
    mx: "mixed",
    spf: "duplicate",
    bounceMx: "missing",
    bounceSpf: "unknown",
    dkim: "unknown",
    dmarc: "invalid",
  })
  const summary = JSON.stringify(dnsSummary(report, "cloudflare"))
  assert.match(summary, /Mixed mail hosts/)
  assert.match(summary, /Multiple SPF/)
  assert.match(summary, /Retry before editing/)
})

test("DNS errors and oversized payloads never suggest that records are absent", async (t) => {
  dns(t, {
    "example.org:MX": new Response(null, { status: 502 }),
    "example.org:TXT": null,
    "_dmarc.example.org:TXT": new Response("x".repeat(131073)),
    "cf-bounce.example.org:MX": [{ type: 15, data: "bad" }],
    "cf-bounce._domainkey.example.org:TXT": [{ type: 16, data: "v=DKIM1; p=;" }],
  })
  const report = await (await request("dns?domain=example.org")).json()
  assert.deepEqual(report, {
    domain,
    mx: "unknown",
    spf: "unknown",
    bounceMx: "unknown",
    bounceSpf: "cloudflare",
    dkim: "invalid",
    dmarc: "unknown",
  })
})

test("catch-all instructions distinguish connected targets from active routing", () => {
  assert.match(status("connected"), /points to this Worker.*precedence/)
  assert.match(status("connected", false), /not ready/)
  assert.match(status("no_zone", false), /parent zone/)
  assert.match(status("other"), /Another action/)
  assert.match(status("disabled"), /off/)
})

test("null MX explicitly declines mail and a conflicting MX set is inconclusive", async (t) => {
  dns(t, {
    "example.org:MX": [answer(15, "0 .")],
    "cf-bounce.example.org:MX": [answer(15, "0 ."), answer(15, "10 mail.example.org.")],
  })
  const report = await (await request("dns?domain=example.org")).json()
  assert.equal(report.mx, "null_mx")
  assert.equal(report.bounceMx, "unknown")
  assert.match(JSON.stringify(dnsSummary(report, "ses")), /explicitly declines mail/)
})
