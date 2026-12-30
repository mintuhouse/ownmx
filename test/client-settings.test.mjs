import assert from "node:assert/strict"
import test from "node:test"
import { clientSettings, workerTest, sendTest } from "../public/setup.js"

test("Gmail security matches the selected provider and SMTP port", () => {
  for (const provider of ["cloudflare", "ses"]) {
    const settings = clientSettings(provider)
    assert.match(settings.port, /^465/)
    assert.match(settings.gmailSecurity, /SSL on port 465/)
  }
  const postmark = clientSettings("postmark")
  assert.match(postmark.port, /^587/)
  assert.match(postmark.gmailSecurity, /TLS on port 587/)
  assert.match(clientSettings("smtp").gmailSecurity, /SSL for 465 or TLS for 587/)
})

test("changing an SES region never leaves a stale endpoint available to copy", () => {
  const selected = clientSettings("ses", " EU-West-2 ")
  assert.equal(selected.host, "email-smtp.eu-west-2.amazonaws.com")
  assert.equal(selected.region, "eu-west-2")
  for (const [input, invalid] of [
    ["", false],
    ["cn-north-1", false],
    ["us-east-1/path", true],
  ]) {
    const settings = clientSettings("ses", input)
    assert.equal(settings.host, null)
    assert.equal(settings.invalidRegion, invalid)
  }
  assert.equal(clientSettings("cloudflare", selected.region).host, "smtp.mx.cloudflare.net")
})

test("each Worker test gets a searchable subject within the API limit", (t) => {
  let id = 0
  t.mock.method(
    crypto,
    "randomUUID",
    () => String(++id).padStart(8, "0") + "-0000-4000-8000-000000000000",
  )
  const from = "sender@example.com"
  const to = "recipient@example.net"
  const message = workerTest(from, to)
  assert.equal(message.address, from)
  assert.equal(message.to, to)
  assert.match(message.subject, /^OwnMX test [a-f0-9]{8}$/)
  assert.ok(Buffer.byteLength(message.subject) <= 45)
  assert.notEqual(message.subject, workerTest(from, to).subject)
  assert.match(message.text, /Worker API.*direct SMTP/)
})

test("test sends preserve the search subject on uncertain responses without a second submission", async (t) => {
  const message = workerTest("hello@example.org", "inbox@example.net")
  const subject = message.subject
  await Promise.all(
    [
      new TypeError("network"),
      new DOMException("timeout", "TimeoutError"),
      Object.assign(new Error("unconfirmed"), { status: 502 }),
      Object.assign(new Error("request timed out"), { status: 408 }),
      {},
    ].map(async (response) => {
      const api = t.mock.fn(async () => {
        if (response instanceof Error) throw response
        return response
      })
      const result = await sendTest(api, message)
      assert.equal(result.title, "Delivery unknown")
      assert.match(result.help, /duplicate/)
      assert.equal(message.subject, subject)
      assert.equal(api.mock.callCount(), 1)
      assert.deepEqual(api.mock.calls[0].arguments, ["send", "POST", message])
    }),
  )
  assert.match((await sendTest(async () => ({ accepted: true }), message)).title, /accepted/)
  const blocked = Object.assign(new Error("See suppressions"), {
    status: 502,
    outcome: "suppressed",
  })
  assert.equal(
    (
      await sendTest(async () => {
        throw blocked
      }, message)
    ).help,
    blocked.message,
  )
  await assert.rejects(
    sendTest(async () => {
      throw Object.assign(new Error("Check recipient"), { status: 400 })
    }, message),
    /Check recipient/,
  )
})
