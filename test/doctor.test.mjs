import test from "node:test"
import assert from "node:assert/strict"
import { doctor } from "../scripts/doctor.mjs"

const origin = "https://worker.example"
const domain = "mail.example.org"
const token = "ownmx_cli_" + "sensitive".repeat(5) + "+/=="
const env = { OWNMX_ORIGIN: origin, OWNMX_SESSION: token }
const privateAlias = "personal@" + domain
const state = {
  domains: [domain, "other.example.org"],
  aliases: [
    {
      address: privateAlias,
      destinations: ["private@inbox.example"],
      enabled: true,
      provider: "ses",
      sendApi: true,
      sendSmtp: false,
    },
    {
      address: "another@other.example.org",
      enabled: true,
      provider: "cloudflare",
      sendApi: true,
      sendSmtp: false,
    },
  ],
  providers: { ses: true, cloudflare: false },
  setup: { webhooks: "discover", mcpUrl: origin + "/mcp" },
}

function setup(overrides = {}) {
  const calls = []
  const dnsCalls = []
  const fixtures = {
    "/.well-known/oauth-protected-resource/mcp": {
      resource: origin + "/mcp",
      authorization_servers: [origin],
      scopes_supported: ["ownmx:read"],
    },
    "/.well-known/oauth-authorization-server": {
      issuer: origin,
      token_endpoint: origin + "/oauth/token",
      scopes_supported: ["ownmx:read"],
    },
    "/api/state": state,
    ["/api/events?limit=50&domain=" + domain]: {
      events: [{ name: "mail.forwarded", data: { alias: privateAlias } }],
    },
    "/api/events?limit=50": { events: [] },
    "/api/mcp/grants": { grants: [{ id: "private-grant", subscriptions: 2, queued: 1 }] },
    ...overrides,
  }
  const fetcher = async (url, options) => {
    const path = url.slice(origin.length)
    calls.push({ url, path, options })
    const result = fixtures[path]
    if (result instanceof Error) throw result
    if (typeof result === "number") return new Response(token, { status: result })
    return Response.json(result)
  }
  const dnsCheck = async (args) => {
    dnsCalls.push(args)
    return {
      domain,
      routingMx: true,
      routingSpf: true,
      bounceMx: true,
      bounceSpf: true,
      dkimKey: true,
      dmarc: { policy: "reject" },
    }
  }
  return { calls, dnsCalls, fetcher, dnsCheck, env }
}

test("first run gives actionable setup guidance and makes no requests", async () => {
  const config = setup()
  const checks = await doctor([], { ...config, env: {} })
  assert.match(JSON.stringify(checks), /OWNMX_ORIGIN/)
  assert.match(JSON.stringify(checks), /migrations/)
  assert.equal(config.calls.length, 0)
  assert.equal(config.dnsCalls.length, 0)
})

test("doctor never sends credentials for invalid HTTPS origins, unknown arguments or short tokens", async () => {
  const config = setup()
  const unsafe = [
    "http://worker.example",
    "https://bad:pass@worker.example",
    "https://worker.example/",
    "https://worker.example/path",
    "invalid",
  ]
  await Promise.all(
    unsafe.map(async (value) => {
      const checks = await doctor([domain], {
        ...config,
        env: { ...env, OWNMX_ORIGIN: value },
      })
      assert.equal(checks[0].status, "error")
    }),
  )
  assert.equal((await doctor([privateAlias], config))[0].status, "error")
  assert.equal(config.calls.length, 0)
  assert.equal(config.dnsCalls.length, 0)
  const checks = await doctor([], { ...config, env: { ...env, OWNMX_SESSION: "short" } })
  assert.equal(checks.at(-1).status, "error")
  assert.ok(config.calls.every((row) => !row.options.headers.Authorization))
})

