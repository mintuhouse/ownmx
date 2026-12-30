import assert from "node:assert/strict"
import test from "node:test"
import { forwardingTest, routeCheck } from "../public/flow.js"
import { listEvents, record } from "../src/journal.ts"
import { database } from "./support/sqlite.mjs"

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

test("starting a new forwarding test excludes previous deliveries, including after reconnect", async (t) => {
  const env = { DB: database(), DOMAINS: "example.org" }
  t.after(() => env.DB.close())
  const api = (path) => {
    const url = new URL(path, "https://admin.example/api/")
    assert.equal(url.pathname, "/api/events")
    const params = Object.fromEntries(url.searchParams)
    assert.equal(params.alias, alias.address)
    assert.deepEqual(
      Object.keys(params).toSorted(),
      params.after ? ["after", "alias", "limit"] : ["alias", "limit"],
    )
    return listEvents(env, { ...params, limit: Number(params.limit) })
  }
  const log = (action, failed = 0, match = "exact") =>
    record(env, undefined, alias.address, action, 1, failed, match)
  const begin = () => forwardingTest(api, alias)
  const check = (run) => forwardingTest(api, alias, run)

  assert.equal((await begin()).after, "0")
  await log("forward")
  const run = await begin()
  assert.equal(run.result.kind, "waiting")
  assert.match(run.subject, /^OwnMX receive [a-f0-9]{8}$/)
  await log("submit")
  await log("forward", 0, "catchall")
  assert.equal((await check(run)).result.kind, "waiting")
  await log("forward")
  const observed = await check(run)
  assert.equal(observed.result.kind, "observed")
  assert.equal(observed.subject, run.subject)
  assert.equal(observed.after, run.after)
  await log("forward", 1)
  const partial = await check(run)
  assert.equal(partial.result.kind, "failed")
  assert.match(partial.result.help, /duplicates/)

  const restarted = await begin()
  assert.notEqual(restarted.subject, run.subject)
  assert.equal((await check(restarted)).result.kind, "waiting")
  await log("updated")
  await log("forward")
  assert.equal((await check(restarted)).result.kind, "blocked")
})

test("invalid checkpoints and truncated activity cannot verify a test", async () => {
  await assert.rejects(
    forwardingTest(() => ({}), alias),
    /checkpoint/,
  )
  const run = await forwardingTest(() => ({ checkpoint: "42" }), alias)
  const gap = { events: [forward(1)], possibleGap: true }
  assert.equal((await forwardingTest(() => gap, alias, run)).result.kind, "blocked")
  const page = { events: [forward(1)], nextCursor: "92" }
  assert.equal((await forwardingTest(() => page, alias, run)).result.kind, "blocked")
})
