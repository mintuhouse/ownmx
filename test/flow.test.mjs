import assert from "node:assert/strict"
import test from "node:test"
import {
  canTestSending,
  selectedDomain,
  pendingSetup,
  aliasName,
  aliasAddress,
  domainCatalog,
  describe,
  eventCounts,
  eventAdvice,
  processorReview,
  ruleOutcome,
  routeCheck,
  routeSummary,
  routePresentation,
  parseTargets,
} from "../public/flow.js"

const alias = { address: "test@example.org", enabled: true }

test("processor changes warn only about forwarding and stop on stale or protected settings", () => {
  const route = { match: "catchall", pattern: "*", target: alias.address, enabled: true }
  const data = { address: "dmarc-reports@example.org", enabled: true }
  const preview = { ...data, automatic: false, reports: 2, withoutProcessor: route }
  const off = { ...data, enabled: false }
  const review = processorReview(data, preview)
  assert.match(review.outcome, /Catch-all.*test@example.org/)
  assert.match(review.warning, /Late reports/)
  assert.match(processorReview(off, { ...preview, enabled: false }).warning, /stops ordinary mail/)
  for (const change of [
    { enabled: false },
    { blocked: "loop" },
    { match: "none", enabled: false },
  ]) {
    const safe = processorReview(data, { ...preview, withoutProcessor: { ...route, ...change } })
    assert.equal(safe.warning, "")
    assert.match(safe.outcome, /reject/)
  }
  for (const change of [
    { address: alias.address },
    { enabled: false },
    { automatic: true },
    { withoutProcessor: { match: "exact" } },
  ])
    assert.ok(processorReview(data, { ...preview, ...change }).stop)
})

function event(action, failed = 0, address = alias.address) {
  return {
    timestamp: "2026-12-25T00:00:00Z",
    data: { alias: address, action, failed, succeeded: 2 - failed },
  }
}

test("activity counts visible events once, including partial failures", () => {
  const events = [
    { name: "mail.failed", ...event("forward", 1) },
    { name: "mail.forwarded", ...event("forward") },
    { name: "mail.failed", ...event("submit", 2) },
    { name: "alias.changed", ...event("created") },
  ]
  assert.equal(eventCounts([]).size, 0)
  assert.deepEqual(Object.fromEntries(eventCounts(events)), {
    "mail.failed": 2,
    "mail.forwarded": 1,
    "alias.changed": 1,
  })
})

test("route check uses current settings and incoming mail only", () => {
  const good = event("forward")
  assert.equal(routeCheck(alias, [good]).kind, "observed")
  assert.equal(routeCheck({ ...alias, enabled: false }, [good]).kind, "paused")
  assert.equal(routeCheck(alias, [event("submit"), event("updated"), good]).kind, "waiting")
  assert.equal(routeCheck(alias, [event("forward", 0, "other@example.org")]).kind, "waiting")
  assert.equal(
    routeCheck(alias, [event("password_revoked"), event("forward", 1), good]).kind,
    "failed",
  )
  assert.match(routeCheck(alias, [event("blocked_loop", 2)]).help, /managed domain/)
  assert.equal(describe(event("forward", 1)), "Forwarded to 1 of 2")
  assert.equal(describe(event("submit", 1)), "Provider accepted 1 of 2")
})

test("pattern events label activity without proving the target's exact route", () => {
  for (const [kind, label] of [
    ["wildcard", "Wildcard"],
    ["regex", "Regular expression"],
    ["catchall", "Catch-all"],
  ]) {
    const good = event("forward_" + kind)
    const blocked = event("blocked_loop_" + kind, 2)
    assert.equal(describe(good), label + " · Forwarded to 2 of 2")
    assert.equal(describe(blocked), label + " · Forwarding loop blocked")
    assert.equal(routeCheck(alias, [good, blocked]).kind, "waiting")
    assert.equal(routeCheck(alias, [blocked, event("forward")]).kind, "observed")
    assert.equal(routeCheck(alias, [good, event("forward", 1)]).kind, "failed")
  }
})