test("doctor accepts only CLI sessions and never sends deployment secrets", async () => {
  const config = setup()
  const key = "sensitive".repeat(8)
  await Promise.all(
    [
      undefined,
      key,
      "ownmx_cli_" + key + "\n",
      "ownmx_cli_" + key.repeat(60),
      "ownmx_cli_" + key,
    ].map(async (session) => {
      const checks = await doctor([], {
        ...config,
        env: { ...env, SESSION_SECRET: "ownmx_cli_" + key, OWNMX_SESSION: session },
      })
      const result = checks.at(-1)
      assert.equal(result.status, session ? "error" : "next")
      assert.ok(result.message.includes(origin + "/api/cli"))
      assert.doesNotMatch(result.message, /sensitive/)
    }),
  )
  assert.ok(config.calls.every((row) => !row.options.headers.Authorization))
})

test("doctor reports aggregate routing and event activity with strict request boundaries", async () => {
  const config = setup()
  const checks = await doctor(["--json", domain.toUpperCase()], config)
  assert.ok(!checks.some((row) => row.status === "error"))
  const output = JSON.stringify(checks)
  assert.match(output, /1 enabled out of 1/)
  assert.match(output, /Successful forwards 1/)
  assert.match(output, /Event subscriptions 2 · Queued callbacks 1/)
  assert.match(output, /verified ChatGPT callback origin/)
  assert.doesNotMatch(output, /personal|private|sensitive|another/)
  assert.deepEqual(config.dnsCalls, [["--routing-only", domain]])
  assert.match(output, /SES sending/)
  assert.doesNotMatch(output, /bounceMx|bounceSpf|dkimKey/)
  assert.equal(config.calls.length, 5)
  for (const { url, path, options } of config.calls) {
    assert.equal(new URL(url).origin, origin)
    assert.equal(options.method, "GET")
    assert.equal(options.redirect, "error")
    assert.equal(
      options.headers.Authorization,
      path.startsWith("/api/") ? "Bearer " + token : undefined,
    )
  }
})

test("rule target warnings count enabled rules separately from actual delivery failures", async (t) => {
  const now = 1800000000
  t.mock.method(Date, "now", () => now * 1000)
  const aliases = [
    { address: privateAlias, enabled: false, ruleUsage: { count: 2, catchAll: true } },
    { address: "old@" + domain, enabled: false, expiresAt: now, ruleUsage: { count: 1 } },
    { address: "soon@" + domain, enabled: true, expiresAt: now + 604800, ruleUsage: { count: 1 } },
    { address: "later@" + domain, enabled: true, expiresAt: now + 604801, ruleUsage: { count: 4 } },
    { ...state.aliases[1], enabled: false, ruleUsage: { count: 5 } },
  ]
  const config = setup({ "/api/state": { ...state, aliases } })
  const checks = await doctor([domain], config)
  const warnings = checks.filter((row) => row.check === "Rule targets")
  assert.deepEqual(
    warnings.map((row) => row.status),
    ["next", "next"],
  )
  assert.match(warnings[0].message, /3 enabled rules.*paused or expired.*catch-all/)
  assert.match(warnings[1].message, /1 enabled rule .*within 7 days/)
  assert.doesNotMatch(warnings[1].message, /catch-all/)
  assert.match(JSON.stringify(checks), /Mail failures 0/)
  assert.doesNotMatch(JSON.stringify(checks), /@|personal|sensitive/)
  assert.equal(config.calls.length, 5)
})

test("healthy targets and ordinary aliases need no rule review", async () => {
  const aliases = [
    { ...state.aliases[0], enabled: false },
    { ...state.aliases[1], ruleUsage: { count: 1, catchAll: true } },
    { address: "unused@" + domain, enabled: false, ruleUsage: { count: 0 } },
  ]
  const checks = await doctor([], setup({ "/api/state": { ...state, aliases } }))
  assert.ok(!checks.some((row) => row.check === "Rule targets"))
})

test("missing aliases and disabled MCP produce separate onboarding steps", async () => {
  const config = setup({
    "/api/state": { ...state, aliases: [], setup: { webhooks: "off" } },
    "/.well-known/oauth-protected-resource/mcp": 404,
    "/.well-known/oauth-authorization-server": 404,
    "/api/mcp/grants": { grants: [] },
  })
  const checks = await doctor([], config)
  assert.match(JSON.stringify(checks), /scripts\/admin.mjs create/)
  assert.match(JSON.stringify(checks), /MCP_ORIGIN/)
  assert.equal(config.dnsCalls.length, 0)
})

