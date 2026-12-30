import { validDomain } from "../src/address.ts"
import { expiresSoon, routeCheck } from "../public/flow.js"
import { advertisesReadOnly, cliSession, readWorker, sessionHelp } from "./admin.mjs"
import { checkDns } from "./check-dns.mjs"

const usage = "Usage: node scripts/doctor.mjs [domain] [--sending=none|cloudflare|ses] [--json]"

function ruleTargets(add, aliases) {
  const now = Date.now()
  const targets = aliases.filter(
    ({ ruleUsage }) => Number.isSafeInteger(ruleUsage?.count) && ruleUsage.count > 0,
  )
  function review(rows, risk) {
    if (!rows.length) return
    const count = rows.reduce((total, row) => total + row.ruleUsage.count, 0)
    const fallback = rows.some((row) => row.ruleUsage.catchAll) ? " Includes a catch-all." : ""
    add(
      "next",
      "Rule targets",
      `${count} enabled ${count === 1 ? "rule" : "rules"} ${risk}.${fallback} Run node scripts/admin.mjs rules with the domain to review targets.`,
    )
  }
  review(
    targets.filter((row) => !row.enabled || (row.expiresAt ?? Infinity) * 1000 <= now),
    "would reject matching mail because of a paused or expired target",
  )
  review(
    targets.filter((row) => expiresSoon(row, now)),
    "will stop forwarding within 7 days unless you change the target or extend its deadline",
  )
}

function routing(add, domain, state, history) {
  const selected = (address) =>
    typeof address === "string" && (!domain || address.endsWith("@" + domain))
  const aliases = state.aliases.filter((row) => selected(row?.address))
  const active = aliases.filter((row) => row.enabled)
  add("info", "Aliases", `${active.length} enabled out of ${aliases.length} saved.`)
  ruleTargets(add, aliases)
  if (!active.length) {
    if (aliases.length)
      add("next", "Receiving", "Enable an alias with node scripts/admin.mjs status.")
    else
      add(
        "next",
        "Receiving",
        "Verify your destination in Cloudflare, then run node scripts/admin.mjs create with JSON on stdin.",
      )
  } else if (Array.isArray(history?.events)) {
    const events = history.events.filter((event) => selected(event?.data?.alias))
    const forwarded = events.filter((e) => e.name === "mail.forwarded").length
    const failed = events.filter((e) => e.name === "mail.failed").length
    add(
      "info",
      "Activity",
      `Recent events checked ${events.length} · Successful forwards ${forwarded} · Mail failures ${failed}. Older activity may be missing.`,
    )
    if (failed)
      add("next", "Failures", "Run node scripts/admin.mjs events name=mail.failed before retrying.")
    const unverified = active.filter((row) => routeCheck(row, events).kind !== "observed").length
    if (unverified)
      add(
        "next",
        "Receiving",
        `${unverified} enabled rule(s) need a fresh check. Confirm the exact Cloudflare route to this Worker. Run node scripts/admin.mjs watch-forward with the alias, send from a different mailbox and check every destination.`,
      )
    else add("info", "Receiving", "Forwarding acceptance alone cannot confirm inbox placement.")
  }
  const allowed = active.filter((row) => row.sendApi === true || row.sendSmtp === true)
  const senders = allowed.filter((row) => row.provider && state.providers?.[row.provider] === true)
  const pending = allowed.length > senders.length
  if (pending)
    add(
      "next",
      "Provider",
      "At least one enabled alias uses a provider missing Worker credentials. Check its secrets or disable Worker sending.",
    )
  if (senders.length) {
    const api = senders.filter((row) => row.sendApi === true).length
    const smtp = senders.filter((row) => row.sendSmtp === true)
    add(
      "info",
      "Sending",
      `Permitted aliases with a configured Worker provider · API ${api} · SMTP ${smtp.length}. Test delivery separately.`,
    )
    if (smtp.length && !state.smtpHost)
      add(
        "optional",
        "Worker SMTP",
        "No SMTP host configured. Set up a TLS listener and SMTP_TLS_HOST to use Worker SMTP. Gmail can use provider SMTP independently.",
      )
    else if (smtp.length) {
      const missing = smtp.filter((row) => row.hasPassword !== true).length
      if (missing)
        add(
          "next",
          "Worker SMTP",
          `${missing} permitted ${missing === 1 ? "alias needs" : "aliases need"} an SMTP password. Generate one per alias you plan to use.`,
        )
      else add("info", "Worker SMTP", "Passwords issued. Test the TLS listener from your client.")
    }
  } else if (!pending)
    add(
      "optional",
      "Sending",
      "Enable API or SMTP sending on an alias, or connect Gmail directly to your provider’s SMTP service.",
    )
}

