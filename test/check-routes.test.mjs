import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("../scripts/check-routes.mjs", import.meta.url))
const domain = "pine.example"
const inboxes = ["owner@inbox.example", "backup@inbox.example"]
const shop = "shop@pine.example"
const orders = "orders@pine.example"
const fallback = "hello@pine.example"
const expired = "parcel-old@pine.example"
const paused = "paused@pine.example"
const aliases = [
  { address: shop, enabled: true, destinations: inboxes },
  { address: orders, enabled: true, destinations: [inboxes[0]], expiresAt: null },
  { address: fallback, enabled: true, destinations: [inboxes[1]], expiresAt: 4102444800 },
  { address: expired, enabled: true, destinations: inboxes, expiresAt: 1 },
  { address: paused, enabled: false, destinations: inboxes },
  { address: "hello@birch.example", enabled: true, destinations: inboxes },
]
const wildcard = {
  domain,
  kind: "wildcard",
  pattern: "parcel-*",
  priority: 20,
  target: shop,
  enabled: true,
}
const numeric = {
  ...wildcard,
  kind: "regex",
  pattern: "^parcel-[0-9]+$",
  priority: 10,
  target: orders,
}
const rules = [
  { ...wildcard, kind: "catchall", pattern: "*", priority: 1, target: fallback },
  wildcard,
  { ...wildcard, pattern: "parcel-?*", target: fallback },
  numeric,
  { ...wildcard, pattern: "parcel-hold-*", priority: 5, target: paused },
  { ...wildcard, pattern: "parcel-4*", priority: 2, enabled: false, target: fallback },
]
const routes = { version: 1, aliases, rules }
const exact = { address: shop, target: shop, match: "exact" }

// Exercise both output streams in a clean process, with no inherited credentials.
function check(t, config, cases, status, flags = ["--json"]) {
  const dir = mkdtempSync(join(tmpdir(), "ownmx-private-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = [config, cases].map((data) =>
    typeof data === "string" ? data : JSON.stringify(data),
  )
  const args = files.map((data, index) => {
    const path = join(dir, "sensitive-" + index + ".json")
    if (data !== undefined) writeFileSync(path, data)
    return path
  })
  const result = spawnSync(process.execPath, [script, ...args, ...flags], {
    encoding: "utf8",
    env: {},
  })
  assert.equal(result.status, status, result.stderr + result.stdout)
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /@|\.example|parcel-|ownmx-private-|sensitive-/i,
  )
  for (const [index, data] of files.entries()) {
    if (data !== undefined) assert.equal(readFileSync(args[index], "utf8"), data)
  }
  if (status === 2) return null
  if (!flags.includes("--json")) return result.stdout
  const report = JSON.parse(result.stdout)
  if (!flags.some((flag) => flag.startsWith("--at="))) assert.ok(!Object.hasOwn(report, "at"))
  assert.equal(report.results.length, cases.length)
  assert.deepEqual(
    report.results.map((row) => row.case),
    cases.map((_, index) => index + 1),
  )
  return report
}

test("route checks honor expiry, disabled rules, numeric priority, ties and catch-all boundaries", (t) => {
  const cases = [
    { ...exact, destinations: inboxes.toReversed() },
    { address: expired, target: null, match: "exact", destinations: [] },
    {
      address: "PARCEL-42@pine.example",
      target: orders,
      match: "regex",
      destinations: [inboxes[0]],
    },
    { address: "parcel-blue@pine.example", target: shop, match: "wildcard" },
    { address: "parcel-hold-1@pine.example", target: null, match: "wildcard" },
    { address: "unknown@pine.example", target: fallback, match: "catchall" },
    { address: "unknown@birch.example", target: null, match: "none" },
  ]
  const { passed, failed, results } = check(t, routes, cases, 0)
  assert.equal(passed, cases.length)
  assert.equal(failed, 0)
  assert.deepEqual(
    results.map((row) => row.match),
    cases.map((row) => row.match),
  )
  assert.deepEqual(
    results.map((row) => row.action),
    cases.map((row) => (row.target ? "forward" : "reject")),
  )
  assert.deepEqual(
    results.map((row) => row.reason),
    [undefined, "expired", undefined, undefined, "paused", undefined, "unmatched"],
  )
  assert.ok(results.every((row) => row.ok === true))
})

