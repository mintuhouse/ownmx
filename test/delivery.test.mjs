import { test } from "node:test"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { configured, deliver, SuppressedAddress } from "../src/delivery.ts"

const from = "team@example.org"
const recipients = ["guest@example.net", "blind@example.net"]
const raw =
  "From: team@example.org\r\nTo: guest@example.net\r\nSubject: Hello\r\n\r\n" +
  "café".repeat(20000) +
  "\r\n"
const cf = { CF_ACCOUNT_ID: "a".repeat(32), CF_EMAIL_TOKEN: "token" }
const ses = {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "testkey",
  AWS_SECRET_ACCESS_KEY: "testsecret",
}

test("missing credentials and invalid destinations fail before network access", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw Error("unexpected fetch")
  })
  assert.equal(configured({}, "ses"), false)
  assert.equal(configured({ ...cf, CF_EMAIL_TOKEN: "" }, "cloudflare"), false)
  assert.equal(configured({ ...cf, CF_ACCOUNT_ID: "../invalid" }, "cloudflare"), false)
  const env = { ...ses, AWS_REGION: "us-east-1.invalid/path" }
  await assert.rejects(deliver(env, "ses", from, recipients, raw), /not configured/)
  assert.equal(fetch.mock.callCount(), 0)
})

test("Cloudflare sends the envelope separately from the raw message", async (t) => {
  const result = { message_id: "<id>", queued: recipients, delivered: [] }
  const fetch = t.mock.method(globalThis, "fetch", () => Response.json({ success: true, result }))
  await deliver(cf, "cloudflare", from, recipients, raw)
  const [request] = fetch.mock.calls[0].arguments
  assert.equal(
    request.url,
    `https://api.cloudflare.com/client/v4/accounts/${cf.CF_ACCOUNT_ID}/email/sending/send_raw`,
  )
  assert.equal(request.method, "POST")
  assert.equal(request.redirect, "manual")
  assert.equal(request.headers.get("authorization"), "Bearer token")
  assert.deepEqual(await request.json(), { from, recipients, mime_message: raw })
})

test("SES signs the UTF-8 MIME payload and temporary credentials with SigV4", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T16:35:00Z") })
  const fetch = t.mock.method(globalThis, "fetch", () => Response.json({ MessageId: "id" }))
  await deliver({ ...ses, AWS_SESSION_TOKEN: "session" }, "ses", from, recipients, raw)
  const [request] = fetch.mock.calls[0].arguments
  assert.equal(request.url, "https://email.us-east-1.amazonaws.com/v2/email/outbound-emails")
  assert.equal(request.method, "POST")
  assert.equal(request.redirect, "manual")
  assert.equal(request.headers.get("x-amz-security-token"), "session")
  assert.equal(request.headers.get("x-amz-date"), "20261225T163500Z")
  // Fixture calculated independently with Python hashlib and hmac.
  assert.equal(
    request.headers.get("authorization"),
    "AWS4-HMAC-SHA256 Credential=testkey/20261225/us-east-1/ses/aws4_request, " +
      "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, " +
      "Signature=4af2006b9f83c67d60e7f18aaa8faf1cea1af7de761928e5ce775c4355b0c1e4",
  )
  assert.deepEqual(await request.json(), {
    FromEmailAddress: from,
    Destination: { ToAddresses: recipients },
    Content: { Raw: { Data: Buffer.from(raw).toString("base64") } },
  })
})

test("failures reveal no provider details and do not trigger automatic retries", async (t) => {
  const responses = [
    new Response("sensitive", { status: 403 }),
    new Response("E_RECIPIENT_SUPPRESSED", { status: 400 }),
    Response.json({ success: false, errors: [{ code: "10205" }] }, { status: 400 }),
    Response.json({ success: false }),
    Response.json({ success: true, result: { message_id: "id", delivered: "invalid" } }),
    Response.json({ success: true, result: null }),
    Response.json({ success: true, result: { message_id: "id", permanent_bounces: recipients } }),
  ]
  const rejectedCases = responses.length
  const fetch = t.mock.method(globalThis, "fetch", () => {
    if (!responses.length) throw new Error("sensitive")
    return responses.shift()
  })
  for (let i = 0; i < rejectedCases; i++) {
    // oxlint-disable-next-line no-await-in-loop -- The mock consumes its responses in order.
    await assert.rejects(deliver(cf, "cloudflare", from, recipients, raw), {
      message: "Delivery failed",
    })
  }
  await assert.rejects(deliver(ses, "ses", from, recipients, raw), { message: "Delivery failed" })
  assert.equal(fetch.mock.callCount(), rejectedCases + 1)
})

test("Cloudflare binding works without a token and never falls back to REST on failure", async (t) => {
  const EMAIL = {
    send: async () => {
      throw Error("restricted")
    },
  }
  assert.equal(configured({ EMAIL }, "cloudflare"), true)
  const network = t.mock.method(globalThis, "fetch", () => {
    throw Error("unexpected fallback")
  })
  // Outside workerd the native module is unavailable. Fail closed even when a token exists.
  await assert.rejects(deliver({ ...cf, EMAIL }, "cloudflare", from, recipients, raw), {
    message: "Delivery failed",
  })
  assert.equal(network.mock.callCount(), 0)
})

test("binding suppression is actionable without exposing details or retrying partial success", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "cloudflare:email") return next(specifier, context)
      return { shortCircuit: true, url: "data:text/javascript,export class EmailMessage {}" }
    },
  })
  t.after(() => hooks.deregister())
  const network = t.mock.method(globalThis, "fetch", () => {
    throw Error("unexpected fallback")
  })
  let calls = 0
  const EMAIL = {
    async send() {
      calls++
      if (calls === 3) return
      throw Object.assign(new Error("private provider detail"), { code: "E_RECIPIENT_SUPPRESSED" })
    },
  }
  const send = () => deliver({ ...cf, EMAIL }, "cloudflare", from, recipients, raw)
  await assert.rejects(send(), SuppressedAddress)
  assert.equal(await send(), 1)
  assert.equal(calls, 4)
  assert.equal(network.mock.callCount(), 0)
})