async function discovery(add, origin, fetcher) {
  const [resource, issuer] = await Promise.all([
    readWorker(fetcher, origin + "/.well-known/oauth-protected-resource/mcp"),
    readWorker(fetcher, origin + "/.well-known/oauth-authorization-server"),
  ])
  if (resource.status === 404 && issuer.status === 404)
    add(
      "optional",
      "MCP",
      "Set MCP_ORIGIN to the HTTPS Worker origin and redeploy to enable ChatGPT.",
    )
  else if (
    resource.data?.resource === origin + "/mcp" &&
    resource.data.authorization_servers?.[0] === origin &&
    advertisesReadOnly(resource.data) &&
    advertisesReadOnly(issuer.data) &&
    issuer.data?.issuer === origin &&
    issuer.data.token_endpoint === origin + "/oauth/token"
  )
    add("ok", "MCP", "OAuth discovery matches this deployment. See docs/chatgpt.md.")
  else
    add(
      "error",
      "MCP",
      "Check the Worker origin, OAuth endpoints and read-only scope. Redirects are blocked.",
    )
}

function providers(domain, state, override) {
  if (override) return new Set([override])
  const sending = new Set()
  if (Array.isArray(state?.aliases)) {
    for (const alias of state.aliases) {
      if (
        alias?.enabled &&
        (alias.sendApi || alias.sendSmtp) &&
        typeof alias.address === "string" &&
        alias.address.endsWith("@" + domain)
      )
        sending.add(alias.provider)
    }
  }
  if (
    Array.isArray(state?.mailSetups) &&
    state.mailSetups.some((row) => row?.domain === domain && row.status === "active")
  )
    sending.add("cloudflare")
  return sending
}

async function records(add, domain, dnsCheck, sending) {
  try {
    const cloudflare = sending.has("cloudflare")
    const dns = await dnsCheck(cloudflare ? [domain] : ["--routing-only", domain])
    const missing = ["routingMx", "routingSpf"].filter((key) => !dns[key])
    if (missing.length)
      add(
        "next",
        "Receiving DNS",
        "Review " +
          missing.join(", ") +
          ". Confirm Cloudflare Email Routing is intended before changing existing records.",
      )
    else add("ok", "Receiving DNS", "Cloudflare routing MX and SPF records found.")
    if (!dns.dmarc)
      add(
        "next",
        "DMARC",
        "Check the policy on this domain or its organizational domain. Use scripts/check-dns.mjs --routing-only with both names to check inheritance.",
      )
    else add("ok", "DMARC", "Policy found. Check received headers for alignment.")
    if (cloudflare) {
      const absent = ["bounceMx", "bounceSpf", "dkimKey"].filter((key) => !dns[key])
      if (absent.length)
        add(
          "next",
          "Cloudflare sending",
          "Review " + absent.join(", ") + " in Email Sending for this domain.",
        )
      else add("ok", "Cloudflare sending", "Cloudflare bounce MX, SPF and DKIM records found.")
    }
    if (sending.has("ses"))
      add(
        "info",
        "SES sending",
        "Check the verified identity, DKIM and any custom MAIL FROM in the SES region you use. This probe cannot verify SES records.",
      )
    if (!sending.size)
      add(
        "optional",
        "Sending DNS",
        "Direct SMTP settings are private to your mail app. Use --sending=cloudflare or --sending=ses for provider guidance.",
      )
  } catch {
    add("error", "DNS", "Lookup failed. Check the resolver and retry.")
  }
}

