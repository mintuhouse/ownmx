import { issueCli } from "../src/cloudflare-auth.ts"
import { configureCloudflare, browserSession } from "./support/session.mjs"
import assert from "node:assert/strict"
import test from "node:test"
import worker from "../src/index.ts"
import { submission } from "../src/mail.ts"
import { database } from "./support/sqlite.mjs"

const origin = "https://admin.example.org"
const address = "hello@mail.example.org"
const destinations = ["maya@example.com", "Sam@example.net"]
const alias = { address, destinations, enabled: true, provider: "cloudflare" }
const legacySending = { sendApi: true, sendSmtp: true }

async function setup(t) {
  const env = {
    DB: database(),
    SESSION_SECRET: crypto.randomUUID(),
    DOMAINS: "example.org, mail.example.org",
    CF_ACCOUNT_ID: "a".repeat(32),
    CF_EMAIL_TOKEN: "test",
    SMTP_TLS_HOST: "smtp.example.org",
  }
  t.after(() => env.DB.close())
  const sent = []
  t.mock.method(globalThis, "fetch", async (request) => {
    const mail = await request.json()
    sent.push(mail)
    return Response.json({ success: true, result: { message_id: "id", queued: mail.recipients } })
  })
  configureCloudflare(env, origin)
  const key = { authorization: "Bearer " + (await issueCli(env, Infinity)).token }
  async function api(path, method = "GET", data, headers = key) {
    return worker.fetch(
      new Request(origin + "/api/" + path, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(data),
      }),
      env,
    )
  }
  const aliases = async () => (await (await api("state")).json()).aliases
  const issue = async () => (await (await api("password", "POST", { address })).json()).password
  return { env, sent, api, aliases, issue }
}

test("admin sessions require a valid token and same-origin writes", async (t) => {
  const { api, env } = await setup(t)
  assert.equal((await api("state", "GET", undefined, {})).status, 401)
  assert.equal((await api("session", "POST")).status, 405)
  assert.equal(
    (await api("state", "GET", undefined, { authorization: "Bearer " + env.SESSION_SECRET }))
      .status,
    401,
  )
  const cookie = await browserSession(t, env, origin)
  assert.equal((await api("state", "GET", undefined, { cookie })).status, 200)
  assert.equal((await api("aliases", "POST", alias, { cookie })).status, 403)
  assert.equal(
    (await api("aliases", "POST", alias, { cookie, origin: "https://other.example" })).status,
    403,
  )
  assert.equal((await api("aliases", "POST", alias, { cookie, origin })).status, 201)
  env.SESSION_SECRET = crypto.randomUUID()
  assert.equal((await api("state", "GET", undefined, { cookie })).status, 401)
})

test("alias CRUD normalizes managed addresses and prevents duplicate or looping routes", async (t) => {
  const { api, aliases } = await setup(t)
  const invalidAliases = [
    { address: "hello@elsewhere.test" },
    { destinations: [] },
    { destinations: [null] },
    { destinations: [42] },
    { destinations: ["local@example.org"] },
    { destinations: ["a@example.net", "A@example.net"] },
  ]
  await Promise.all(
    invalidAliases.map(async (invalid) => {
      assert.equal((await api("aliases", "POST", { ...alias, ...invalid })).status, 400)
    }),
  )
  assert.equal(
    (await api("aliases", "POST", { ...alias, address: address.toUpperCase() })).status,
    201,
  )
  assert.equal((await api("aliases", "POST", alias)).status, 409)
  assert.deepEqual(await aliases(), [{ ...alias, ...legacySending, hasPassword: false }])
  const updated = { ...alias, destinations: [destinations[1]], provider: null }
  assert.equal((await api("aliases", "PUT", updated)).status, 200)
  assert.deepEqual(await aliases(), [
    { ...updated, sendApi: false, sendSmtp: false, hasPassword: false },
  ])
  await api("aliases", "DELETE", { address })
  assert.deepEqual(await aliases(), [])
  assert.equal((await api("aliases", "PUT", alias)).status, 404)
})

