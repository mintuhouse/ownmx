import assert from "node:assert/strict"
import test from "node:test"
import { routeCheck } from "../public/flow.js"

const alias = { address: "hello@example.org", enabled: true }
const status = { verified: true, routing: true, route: "connected", ownership: "managed" }
const forward = (succeeded, failed = 0) => ({
  timestamp: "2026-12-25T00:00:00Z",
  data: { alias: alias.address, action: "forward", succeeded, failed },
})

test("a previous forward cannot clear a current route or inbox problem", () => {
  for (const [change, help] of [
    [null, /Recheck Cloudflare/],
    [{ ...status, verified: false }, /Verify/],
    [{ ...status, routing: false }, /Syncing/],
    [{ ...status, ownership: "changed" }, /exact route/],
    [{ ...status, ownership: "empty", route: "missing" }, /exact route/],
    [{ ...status, ownership: "conflict", route: "conflict" }, /exact route/],
  ]) {
    const result = routeCheck(alias, [forward(1)], { status: change })
    assert.equal(result.kind, "blocked")
    assert.equal(result.timestamp, undefined)
    assert.match(result.help, help)
  }
  assert.equal(routeCheck({ ...alias, enabled: false }, [], { status }).kind, "paused")
})

test("setup holds affect only the activating alias and allow ready external routes", () => {
  for (const phase of ["pending", "disconnecting", "review"]) {
    const setup = { address: alias.address, status: phase }
    assert.equal(routeCheck(alias, [], { status, setup }).kind, "blocked")
    assert.equal(
      routeCheck(alias, [], { status, setup: { ...setup, address: "team@example.org" } }).kind,
      "waiting",
    )
  }
  assert.equal(
    routeCheck(alias, [], { status, setup: { ...alias, status: "active" } }).kind,
    "waiting",
  )
  assert.equal(
    routeCheck(alias, [forward(1)], { status: { ...status, ownership: "external" } }).kind,
    "observed",
  )
})

test("receiving guidance distinguishes partial, failed and accepted forwarding", () => {
  assert.match(routeCheck(alias, [forward(1, 1)]).help, /duplicates/)
  assert.match(routeCheck(alias, [forward(0, 2)]).help, /No forward was accepted/)
  assert.match(routeCheck(alias, [forward(2)]).help, /confirm receipt/)
})