export async function doctor(
  args,
  { env = process.env, fetcher = fetch, dnsCheck = checkDns } = {},
) {
  const checks = []
  const add = (status, check, message) => checks.push({ status, check, message })
  const modes = args.filter((arg) => arg.startsWith("--sending="))
  const override = modes[0]?.slice("--sending=".length)
  const [input, ...extra] = args.filter((arg) => arg !== "--json" && !arg.startsWith("--sending="))
  const domain = input?.toLowerCase()
  const origin = env.OWNMX_ORIGIN
  const token = cliSession(env)
  if (
    extra.length ||
    (domain !== undefined && !validDomain(domain)) ||
    modes.length > 1 ||
    (override !== undefined && (!domain || !["none", "ses", "cloudflare"].includes(override)))
  ) {
    add("error", "Arguments", usage)
    return checks
  }
  if (
    origin !== undefined &&
    (!URL.canParse(origin) ||
      new URL(origin).protocol !== "https:" ||
      new URL(origin).origin !== origin)
  ) {
    add("error", "Origin", "Use an HTTPS origin with no path or trailing slash for OWNMX_ORIGIN.")
    return checks
  }
  if (!origin)
    add(
      "next",
      "Setup",
      "For a new installation run node scripts/init.mjs --help. For manual setup use wrangler.example.jsonc to configure the D1 binding and Cloudflare sign-in.",
    )
  const state = origin ? await readWorker(fetcher, origin + "/api/state", token) : {}
  if (domain)
    await records(add, domain, dnsCheck, providers(domain, token ? state.data : null, override))
  else add("next", "DNS", "Pass a domain to check DNS and filter routing results.")
  if (!origin) {
    add(
      "next",
      "Deployment",
      "Follow docs/manual.md to configure Cloudflare OAuth, apply migrations, deploy and set SESSION_SECRET.",
    )
    add(
      "next",
      "Connection",
      "Set OWNMX_ORIGIN to your HTTPS Worker origin. Open /api/cli there to obtain OWNMX_SESSION.",
    )
    return checks
  }
  await discovery(add, origin, fetcher)
  if ([0, 404, 503].includes(state.status) && !state.setup) {
    add(
      "error",
      "Admin",
      "Could not confirm sign-in status. Check the Worker URL and availability before changing credentials.",
    )
    return checks
  }
  if (state.status === 503) {
    add(
      "error",
      "Admin",
      state.setup === "owner"
        ? "Find your Cloudflare user ID at " +
            origin +
            "/api/cloudflare/identify and set CF_ADMIN_ID before signing in."
        : "Finish owner sign-in setup. Check CF_ACCOUNT_ID, CF_CLIENT_ID, CF_ADMIN_ORIGIN and SESSION_SECRET. See docs/deploy.md.",
    )
    return checks
  }
  if (!token) {
    add(env.OWNMX_SESSION ? "error" : "next", "Admin", sessionHelp(origin))
    return checks
  }
  if (!Array.isArray(state.data?.domains) || !Array.isArray(state.data.aliases)) {
    add(
      "error",
      "Admin",
      [401, 403].includes(state.status)
        ? sessionHelp(origin)
        : "Check the Worker URL, D1 binding and migrations.",
    )
    return checks
  }
  const managed = state.data.domains.length && (!domain || state.data.domains.includes(domain))
  const filter = domain && managed ? "&domain=" + encodeURIComponent(domain) : ""
  const [history, connections] = await Promise.all([
    readWorker(fetcher, origin + "/api/events?limit=50" + filter, token),
    readWorker(fetcher, origin + "/api/mcp/grants", token),
  ])
  if (!managed)
    add(
      "next",
      "Domains",
      "Sign in with Cloudflare and select a domain, or add the exact domain to DOMAINS and redeploy.",
    )
  else routing(add, domain, state.data, history.data)
  const mode = state.data.setup?.webhooks
  if (mode === "discover")
    add("next", "Webhooks", "Allow the verified ChatGPT callback origin. See docs/chatgpt.md.")
  if (mode === "off" && state.data.setup?.mcpUrl)
    add("optional", "Webhooks", "Set MCP_WEBHOOK_ORIGINS to discover and redeploy for events.")
  const grants = connections.data?.grants
  if (!Array.isArray(history.data?.events) || !Array.isArray(grants))
    add("error", "Storage", "Check the events and grants endpoints and apply all D1 migrations.")
  if (Array.isArray(grants)) {
    const count = (key) =>
      grants.reduce((sum, row) => sum + (Number.isSafeInteger(row?.[key]) ? row[key] : 0), 0)
    const failed = count("failedCallbacks")
    if (failed)
      add(
        "next",
        "Webhooks",
        failed +
          " failed notifications on active grants. Check callback availability and reconcile retained events.",
      )
    add(
      "info",
      "Connections",
      `Installation totals · Active grants ${grants.length} · Event subscriptions ${count("subscriptions")} · Queued callbacks ${count("queued")}.`,
    )
  }
  return checks
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.includes("--help")) console.log(usage)
  else {
    const checks = await doctor(args)
    if (args.includes("--json")) console.log(JSON.stringify({ checks }))
    else
      for (const row of checks)
        console.log("[" + row.status + "] " + row.check + " — " + row.message)
    if (checks.some((row) => row.status === "error")) process.exitCode = 1
  }
}
