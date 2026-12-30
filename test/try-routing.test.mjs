import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("../examples/try-routing.mjs", import.meta.url))

function demo(...args) {
  return spawnSync(process.execPath, [script, ...args], { env: {}, encoding: "utf8" })
}

test("the offline tutorial traces the Worker decision for each sample recipient", () => {
  const { status, stdout, stderr } = demo()
  assert.equal(status, 0, stderr)
  assert.match(stdout, /No mail is sent/)
  const expectRoute = (name, route) =>
    assert.ok(stdout.includes(name + "@northpine.example\n  " + route), stdout)
  expectRoute("hello", "exact alias → hello@inbox.example")
  expectRoute("shop-old", "Rejected · exact alias paused, no fallback")
  expectRoute("shop-launch", "wildcard shop-* → shop@northpine.example → shop@inbox.example")
  expectRoute(
    "order-1042",
    "regex ^order-[0-9]+$ → orders@northpine.example → orders@inbox.example",
  )
  expectRoute("mystery", "catch-all * → hello@northpine.example → hello@inbox.example")
  expectRoute("mystery", "Rejected · no matching rule")
})

test("a custom run accepts local names or addresses and can turn off the catch-all", () => {
  const { status, stdout, stderr } = demo(
    "--no-catchall",
    "shop-beta",
    "ORDER-7@Northpine.example",
    "order-x",
  )
  assert.equal(status, 0, stderr)
  assert.match(stdout, /shop-beta@northpine\.example\n  wildcard/)
  assert.match(stdout, /ORDER-7@Northpine\.example\n  regex/)
  assert.match(stdout, /order-x@northpine\.example\n  Rejected · no matching rule/)
  assert.doesNotMatch(stdout, /mystery/)
})

test("reject other domains, malformed recipients and unexpected options without echoing input", () => {
  for (const input of ["owner@other.example", "bad..address", "--token=unused"]) {
    const { status, stdout, stderr } = demo("hello", input)
    assert.equal(status, 1)
    assert.equal(stdout, "")
    assert.match(stderr, /northpine\.example/)
    assert.equal(stderr.includes(input), false)
  }
})