test("mail fans out only for active aliases outside managed destination domains", async (t) => {
  const { api, env } = await setup(t)
  await api("aliases", "POST", alias)
  const forward = t.mock.fn(async () => {})
  const setReject = t.mock.fn()
  const message = { to: address.toUpperCase(), forward, setReject }
  await worker.email(message, env)
  assert.deepEqual(
    forward.mock.calls.map((call) => call.arguments[0]),
    destinations,
  )
  await assert.rejects(
    worker.email(
      {
        ...message,
        forward: async () => {
          throw Error()
        },
      },
      env,
    ),
  )
  await worker.email({ ...message, to: "unknown@example.org" }, env)
  await worker.email({ ...message, canBeForwarded: false }, env)
  await worker.email(message, { ...env, DOMAINS: env.DOMAINS + ",example.net" })
  await api("aliases", "PUT", { ...alias, enabled: false })
  await worker.email(message, env)
  assert.equal(setReject.mock.callCount(), 4)
  assert.equal(forward.mock.callCount(), 2)
})

test("admin send requires an active sender and builds a UTF-8 message", async (t) => {
  const { api, sent } = await setup(t)
  const mail = { address, to: destinations[0], subject: "Test", text: "Café" }
  assert.equal((await api("send", "POST", mail)).status, 409)
  await api("aliases", "POST", alias)
  assert.equal((await api("send", "POST", { ...mail, subject: "bad\r\n" })).status, 400)
  assert.equal((await api("send", "POST", mail)).status, 202)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].from, address)
  assert.deepEqual(sent[0].recipients, [mail.to])
  assert.equal(
    Buffer.from(sent[0].mime_message.split("\r\n\r\n")[1], "base64").toString(),
    mail.text,
  )
})

test("a partial forward waits for all destinations and reports only counts", async (t) => {
  const { api, env } = await setup(t)
  await api("aliases", "POST", alias)
  const warn = t.mock.method(console, "warn", () => {})
  const forwarded = []
  await worker.email(
    {
      to: address,
      async forward(to) {
        if (to === destinations[0]) throw new Error(to)
        forwarded.push(to)
      },
    },
    env,
  )
  assert.deepEqual(forwarded, [destinations[1]])
  assert.deepEqual(warn.mock.calls[0].arguments, ["Partial forward", { failed: 1, total: 2 }])
})

test("switching away and back cannot re-enable a password", async (t) => {
  const { api, env, issue } = await setup(t)
  await api("aliases", "POST", alias)
  const password = await issue()
  await api("aliases", "PUT", { ...alias, provider: "ses" })
  await api("aliases", "PUT", alias)
  assert.equal(await submission(env).authenticate(address, password), false)
})

test("SMTP passwords are hidden, rotated and rechecked for each submission", async (t) => {
  const { api, env, sent, aliases, issue } = await setup(t)
  await api("aliases", "POST", alias)
  const service = submission(env)
  const old = await issue()
  assert.equal(await service.authenticate(address, old), true)
  assert.deepEqual(await aliases(), [{ ...alias, ...legacySending, hasPassword: true }])
  const password = await issue()
  const raw = "From: " + address + "\r\n\r\nBody"
  assert.equal(await service.submit(address, old, destinations, raw), false)
  assert.equal(await service.authenticate(address, password), true)
  await api("password", "DELETE", { address })
  assert.equal(await service.authenticate(address, password), false)
  await issue()
  await api("aliases", "PUT", { ...alias, enabled: false })
  assert.equal((await aliases())[0].hasPassword, false)
  assert.equal(sent.length, 0)
})

test("SMTP accepts one matching From and removes blind recipients and sender overrides", async (t) => {
  const { api, env, sent, issue } = await setup(t)
  await api("aliases", "POST", alias)
  const password = await issue()
  const submit = (headers) =>
    submission(env).submit(address, password, destinations, headers + "\r\n\r\nBody")
  assert.equal(await submit("Subject: Missing sender"), false)
  assert.equal(await submit("From: other@example.org"), false)
  assert.equal(await submit("From: " + address + "\r\nFrom: " + address), false)
  assert.equal(
    await submit(
      "From: Maya <" + address + ">\r\nBcc: blind@example.net\r\nSender: other@example.org",
    ),
    true,
  )
  assert.equal(sent.length, 1)
  assert.equal(sent[0].from, address)
  assert.deepEqual(sent[0].recipients, destinations)
  assert.match(
    sent[0].mime_message,
    /^From: hello@mail\.example\.org\r\nMessage-ID: <[\w-]+@mail\.example\.org>\r\nDate: [^\r]+\r\n\r\nBody$/,
  )
  assert.equal(await submit('From: "Chen, Maya" <' + address + ">"), true)
  assert.equal(await submit("From: someone@example.net, Maya <" + address + ">"), false)
})

