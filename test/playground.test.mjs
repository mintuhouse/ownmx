import assert from "node:assert/strict"
import test from "node:test"
import { decide } from "../docs/assets/decision.js"
import { compilePattern as browserMatcher } from "../docs/assets/matcher.js"
import { rules, samples } from "../docs/assets/sample.js"
import { compilePattern } from "../src/pattern.ts"

test("site explains exact wins, paused reservations, wildcards, regex and optional fallback", () => {
  assert.deepEqual(
    samples.map((input) => decide(input, true).kind),
    ["exact", "paused", "wildcard", "regex", "catchall"],
  )
  assert.equal(decide("shop-OLD", true).target, undefined)
  assert.equal(decide("shop-old", false).kind, "paused")
  assert.equal(decide("shop-new", false).target, "shop")
  assert.equal(decide("order-00", false).target, "orders")
  assert.equal(decide("order-X", false).kind, "none")
  assert.equal(decide("order-X", true).target, "hello")
  for (const name of ["a..b", "", "hello@example.org", "a".repeat(65), "<b>"])
    assert.equal(decide(name, true).kind, "invalid")
})

test("bundled browser matcher agrees with Worker source on all playground patterns", () => {
  for (const { kind, pattern } of rules) {
    const match = compilePattern(kind, pattern)
    const browser = browserMatcher(kind, pattern)
    for (const value of [
      ...samples,
      "ORDER-0",
      "shop-",
      "shop-old",
      "..",
      "shop+new",
      "hello@",
      "a".repeat(65),
      "order-12a",
      "%",
      "a.b",
    ])
      assert.equal(browser(value), match(value))
  }
})
