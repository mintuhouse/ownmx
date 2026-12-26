import test from "node:test"
import assert from "node:assert/strict"
import { smtp } from "../src/smtp.ts"

const address = "hello@example.com"
const password = "secret"
const auth = "AUTH PLAIN " + btoa("\0HELLO@example.com\0" + password)
const hello = "EHLO mail.example.com"
const mail = "MAIL FROM:<hello@example.com>"
const rcpt = "RCPT TO:<Rita@example.org>"
const start = [hello, auth, mail, rcpt, "DATA"]
const lines = (...items) => items.join("\r\n") + "\r\n"

async function session(input, { authenticate, submit, fragment = false } = {}) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
  const submissions = []
  let replies = ""
  await smtp(
    {
      readable: new ReadableStream({
        start(controller) {
          if (fragment) {
            for (const b of bytes) controller.enqueue(Uint8Array.of(b))
          } else controller.enqueue(bytes)
          controller.close()
        },
      }),
      writable: new WritableStream({
        write(part) {
          replies += new TextDecoder().decode(part)
        },
      }),
    },
    {
      authenticate: authenticate ?? (async (user, pass) => user === address && pass === password),
      async submit(...args) {
        submissions.push(args)
        return submit ? submit(...args) : true
      },
    },
  )
  const codes = Array.from(replies.matchAll(/^(\d{3}) /gm), (m) => +m[1])
  return { codes, replies, submissions }
}

test("AUTH PLAIN, fragmented UTF-8, envelope recipients and dot transparency", async () => {
  const result = await session(
    lines(
      hello,
      auth,
      mail + " SIZE=80",
      rcpt,
      rcpt,
      "RCPT TO:<info@other.example>",
      "DATA",
      "From: hello@example.com",
      "",
      "..Hello! ☕",
      "...",
      ".",
      "QUIT",
    ),
    { fragment: true },
  )
  assert.match(result.replies, /250-AUTH PLAIN LOGIN\r\n250 SIZE 2097152/)
  assert.deepEqual(result.codes, [220, 250, 235, 250, 250, 250, 250, 354, 250, 221])
  assert.deepEqual(result.submissions, [
    [
      address,
      password,
      ["Rita@example.org", "info@other.example"],
      lines("From: hello@example.com", "", ".Hello! ☕", ".."),
    ],
  ])
})

test("both LOGIN forms and challenged PLAIN work", async () => {
  const variants = [
    ["AUTH LOGIN", btoa(address), btoa(password)],
    ["AUTH LOGIN " + btoa(address), btoa(password)],
    ["AUTH PLAIN", auth.split(" ")[2]],
  ]
  await Promise.all(
    variants.map(async (credentials) => {
      const { codes } = await session(lines(hello, ...credentials, "QUIT"))
      assert.deepEqual(codes.slice(-2), [235, 221])
      assert.equal(codes.filter((c) => c === 334).length, credentials.length - 1)
    }),
  )
})

test("authentication is required and errors end the session", async () => {
  const invalid = ["!!", btoa("other\0" + address + "\0secret"), btoa("\0" + address + "\0wrong")]
  await Promise.all(
    invalid.map(async (bad) => {
      const { codes, submissions } = await session(
        lines(hello, mail, rcpt, "DATA", "AUTH PLAIN " + bad, ...start, ".", "QUIT"),
      )
      assert.deepEqual(codes.slice(0, 5), [220, 250, 530, 530, 530])
      assert.ok([501, 535].includes(codes.at(-1)))
      assert.deepEqual(submissions, [])
    }),
  )
})

test("sender is bound to login and RSET clears the envelope", async () => {
  const { codes, submissions } = await session(
    lines(
      hello,
      auth,
      "MAIL FROM:<other@example.com>",
      rcpt,
      mail,
      "RCPT TO:<invalid>",
      rcpt,
      "RSET",
      "DATA",
      "QUIT",
    ),
  )
  assert.deepEqual(codes, [220, 250, 235, 553, 503, 250, 553, 250, 250, 503, 221])
  assert.deepEqual(submissions, [])
})

test("size, recipient and command limits apply", async () => {
  const rcpts = Array.from({ length: 11 }, (_, i) => "RCPT TO:<x" + i + "@example.org>")
  const result = await session(
    lines(hello, auth, mail + " SIZE=2097153", mail, ...rcpts, "DATA", "body", ".", "DATA", "QUIT"),
  )
  assert.equal(result.codes[3], 552)
  assert.deepEqual(result.codes.slice(-5), [452, 354, 250, 503, 221])
  assert.equal(result.submissions[0][2].length, 10)
  assert.equal((await session(lines("NOOP").repeat(81))).codes.at(-1), 421)
})

test("invalid framing, truncation, bad encoding and excessive DATA cannot reach submit", async () => {
  const malformed = [
    lines(...start) + "hello\n.\r\nQUIT\r\n",
    lines(...start, "a\rb", ".", "QUIT"),
    lines(...start, "a\0b", ".", "QUIT"),
    lines(...start, "incomplete"),
    Uint8Array.from([...new TextEncoder().encode(lines(...start)), 255, 13, 10, 46, 13, 10]),
    lines(...start, "x".repeat(999), ".", "QUIT"),
    lines(...start) + lines("x".repeat(998)).repeat(2098) + lines(".", "QUIT"),
  ]
  await Promise.all(
    malformed.map(async (input) => {
      const { codes, submissions } = await session(input)
      assert.deepEqual(submissions, [])
      assert.ok([421, 500, 552, 554].includes(codes.at(-1)))
    }),
  )
})

test("permanent validation failures and temporary submission failures are distinguishable", async () => {
  const input = lines(...start, "message", ".", "QUIT")
  const rejected = await session(input, { submit: async () => false })
  assert.deepEqual(rejected.codes.slice(-2), [554, 221])
  const failed = await session(input, {
    submit: async () => {
      throw new Error(password)
    },
  })
  assert.equal(failed.codes.at(-1), 451)
  assert.ok(!failed.replies.includes(password))
})