test("connect wires the opt-in SMTP service to the alias provider", async (t) => {
  const { api, env, sent, issue } = await setup(t)
  await api("aliases", "POST", alias)
  const auth = btoa("\0" + address + "\0" + (await issue()))
  const lines = [
    "EHLO example.net",
    "AUTH PLAIN " + auth,
    "MAIL FROM:<" + address + ">",
    "RCPT TO:<" + destinations[0] + ">",
    "DATA",
    "From: " + address,
    "",
    "Hi",
    ".",
    "QUIT",
    "",
  ]
  let replies = ""
  const socket = {
    protocol: "tcp",
    readable: new Response(lines.join("\r\n")).body,
    writable: new WritableStream({
      write(chunk) {
        replies += new TextDecoder().decode(chunk)
      },
    }),
  }
  await worker.connect(socket, { ...env, SMTP_TLS_HOST: undefined })
  await worker.connect({ ...socket, protocol: "udp" }, env)
  assert.equal(replies, "")
  await worker.connect(socket, env)
  assert.match(replies, /250 Accepted/)
  assert.deepEqual(sent[0].recipients, [destinations[0]])
})

test("status-only updates preserve a newer route, revoke on pause and cannot smuggle settings", async (t) => {
  const { api, aliases, issue } = await setup(t)
  await api("aliases", "POST", alias)
  const changed = { ...alias, destinations: ["new@example.net"] }
  await api("aliases", "PUT", changed)
  await issue()
  const patch = (enabled) => api("aliases", "PATCH", { address, enabled })
  assert.equal((await api("aliases", "PATCH", { ...alias, enabled: false })).status, 400)
  assert.equal((await patch("false")).status, 400)
  assert.equal((await patch(false)).status, 200)
  assert.deepEqual(await aliases(), [
    { ...changed, ...legacySending, enabled: false, hasPassword: false },
  ])
  assert.equal((await patch(false)).status, 200)
  assert.equal((await patch(true)).status, 200)
  assert.deepEqual(await aliases(), [{ ...changed, ...legacySending, hasPassword: false }])
  const result = await (await api("events?domain=MAIL.EXAMPLE.ORG")).json()
  assert.equal(result.events.filter((row) => row.data.action === "updated").length, 3)
  assert.equal((await api("events?domain=other.net")).status, 400)
  assert.deepEqual((await (await api("events?domain=example.org")).json()).events, [])
  await api("aliases", "DELETE", { address })
  assert.equal((await patch(true)).status, 404)
})

test("admin setup safely describes discovery without exposing callback destinations", async (t) => {
  const { env, api } = await setup(t)
  const setupInfo = async () => {
    const { release, ...settings } = (await (await api("state")).json()).setup
    assert.match(release, /^\d{4}\.\d{2}\.\d{2}$/)
    return settings
  }
  assert.deepEqual(await setupInfo(), { mcpUrl: null, webhooks: "off", workerName: null })
  env.MCP_ORIGIN = "https://example.org"
  env.MCP_WEBHOOK_ORIGINS = "discover"
  assert.deepEqual(await setupInfo(), {
    mcpUrl: "https://example.org/mcp",
    webhooks: "discover",
    workerName: null,
  })
  env.MCP_WEBHOOK_ORIGINS = "https://chatgpt.com"
  assert.equal((await setupInfo()).webhooks, "restricted")
  assert.ok(!JSON.stringify(await setupInfo()).includes("chatgpt.com"))
})