test("doctor rejects OAuth discovery with a stale or expanded scope", async () => {
  const config = setup({
    "/.well-known/oauth-authorization-server": {
      issuer: origin,
      token_endpoint: origin + "/oauth/token",
      scopes_supported: ["ownmx:read", "admin"],
    },
  })
  const result = (await doctor([], config)).find((row) => row.check === "MCP")
  assert.equal(result.status, "error")
  assert.match(result.message, /scope/)
})

test("failures redact resolver, Worker body and transport details", async () => {
  const config = setup({
    "/api/state": 401,
    "/.well-known/oauth-authorization-server": new Error(token),
  })
  const checks = await doctor([domain], {
    ...config,
    dnsCheck: async () => {
      throw new Error(privateAlias)
    },
  })
  assert.equal(checks.filter((row) => row.status === "error").length, 3)
  assert.doesNotMatch(JSON.stringify(checks), /personal|sensitive/)
  assert.equal(config.calls.length, 3)
})

test("missing migrations and an unmanaged domain avoid misleading activity claims", async () => {
  const config = setup({ "/api/events?limit=50": 500 })
  const checks = await doctor(["absent.example"], config)
  assert.match(JSON.stringify(checks), /DOMAINS/)
  assert.match(JSON.stringify(checks), /migrations/)
  assert.ok(!checks.some((row) => row.check === "Activity"))
})

test("retained failures and an empty success history prompt an independent routing test", async () => {
  const config = setup({
    "/api/events?limit=50": { events: [{ name: "mail.failed", data: { alias: privateAlias } }] },
    "/api/state": { ...state, setup: { webhooks: "off", mcpUrl: origin + "/mcp" } },
  })
  const checks = await doctor([], config)
  const output = JSON.stringify(checks)
  assert.match(output, /Mail failures 1/)
  assert.match(output, /events name=mail.failed/)
  assert.match(output, /different mailbox/)
  assert.match(output, /MCP_WEBHOOK_ORIGINS/)
  assert.doesNotMatch(output, /personal|private/)
})

test("a domain alone checks DNS without bypassing optional MCP configuration", async () => {
  const config = setup()
  const checks = await doctor([domain], {
    ...config,
    env: {},
    dnsCheck: async () => ({ routingMx: true, dkimKey: false }),
  })
  assert.equal(config.calls.length, 0)
  assert.doesNotMatch(JSON.stringify(checks), /dkimKey/)
  assert.match(JSON.stringify(checks), /routingSpf/)
  assert.match(JSON.stringify(checks), /Deployment/)
})

test("a selected provider without Worker credentials needs action even if another provider works", async () => {
  const checks = await doctor([], setup())
  assert.match(JSON.stringify(checks), /missing Worker credentials/)
  assert.match(JSON.stringify(checks), /configured Worker provider/)
})

test("doctor skips provider setup for paused and forwarding-only aliases", async () => {
  const aliases = [
    { ...state.aliases[0], enabled: false },
    { ...state.aliases[1], sendApi: false },
  ]
  const checks = await doctor([], setup({ "/api/state": { ...state, aliases } }))
  assert.ok(!checks.some((item) => item.check === "Provider"))
  assert.equal(checks.find((item) => item.check === "Sending").status, "optional")
})

async function smtpReadiness(smtpHost, hasPassword) {
  const aliases = [{ ...state.aliases[0], sendApi: false, sendSmtp: true, hasPassword }]
  const checks = await doctor([], setup({ "/api/state": { ...state, aliases, smtpHost } }))
  assert.match(checks.find((item) => item.check === "Sending").message, /API 0 · SMTP 1/)
  assert.doesNotMatch(JSON.stringify(checks), /personal|private|sensitive/)
  return checks.find((item) => item.check === "Worker SMTP")
}

test("doctor distinguishes SMTP permission, listener setup and issued passwords", async () => {
  assert.match((await smtpReadiness(null, false)).message, /SMTP_TLS_HOST/)
  assert.match((await smtpReadiness("smtp.example.org", false)).message, /needs an SMTP password/)
  assert.match((await smtpReadiness("smtp.example.org", true)).message, /Test the TLS listener/)
})

