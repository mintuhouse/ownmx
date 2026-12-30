import assert from "node:assert/strict"
import test from "node:test"
import { watchForward } from "../scripts/watch-forward.mjs"

const address = "hello+test@example.org"
const timestamp = "2026-12-30T12:00:00Z"
const event = (action, failed = 0) => ({
  timestamp,
  data: { alias: address, action, succeeded: 1, failed },
})
const exact = { match: "exact", enabled: true, target: address }

function watch(t, poll) {
  const prompt = t.mock.fn()
  const wait = t.mock.fn()
  let calls = 0
  const api = (path) => {
    const { pathname, searchParams } = new URL(path, "https://admin.example/api/")
    calls++
    if (calls === 1) {
      assert.equal(pathname, "/api/resolve")
      assert.equal(searchParams.get("address"), address)
      return exact
    }
    assert.equal(pathname, "/api/events")
    assert.equal(searchParams.get("alias"), address)
    if (calls === 2) {
      assert.equal(prompt.mock.callCount(), 0)
      assert.equal(searchParams.has("after"), false)
      return { checkpoint: "7", events: [event("forward")] }
    }
    assert.equal(searchParams.get("after"), "7")
    assert.equal(prompt.mock.callCount(), 1)
    assert.match(prompt.mock.calls[0].arguments[0], /^OwnMX receive [a-f0-9]{8}$/)
    return { events: poll() }
  }
  return { result: watchForward(address, api, prompt, wait), wait }
}

test("watch waits for a fresh exact forward and asks for inbox confirmation", async (t) => {
  const poll = t.mock.fn(() => [event("forward")])
  poll.mock.mockImplementationOnce(() => [event("forward_regex"), event("submit")])
  const { result, wait } = watch(t, poll)
  const observed = await result
  assert.equal(poll.mock.callCount(), 2)
  assert.equal(wait.mock.callCount(), 2)
  assert.equal(observed.kind, "observed")
  assert.equal(observed.timestamp, timestamp)
  assert.match(observed.help, /confirm receipt/)
})

test("a partial forward warns about duplicate deliveries", async (t) => {
  const result = await watch(t, () => [event("forward", 1)]).result
  assert.equal(result.kind, "failed")
  assert.equal(result.title, "Forwarded to 1 of 2")
  assert.match(result.help, /duplicates/)
})

test("watch skips the prompt for paused, blocked or pattern routes", async (t) => {
  const prompt = t.mock.fn()
  const reject = (route, error) =>
    assert.rejects(
      watchForward(address, () => ({ ...exact, ...route }), prompt, t.mock.fn()),
      error,
    )
  await reject({ enabled: false }, /paused/)
  await reject({ blocked: "loop" }, /loop/)
  await reject({ match: "catchall" }, /exact alias/)
  assert.equal(prompt.mock.callCount(), 0)
})

test("watch times out after 24 empty polls", async (t) => {
  const poll = t.mock.fn(() => [])
  await assert.rejects(watch(t, poll).result, /timed out/i)
  assert.equal(poll.mock.callCount(), 24)
})

test("malformed activity never counts as a successful forward", async (t) => {
  const sample = event("forward")
  const rows = [
    { ...sample, timestamp: "unexpected" },
    { ...sample, data: { ...sample.data, succeeded: 0 } },
    { ...sample, data: { ...sample.data, failed: "0" } },
    event("blocked_loop"),
  ]
  await Promise.all(
    rows.map((row) => assert.rejects(watch(t, () => [row]).result, /Invalid forwarding activity/)),
  )
})