test("incoming loop blocks are recorded without disclosing a destination", async (t) => {
  const { env, api } = await setup(t)
  await api("aliases", "POST", alias)
  const setReject = t.mock.fn()
  await worker.email({ to: address, setReject }, { ...env, DOMAINS: env.DOMAINS + ",example.net" })
  assert.equal(setReject.mock.callCount(), 1)
  const { events } = await (await api("events?name=mail.failed")).json()
  assert.deepEqual(events[0].data, {
    alias: address,
    action: "blocked_loop",
    succeeded: 0,
    failed: 2,
  })
})

test("pattern routing is admin-only and forwards through the target without authorizing sending", async (t) => {
  const { env, api, issue } = await setup(t)
  await api("aliases", "POST", alias)
  const password = await issue()
  const rule = {
    domain: "mail.example.org",
    kind: "wildcard",
    pattern: "sales+*",
    priority: 5,
    target: address,
    enabled: true,
  }
  const mailTo = "sales+west@mail.example.org"
  assert.equal((await api("rules", "POST", rule, {})).status, 403)
  assert.equal((await api("rules?domain=mail.example.org", "GET", undefined, {})).status, 401)
  assert.equal(
    (await api("resolve?address=" + encodeURIComponent(mailTo), "GET", undefined, {})).status,
    401,
  )
  assert.equal((await api("rules", "POST", rule)).status, 201)
  const view = await api("resolve?address=" + encodeURIComponent(mailTo))
  assert.deepEqual(await view.json(), {
    match: "wildcard",
    pattern: rule.pattern,
    target: address,
    enabled: true,
  })
  const before = env.DOMAINS
  env.DOMAINS += ",example.net"
  assert.equal(
    (await (await api("resolve?address=" + encodeURIComponent(mailTo))).json()).blocked,
    "loop",
  )
  env.DOMAINS = before
  const forward = t.mock.fn(async () => {})
  const setReject = t.mock.fn()
  const msg = { to: mailTo, forward, setReject }
  await worker.email(msg, env)
  assert.deepEqual(
    forward.mock.calls.map((c) => c.arguments[0]),
    destinations,
  )
  assert.equal(await submission(env).authenticate(mailTo, password), false)
  assert.equal(
    (
      await api("send", "POST", {
        address: mailTo,
        to: destinations[0],
        subject: "demo",
        text: "test",
      })
    ).status,
    409,
  )
  await api("aliases", "PATCH", { address, enabled: false })
  await worker.email(msg, env)
  assert.equal(setReject.mock.callCount(), 1)
  assert.equal(forward.mock.callCount(), destinations.length)
})

for (const [kind, pattern] of [
  ["wildcard", "sales-*"],
  ["regex", "sales-[0-9]+"],
  ["catchall", "*"],
]) {
  test(kind + " events keep the target and match type without recipient details", async (t) => {
    const { env, api } = await setup(t)
    await api("aliases", "POST", alias)
    const rule = {
      domain: "mail.example.org",
      kind,
      pattern,
      priority: 1,
      target: address,
      enabled: true,
    }
    assert.equal((await api("rules", "POST", rule)).status, 201)
    const msg = { to: "sales-123@mail.example.org", forward: async () => {}, setReject() {} }
    await worker.email(msg, env)
    await worker.email(msg, { ...env, DOMAINS: env.DOMAINS + ",example.net" })
    const { events } = await (await api("events?alias=" + address)).json()
    assert.equal(events[0].name, "mail.failed")
    assert.deepEqual(events[0].data, {
      alias: address,
      action: "blocked_loop_" + kind,
      succeeded: 0,
      failed: 2,
    })
    assert.equal(events[1].name, "mail.forwarded")
    assert.deepEqual(events[1].data, {
      alias: address,
      action: "forward_" + kind,
      succeeded: 2,
      failed: 0,
    })
  })
}