const parse = (value) => parseTargets(value, ["example.org"])
test("onboarding accepts pasted lists and catches common inbox problems", () => {
  assert.deepEqual(parse(" a@example.net ; b@example.net\nc@example.net, ").targets, [
    "a@example.net",
    "b@example.net",
    "c@example.net",
  ])
  assert.match(parse("me@example.net, ME@example.net").error, /duplicate/)
  assert.match(parse("ALIAS@EXAMPLE.ORG").error, /loop/)
  assert.ok(parse("Missing domain").error)
  assert.ok(parse(",,").error)
  assert.ok(parse(Array.from({ length: 11 }, (_, i) => i + "@example.net").join(",")).error)
})

test("domain discovery distinguishes unavailable, inactive and subdomain zones without hiding configured domains", () => {
  const managed = ["example.org", "mx.eu.example.net", "private.example"]
  const visible = [
    { domain: "example.org", status: "pending", managed: true },
    { domain: "example.net", status: "active", managed: false },
    { domain: "unrelated.example", status: "moved", managed: false },
  ]
  const catalog = domainCatalog(managed, visible)
  assert.deepEqual(
    catalog.map((z) => z.status),
    ["pending", "subdomain", "no visible zone", "active", "moved"],
  )
  assert.deepEqual(
    catalog.filter((z) => z.managed).map((z) => z.domain),
    managed,
  )
  assert.ok(domainCatalog(managed).every((z) => z.status === undefined))
  assert.equal(domainCatalog(["notexample.net"], visible)[0].status, "no visible zone")
  visible[1].status = "moved"
  assert.equal(domainCatalog(managed, visible)[1].status, "parent moved")
})

test("setup only offers changes consistent with route provenance and permission", () => {
  const base = {
    route: "connected",
    verified: true,
    routing: true,
    canCreate: true,
    canDisconnect: true,
  }
  for (const ownership of ["external", "conflict", "changed", undefined]) {
    const view = routePresentation({ ...base, ownership }, true)
    assert.ok(!view.action)
    assert.notEqual(view.label, "Managed by OwnMX")
  }
  const own = { ...base, ownership: "managed" }
  assert.equal(routePresentation(own, false).action, "disconnect")
  assert.equal(routePresentation({ ...own, canDisconnect: false }, true).action, "authorize")
  assert.equal(
    routePresentation({ ...own, ownership: "changed", canForget: true }, true).action,
    "forget",
  )
  const free = { ...base, route: "missing", ownership: "empty" }
  assert.equal(routePresentation(free, true).action, "connect")
  assert.equal(routePresentation({ ...free, canCreate: false }, true).action, "authorize")
  for (const extra of [{ parentZone: "example.org" }, { verified: false }, { routing: false }])
    assert.ok(!routePresentation({ ...free, ...extra }, true).action)
  assert.ok(!routePresentation(free, false).action)
})

test("pasting an address only strips the selected domain", () => {
  assert.equal(aliasName(" news+tag@EXAMPLE.ORG ", "example.org"), "news+tag")
  assert.equal(aliasName(" news ", "example.org"), "news")
  for (const input of ["news@elsewhere.org", "news@sub.example.org", "news@other@example.org"])
    assert.ok(aliasName(input, "example.org").includes("@"))
})

test("activation and alias editing accept the same address only on the selected domain", () => {
  const domain = "example.org"
  for (const value of [" Test+news ", "Test+news@EXAMPLE.ORG"]) {
    assert.equal(aliasAddress(value, domain), "test+news@example.org")
  }
  for (const value of [
    "",
    "bad..name",
    ".name",
    "test@elsewhere.example",
    "a@@example.org",
    "*",
    "a".repeat(65),
  ]) {
    assert.throws(() => aliasAddress(value, domain))
  }
  assert.throws(() => aliasAddress("a".repeat(64), ("d".repeat(62) + ".").repeat(3) + "org"))
})