test("a working or deleted alias cannot establish successful forwarding for another rule", async () => {
  const first = state.aliases[0]
  const second = { ...first, address: "second@" + domain }
  const lastForward = {
    name: "mail.forwarded",
    data: { action: "forward", failed: 0, succeeded: 1, alias: first.address },
  }
  const config = setup({
    "/api/state": { ...state, aliases: [first, second] },
    "/api/events?limit=50": {
      events: [
        lastForward,
        { name: "alias.changed", data: { alias: second.address, action: "updated" } },
        {
          name: "mail.forwarded",
          data: { alias: second.address, action: "forward", succeeded: 1, failed: 0 },
        },
      ],
    },
  })
  const checks = await doctor([], config)
  const receiving = checks.find((item) => item.check === "Receiving")
  assert.equal(receiving.status, "next")
  assert.match(receiving.message, /1 enabled/)
  assert.doesNotMatch(receiving.message, /@/)
})

test("terminal callback failures are actionable without identifying subscribers", async () => {
  const config = setup({
    "/api/mcp/grants": { grants: [{ id: "private-grant", failedCallbacks: 3 }] },
  })
  const checks = JSON.stringify(await doctor([domain], config))
  assert.match(checks, /3 failed notifications/)
  assert.doesNotMatch(checks, /private-grant/)
})

test("doctor selects sending DNS per domain and supports direct SMTP choices", async () => {
  const active = { ...state, mailSetups: [{ domain, status: "active" }] }
  const config = setup({ "/api/state": active })
  const auto = JSON.stringify(await doctor([domain], config))
  assert.match(auto, /Cloudflare sending/)
  assert.match(auto, /SES sending/)
  assert.deepEqual(config.dnsCalls, [[domain]])
  const receiving = JSON.stringify(await doctor([domain, "--sending=none"], config))
  assert.doesNotMatch(receiving, /Cloudflare sending|SES sending|Sending DNS/)
  const direct = JSON.stringify(
    await doctor(["--sending=cloudflare", domain], { ...config, env: {} }),
  )
  assert.match(direct, /Cloudflare sending/)
  assert.doesNotMatch(direct, /SES sending/)
  assert.deepEqual(config.dnsCalls, [[domain], ["--routing-only", domain], [domain]])
})
test("unknown sender flags stop before sending any credentials", async () => {
  const config = setup()
  const results = await Promise.all(
    [
      [domain, "--sending=unknown"],
      ["--sending=ses"],
      [domain, "--sending=ses", "--sending=none"],
    ].map((args) => doctor(args, config)),
  )
  assert.ok(results.every((rows) => rows[0].status === "error"))
  assert.equal(config.calls.length, 0)
  assert.equal(config.dnsCalls.length, 0)
})
test("doctor gives sign-in instructions before a CLI session exists and hides server detail", async () => {
  const config = setup()
  const status = async (step) => {
    const checks = await doctor([], {
      ...config,
      env: { OWNMX_ORIGIN: origin },
      fetcher: async (url, options) => {
        assert.ok(!options.headers.Authorization)
        if (url.endsWith("/api/state"))
          return Response.json({ setup: step, error: privateAlias }, { status: 503 })
        return config.fetcher(url, options)
      },
    })
    assert.doesNotMatch(JSON.stringify(checks), /personal|sensitive/)
    return checks.at(-1).message
  }
  assert.match(await status("owner"), /cloudflare\/identify.*CF_ADMIN_ID/)
  assert.match(await status("client"), /CF_CLIENT_ID/)
})

test("unrelated provider outages do not trigger sign-in reconfiguration", async () => {
  const config = setup({ "/api/state": 503 })
  const result = await doctor([], { ...config, env: { OWNMX_ORIGIN: origin } })
  assert.equal(result.at(-1).status, "error")
  assert.match(result.at(-1).message, /availability/)
  assert.doesNotMatch(JSON.stringify(result), /CF_ADMIN_ID|CF_CLIENT_ID|sensitive/)
})