test("Worker API and SMTP are independent, with revocation enforced after SMTP AUTH", async (t) => {
  const { api, env, sent, issue, aliases } = await setup(t)
  const service = submission(env)
  const mail = { address, to: destinations[0], subject: "Test", text: "Body" }
  const raw = "From: " + address + "\r\n\r\nBody"
  const patch = (sendApi, sendSmtp) => api("aliases", "PATCH", { address, sendApi, sendSmtp })
  assert.equal((await patch(true, false)).status, 404)
  assert.equal((await api("aliases", "POST", { ...alias, sendSmtp: true })).status, 201)
  assert.equal((await api("send", "POST", mail)).status, 403)
  const password = await issue()
  assert.equal(await service.authenticate(address, password), true)
  const updated = { ...alias, destinations: ["new@example.net"] }
  assert.equal((await api("aliases", "PUT", updated)).status, 200)
  assert.equal(await service.authenticate(address, password), true)
  assert.equal((await api("send", "POST", mail)).status, 403)
  assert.equal((await patch(true, false)).status, 200)
  assert.equal((await patch(true, false)).status, 200)
  assert.deepEqual(await aliases(), [
    { ...updated, sendApi: true, sendSmtp: false, hasPassword: false },
  ])
  assert.equal(await service.submit(address, password, destinations, raw), false)
  assert.equal((await api("password", "POST", { address })).status, 403)
  assert.equal((await api("send", "POST", mail)).status, 202)
  assert.equal(sent.length, 1)
  assert.equal((await patch(false, true)).status, 200)
  assert.equal(await service.authenticate(address, password), false)
  const replacement = await issue()
  assert.equal(await service.authenticate(address, replacement), true)
  assert.equal((await api("aliases", "PUT", { ...updated, sendSmtp: false })).status, 200)
  assert.equal((await api("aliases", "PUT", updated)).status, 200)
  assert.deepEqual(await aliases(), [
    { ...updated, sendApi: false, sendSmtp: false, hasPassword: false },
  ])
  const forward = t.mock.fn(async () => {})
  await worker.email({ to: address, forward }, env)
  assert.deepEqual(forward.mock.calls[0].arguments, updated.destinations)
})

test("permission writes reject invalid flags, mixed patches and missing providers", async (t) => {
  const { api, aliases } = await setup(t)
  const flags = { sendApi: false, sendSmtp: true }
  assert.equal((await api("aliases", "POST", { ...alias, sendApi: "false" })).status, 400)
  assert.equal((await api("aliases", "POST", { ...alias, provider: null, ...flags })).status, 400)
  assert.equal((await api("aliases", "POST", alias)).status, 201)
  assert.equal((await api("aliases", "PUT", { ...alias, sendSmtp: null })).status, 400)
  const invalid = [
    { sendApi: true },
    { ...flags, sendApi: 1 },
    { ...flags, sendSmtp: "true" },
    { ...flags, destinations },
    { ...flags, enabled: false },
    { ...flags, provider: "ses" },
  ]
  await Promise.all(
    invalid.map(async (input) => {
      assert.equal((await api("aliases", "PATCH", { address, ...input })).status, 400)
    }),
  )
  assert.deepEqual(await aliases(), [{ ...alias, ...legacySending, hasPassword: false }])
  assert.equal((await api("aliases", "PUT", { ...alias, provider: null })).status, 200)
  assert.equal((await api("aliases", "PATCH", { address, ...flags })).status, 409)
  assert.equal((await api("aliases", "PUT", alias)).status, 200)
  assert.deepEqual(await aliases(), [
    { ...alias, sendApi: false, sendSmtp: false, hasPassword: false },
  ])
})

test("a stored password alone never grants Worker SMTP access", async (t) => {
  const { env, api, issue, sent } = await setup(t)
  await api("aliases", "POST", alias)
  const password = await issue()
  const service = submission(env)
  assert.equal(await service.authenticate(address, password), true)
  // Simulate a partially updated row. Both paths must check permission
  // independently even if the old password hash is still present.
  await env.DB.prepare("UPDATE aliases SET send_smtp=0 WHERE address=?").bind(address).run()
  assert.equal(await service.authenticate(address, password), false)
  const raw = "From: " + address + "\r\n\r\nBody"
  assert.equal(await service.submit(address, password, destinations, raw), false)
  assert.equal((await api("aliases", "PATCH", { address, ...legacySending })).status, 200)
  assert.equal(await service.authenticate(address, password), false)
  assert.equal(sent.length, 0)
})