test("remember only a current domain and check progress only for the original pending setup", () => {
  const domains = ["a.example", "b.example"]
  assert.equal(selectedDomain(domains, "b.example"), "b.example")
  assert.equal(selectedDomain(domains, "removed.example"), "a.example")
  assert.equal(selectedDomain([], "removed.example"), undefined)
  const setup = { domain: "a.example", status: "pending" }
  assert.equal(pendingSetup("a.example", "setup", setup), true)
  assert.equal(pendingSetup("b.example", "setup", setup), false)
  assert.equal(pendingSetup("a.example", "domains", setup), false)
  assert.equal(pendingSetup(undefined, "setup", setup), false)
  assert.equal(pendingSetup("a.example", "setup", undefined), false)
  for (const status of ["active", "review", "disconnecting"]) {
    assert.equal(pendingSetup("a.example", "setup", { ...setup, status }), false)
  }
})

test("the delivery test needs its own API permission and a configured Worker provider", () => {
  const sending = { ...alias, provider: "ses", sendApi: true, sendSmtp: false }
  const providers = { ses: true, cloudflare: false }
  assert.equal(canTestSending(sending, providers), true)
  for (const disabled of [
    { enabled: false },
    { sendApi: false, sendSmtp: true },
    { provider: null },
    { provider: "cloudflare" },
  ])
    assert.equal(canTestSending({ ...sending, ...disabled }, providers), false)
})

test("event guidance separates provider acceptance, partial sends and loop protection", () => {
  assert.match(eventAdvice(event("submit")), /confirm receipt/)
  assert.match(eventAdvice(event("submit", 1)), /duplicates/)
  assert.match(eventAdvice(event("submit", 2)), /suppression/)
  assert.match(eventAdvice(event("blocked_loop_regex", 2)), /forwarding loop/)
  assert.match(eventAdvice(event("forward_wildcard", 1)), /duplicates/)
  assert.equal(routeCheck(alias, [event("forward", 1)]).help, eventAdvice(event("forward", 1)))
})

test("route summaries keep local state, exact routing and verification distinct", () => {
  const check = { enabled: true, verified: true, route: "connected", ownership: "managed" }
  const report = { routing: true }
  const summary = (changes, info = report) => routeSummary(alias, { ...check, ...changes }, info)
  assert.equal(summary({}).issue, false)
  assert.match(summary({ ownership: "external" }).label, /External/)
  for (const [change, expected] of [
    [{ loop: true }, /loop/],
    [{ verified: false }, /Verify/],
    [{ route: "missing" }, /exact/],
    [{ route: "conflict" }, /Conflicting/],
    [{ ownership: "changed" }, /changed/],
    [{ enabled: false }, /Refresh/],
  ]) {
    assert.equal(summary(change).issue, true)
    assert.match(summary(change).label, expected)
  }
  assert.equal(summary({}, { routing: false }).issue, true)
  assert.equal(summary({}, { routing: true, parentZone: "example.org" }).issue, true)
  assert.equal(
    routeSummary(alias, check, report, { address: alias.address, status: "pending" }).issue,
    true,
  )
  assert.equal(routeSummary(alias, null, report).issue, true)
  assert.match(
    routeSummary({ ...alias, enabled: false }, { ...check, enabled: false }, report).label,
    /Paused/,
  )
})

test("rule previews distinguish forwarding, rejected matches and protected addresses", () => {
  const match = { match: "wildcard", pattern: "orders-*", target: alias.address, enabled: true }
  assert.equal(ruleOutcome(match), "Wildcard orders-* · test@example.org · Would forward")
  assert.match(ruleOutcome({ ...match, blocked: "loop" }), /loop, would reject/)
  assert.match(
    ruleOutcome({ ...match, enabled: false, match: "exact" }),
    /^Exact alias .*expired, would reject/,
  )
  assert.match(ruleOutcome({ match: "none" }), /Would reject/)
  assert.match(ruleOutcome({ match: "dmarc" }), /DMARC.*No forwarding/)
})