test("--at expires exact and wildcard targets at the deadline without falling through", (t) => {
  const plan = {
    ...routes,
    aliases: aliases.map((row) => (row.address === paused ? { ...row, expiresAt: 1 } : row)),
    rules: [{ ...wildcard, target: expired }, rules[0]],
  }
  const cases = (target) => [
    { address: expired, target, match: "exact" },
    { address: "parcel-blue@pine.example", target, match: "wildcard" },
    { address: paused, target: null, match: "exact" },
  ]
  assert.equal(check(t, plan, cases(expired), 0, ["--at=0", "--json"]).at, 0)
  assert.equal(check(t, plan, cases(null), 0, ["--json", "--at=1"]).at, 1)
  const text = check(t, plan, cases(null), 0, ["--at=1"])
  assert.match(text, /1970-01-01T00:00:01/)
  assert.match(text, /PASS 1 .*exact.*reject \(expired\)/)
  const mismatch = check(t, plan, cases(expired), 1, ["--at=1", "--json"])
  assert.equal(mismatch.failed, 2)
  assert.equal(mismatch.results[1].reason, "expired")
  const last = check(t, plan, cases(null), 0, ["--at=253402300799", "--json"])
  assert.equal(last.at, 253402300799)
})

test("duplicate flags and invalid timestamps fail without echoing input", (t) => {
  for (const flags of [
    ["--json", "--json"],
    ["--at=0", "--at=1"],
    ["--sensitive-flag"],
    ["--at="],
    ["--at=-1"],
    ["--at=+1"],
    ["--at=1.5"],
    ["--at=1e3"],
    ["--at=253402300800"],
    ["--json", "--at=sensitive-input"],
  ])
    check(t, routes, [exact], 2, flags)
})

test("a changed inbox, match type or target fails only that case and prints no private input", (t) => {
  const cases = [
    { address: shop, target: shop },
    { ...exact, destinations: [inboxes[0], "changed@inbox.example"] },
    { ...exact, match: "catchall" },
    { address: "parcel-42@pine.example", target: shop },
    { address: expired, target: fallback },
    { address: fallback, target: null },
  ]
  const { passed, failed, results } = check(t, routes, cases, 1)
  assert.equal(passed, 1)
  assert.equal(failed, 5)
  assert.deepEqual(
    results.map((row) => row.ok),
    [true, false, false, false, false, false],
  )
  assert.deepEqual(
    results.map((row) => row.match),
    ["exact", "exact", "exact", "regex", "exact", "exact"],
  )
  assert.deepEqual(
    results.map((row) => row.mismatches),
    [[], ["destinations"], ["match"], ["target"], ["target"], ["target"]],
  )
  check(t, routes, cases, 1, [])
})

test("malformed or missing inputs are errors, distinct from route mismatches", (t) => {
  check(t, undefined, [exact], 2)
  check(t, routes, '[{"address":"owner@pine.example"', 2, [])
  check(t, { ...routes, version: 2 }, [exact], 2)
  check(t, routes, [exact, { address: shop }], 2)
  check(t, routes, [{ ...exact, match: "parcel-invalid" }], 2)
  check(t, routes, [{ address: "DMARC-reports@pine.example", target: fallback }], 2)
})

test("invalid rules and cross-domain forwarding loops invalidate the whole export", (t) => {
  for (const rule of [
    { ...numeric, pattern: "(?=parcel-invalid)" },
    { ...numeric, priority: 0 },
    { ...numeric, target: "missing@pine.example" },
    { ...numeric, target: "hello@birch.example" },
  ]) {
    check(t, { ...routes, rules: [rule] }, [exact], 2)
  }
  const loop = {
    address: "loop@pine.example",
    destinations: ["hello@birch.example"],
    enabled: true,
  }
  check(t, { ...routes, aliases: [...aliases, loop] }, [exact], 2)
})

test("unsupported collectors and domains cannot silently pass as rejected recipients", (t) => {
  for (const address of ["DMARC-REPORTS@pine.example", "hello@outside.example"])
    check(t, routes, [{ address, target: null }], 2)
})

const file = (name) => fileURLToPath(new URL("../examples/" + name + ".json", import.meta.url))
test("the documented example runs without credentials or a writable filesystem", () => {
  const result = spawnSync(
    process.execPath,
    ["--permission", "--allow-fs-read=*", script, file("routes"), file("cases"), "--json"],
    { env: {}, encoding: "utf8" },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).passed, 3)
})
