import assert from "node:assert/strict"
import test from "node:test"
import { clientSettings, workerTest } from "../public/setup.js"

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
