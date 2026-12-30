const changes = {
  created: "Alias created",
  updated: "Alias updated",
  deleted: "Alias deleted",
  password_rotated: "SMTP password issued",
  password_revoked: "SMTP password revoked",
}

// A single aggregate row can represent many messages. Either aligned
// mechanism passes DMARC, even when the receiver applies a different action.
export function alignmentTotals(rows) {
  let total = 0
  let passed = 0
  for (const row of rows) {
    if (!Number.isSafeInteger(row.count) || row.count < 1)
      throw new Error("Invalid DMARC message count.")
    total += row.count
    if (row.dkim || row.spf) passed += row.count
  }
  return { total, passed, failed: total - passed }
}

// The receiver's reporting window can overlap another receiver's. Bucket by
// UTC receipt date, never infer the day an individual message was sent.
export function dailyAlignment(reports) {
  const groups = new Map()
  for (const report of reports) {
    const date = new Date(report.received * 1000).toISOString().slice(0, 10)
    if (!groups.has(date)) groups.set(date, [])
    groups.get(date).push(...report.rows)
  }
  return [...groups.keys()]
    .toSorted((a, b) => a.localeCompare(b))
    .map((date) => {
      const { total, passed, failed } = alignmentTotals(groups.get(date))
      return { date, total, passed, failed }
    })
}

// One report may have several rows for the same IP and mixed alignment.
export function failedSources(reports) {
  const sources = new Map()
  for (const report of reports) {
    const seen = new Set()
    for (const { ip, spf, dkim, count } of report.rows) {
      if (spf || dkim) continue
      if (!sources.has(ip)) sources.set(ip, { ip, failed: 0, reports: 0 })
      const source = sources.get(ip)
      source.failed += count
      if (!seen.has(ip)) source.reports++
      seen.add(ip)
    }
  }
  return [...sources.values()].toSorted((a, b) => b.failed - a.failed || a.ip.localeCompare(b.ip))
}

// Count each visible event once, including partial failures. One event may
// represent more than one destination.
export function eventCounts(events) {
  const counts = new Map()
  for (const { name } of events) counts.set(name, (counts.get(name) ?? 0) + 1)
  return counts
}

// Direct SMTP and Worker SMTP permissions never imply access to the send API.
export function canTestSending(alias, providers) {
  return Boolean(alias.enabled && alias.sendApi && alias.provider && providers[alias.provider])
}

export function describe(event) {
  const { action, succeeded, failed } = event.data
  if (event.name === "alias.changed") return changes[action] || "Alias changed"
  const total = succeeded + failed
  if (action === "submit") return `Provider accepted ${succeeded} of ${total}`
  const prefix = action.endsWith("_wildcard")
    ? "Wildcard · "
    : action.endsWith("_regex")
      ? "Regular expression · "
      : action.endsWith("_catchall")
        ? "Catch-all · "
        : ""
  if (action.startsWith("blocked_loop")) return prefix + "Forwarding loop blocked"
  return prefix + `Forwarded to ${succeeded} of ${total}`
}

// A successful submission or forward is a handoff, never an inbox receipt.
export function eventAdvice({ data }) {
  const { action, failed, succeeded } = data ?? {}
  if (action?.startsWith("blocked_loop"))
    return "Remove destinations on a managed domain to prevent a forwarding loop."
  if (action === "submit") {
    if (!failed)
      return "The provider accepted the submission. Check its delivery log and confirm receipt with the recipient."
    if (succeeded)
      return "Some recipients were accepted. Check the provider log before sending again to avoid duplicates."
    return "No acceptance was confirmed. Check the provider’s delivery log, sender permissions and suppression list before retrying."
  }
  if (failed && succeeded)
    return "Some forwards succeeded. Check each inbox and Cloudflare’s activity log before retrying. Resending to the alias can create duplicates."
  if (failed)
    return "No forward was accepted. Check destination verification and Cloudflare’s activity log before retrying."
  return "Compare the timestamp with your test, then confirm receipt in each inbox or spam folder."
}

const changesRouting = (action) => ["created", "updated", "deleted"].includes(action)
const hold = (help) => ({ kind: "blocked", title: "Wait before testing", help })

// Events arrive newest first. Old evidence is not proof of a changed route.
export function routeCheck(alias, events, checks) {
  if (!alias.enabled)
    return {
      kind: "paused",
      title: "Forwarding paused",
      help: "Activate this alias before testing the route.",
    }
  // Previous forwards can predate a disconnected rule. Only the dashboard
  // has a delegated route check. The CLI reports event history alone.
  if (checks) {
    const { status, setup } = checks
    if (setup?.address === alias.address && setup.status !== "active")
      return hold("Finish the domain setup above before sending a test.")
    if (!status) return hold("Recheck Cloudflare to confirm the route and inboxes.")
    if (!status.verified) return hold("Verify every destination, then choose Recheck Cloudflare.")
    if (!status.routing)
      return hold(
        "Email Routing isn’t ready. Mail can bounce while Syncing. Wait for Enabled in Cloudflare, then choose Recheck Cloudflare.",
      )
    if (!routePresentation(status, alias.enabled).connected)
      return hold(
        "Review the exact route above. A catch-all may handle mail until this address is connected.",
      )
  }
  for (const event of events) {
    if (event.data.alias !== alias.address) continue
    const { action, failed } = event.data
    if (changesRouting(action)) break
    // Receiving mail through a pattern says nothing about the exact address.
    if (action !== "forward" && action !== "blocked_loop") continue
    return {
      kind: failed ? "failed" : "observed",
      title: describe(event),
      help: eventAdvice(event),
      timestamp: event.timestamp,
    }
  }
  return {
    kind: "waiting",
    title: "Test forwarding",
    help: "Start a fresh check after Email Routing is enabled. Earlier forwards stay in Activity.",
  }
}

// Start at the current checkpoint, even when this alias has no history.
// Subjects stay on the client and never enter the journal.
export async function forwardingTest(api, alias, run) {
  const params = new URLSearchParams({ alias: alias.address, limit: run ? 50 : 1 })
  if (run) params.set("after", run.after)
  const { checkpoint, events, nextCursor, possibleGap } = await api("events?" + params)
  if (!run) {
    if (
      typeof checkpoint !== "string" ||
      !/^(0|[1-9]\d{0,15})$/.test(checkpoint) ||
      !Number.isSafeInteger(Number(checkpoint))
    )
      throw new Error("Missing activity checkpoint")
    return {
      after: checkpoint,
      subject: "OwnMX receive " + crypto.randomUUID().slice(0, 8),
      result: routeCheck(alias, []),
    }
  }
  if (possibleGap)
    return {
      result: hold("Some activity may be missing. Review activity before starting a new test."),
    }
  if (nextCursor)
    return {
      result: hold("Over 50 events arrived. Review activity before starting a new test."),
    }
  if (events.some(({ data }) => changesRouting(data.action)))
    return {
      result: hold(
        "The alias changed during this test. Check its new settings before starting again.",
      ),
    }
  for (const { data, timestamp } of events) {
    if (data.action !== "forward" && data.action !== "blocked_loop") continue
    const { failed, succeeded } = data
    if (
      data.alias !== alias.address ||
      !Number.isSafeInteger(failed) ||
      failed < 0 ||
      !Number.isSafeInteger(succeeded) ||
      succeeded < 0 ||
      failed + succeeded < 1 ||
      failed + succeeded > 10 ||
      (data.action === "blocked_loop" && !failed) ||
      typeof timestamp !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(timestamp)
    )
      throw new Error("Invalid forwarding activity.")
  }
  // "after" pages run oldest first. Keep the original checkpoint on refresh.
  return { ...run, result: routeCheck(alias, events.toReversed()) }
}

export function parseTargets(input, domains) {
  const targets = input
    .split(/[,\n;]/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (!targets.length || targets.length > 10) return { error: "Enter between 1 and 10 inboxes." }
  const seen = new Set()
  for (const value of targets) {
    const address = value.toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))
      return { error: "Check the destination address " + value + "." }
    if (domains.includes(address.split("@")[1]))
      return {
        error: "Use an inbox outside the domains managed here to prevent a forwarding loop.",
      }
    if (seen.has(address)) return { error: "Remove the duplicate destination " + value + "." }
    seen.add(address)
  }
  return { targets }
}

// A routing subdomain can be configured without a Cloudflare zone of its own.
// Only a completed discovery response can tell us that a zone isn't visible.
export function domainCatalog(managed, visible) {
  const known = new Set(managed)
  const byName = new Map(visible?.map((zone) => [zone.domain, zone.status]))
  const selected = managed.map((domain) => {
    let status = byName.get(domain)
    if (!status && visible) {
      const parts = domain.split(".")
      while (parts.length > 2) {
        parts.shift()
        const parent = byName.get(parts.join("."))
        if (parent) {
          status = parent === "active" ? "subdomain" : "parent " + parent
          break
        }
      }
      status ??= "no visible zone"
    }
    return { domain, managed: true, status }
  })
  return [...selected, ...(visible ?? []).filter((zone) => !known.has(zone.domain))]
}

// Never infer ownership from the destination Worker or from previous delivery.
export function routePresentation(status, enabled) {
  const { ownership, route, routing, verified, parentZone } = status
  const ready = enabled && routing && verified
  if (ownership === "changed")
    return {
      label: "Changed",
      detail:
        "The saved rule no longer matches Cloudflare or its creation is unconfirmed. Check Cloudflare before clearing the local link.",
      action: status.canForget ? "forget" : null,
    }
  if (ownership === "conflict" || route === "conflict")
    return {
      label: "Conflict",
      detail: "Another rule uses this address. Keep it and choose a different alias.",
    }
  if (route === "connected" && (ownership === "managed" || ownership === "external")) {
    const managed = ownership === "managed"
    return {
      label: managed ? "Managed by OwnMX" : "External · read-only",
      detail:
        (managed
          ? "OwnMX created this exact rule."
          : "An existing rule points here. OwnMX will leave it unchanged.") +
        (parentZone ? " Check subdomain MX separately." : "") +
        (!routing ? " Email Routing is not ready." : ""),
      connected: ready,
      action: managed && !parentZone ? (status.canDisconnect ? "disconnect" : "authorize") : null,
    }
  }
  if (ownership !== "empty" || route !== "missing")
    return { label: "Unknown", detail: "Recheck Cloudflare before changing anything." }
  if (!enabled) return { label: "Empty", detail: "Activate this alias to connect a route." }
  if (!routing)
    return {
      label: "Empty",
      detail:
        "Review MX records below. If you already receive mail elsewhere, keep those records. Cloudflare Email Routing must be active to connect here.",
    }
  if (!verified) return { label: "Empty", detail: "Verify each inbox first, then recheck." }
  if (parentZone)
    return {
      label: "Empty",
      detail: "Add this exact address manually on " + parentZone + " and verify subdomain MX.",
    }
  return {
    label: "Empty",
    detail: "Connect only this address to the Worker. DNS and other rules stay unchanged.",
    action: status.canCreate ? "connect" : "authorize",
  }
}

export function randomAliasName() {
  const suffix = crypto.getRandomValues(new Uint8Array(8))
  return "mx-" + Array.from(suffix, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

// An omitted field keeps a deadline on edits. Only an explicit "Never" clears it.
export function expiryChange(lifetime, now = Date.now()) {
  if (!lifetime) return {}
  if (lifetime === "never") return { expiresAt: null }
  return { expiresAt: Math.floor(now / 1000) + Number(lifetime) * 86400 }
}

export function expiryLabel(alias, now = Date.now()) {
  if (!alias?.expiresAt) return ""
  const date = new Date(alias.expiresAt * 1000)
  return (date.getTime() <= now ? "Expired " : "Expires ") + date.toLocaleString()
}

export function expiresSoon(alias, now = Date.now()) {
  const remaining = alias.expiresAt * 1000 - now
  return alias.enabled && remaining > 0 && remaining <= 7 * 86400000
}

export const ruleKinds = {
  wildcard: "Wildcard",
  regex: "Regular expression",
  catchall: "Catch-all",
}

export function ruleOutcome({ match, pattern, target, enabled, blocked }) {
  if (match === "dmarc") return "Reserved for DMARC reports. No forwarding."
  if (match === "none") return "No match. Would reject."
  const label = match === "exact" ? "Exact alias" : ruleKinds[match] + " " + pattern
  const result = blocked
    ? "Forwarding loop, would reject"
    : enabled
      ? "Would forward"
      : "Paused or expired, would reject"
  return label + " · " + target + " · " + result
}

export function processorReview(data, preview) {
  if (data.address !== preview.address || data.enabled !== preview.enabled)
    return { stop: "Report collection changed. Refresh before continuing." }
  if (preview.automatic)
    return { stop: "Automatic email setup manages this processor. Review the domain in Setup." }
  const route = preview.withoutProcessor
  if (route.match === "exact")
    return { stop: "An alias already uses this address. Keep the existing route in place." }
  const forwards = route.enabled && !route.blocked
  const warning = data.enabled
    ? "Late reports reaching OwnMX could be forwarded to this alias’s inboxes."
    : "Enabling the processor stops ordinary mail to this address from reaching the alias’s inboxes."
  return { outcome: ruleOutcome(route), warning: forwards ? warning : "" }
}

export function ruleUsageLabel(alias) {
  const usage = alias?.ruleUsage
  if (!usage?.count) return ""
  if (usage.count === 1) return usage.catchAll ? "Used by the catch-all" : "Used by 1 enabled rule"
  return (
    "Used by " +
    usage.count +
    " enabled rules" +
    (usage.catchAll ? ", including the catch-all" : "")
  )
}

// A pasted address can only use the domain the owner selected.
export function aliasName(input, domain) {
  const value = input.trim()
  const suffix = "@" + domain.toLowerCase()
  return value.toLowerCase().endsWith(suffix) ? value.slice(0, -suffix.length) : value
}

export function aliasAddress(input, domain) {
  const local = aliasName(input, domain)
  if (local.includes("@")) throw new Error("Enter a name or an address on " + domain + ".")
  if (local.length > 64 || local.length + 1 + domain.length > 254)
    throw new Error("Shorten the alias to fit this domain. The name can be up to 64 characters.")
  if (!/^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*$/i.test(local))
    throw new Error(
      "Use letters, numbers, dots, underscores, plus, percent or hyphen. Avoid empty parts.",
    )
  return local.toLowerCase() + "@" + domain
}

// A tab can remember a previous selection, but only server-managed domains are eligible.
export function selectedDomain(domains, remembered) {
  return domains.includes(remembered) ? remembered : domains[0]
}

// A continuation is tied to the activation request, never to a different domain
// picked while Cloudflare was responding.
export function pendingSetup(requested, page, setup) {
  return page === "setup" && setup?.status === "pending" && setup.domain === requested
}

const issue = (label) => ({ issue: true, label })

// Check the exact Cloudflare rules only. A missing rule may still be covered
// by a catch-all. A verified configuration alone cannot prove delivery.
export function routeSummary(alias, check, report, setup) {
  if (!check || check.enabled !== alias.enabled) return issue("Alias changed · Refresh")
  if (check.loop) return issue("Forwarding loop")
  if (check.ownership === "changed") return issue("Route changed · Review ownership")
  if (check.route === "conflict") return issue("Conflicting route")
  if (!alias.enabled) return { issue: false, label: "Paused · Rejects mail at this Worker" }
  if (setup?.address === alias.address && setup.status !== "active")
    return issue("Finish domain setup")
  if (!report.routing) return issue("Routing unavailable")
  if (check.route === "missing") return issue("No exact route · Check catch-all")
  if (!check.verified) return issue("Verify inboxes")
  if (!routePresentation({ ...check, routing: report.routing }, alias.enabled).connected)
    return issue("Check route")
  if (report.parentZone) return issue("Check subdomain MX")
  return {
    issue: false,
    label: check.ownership === "external" ? "Connected · External" : "Connected · Managed by OwnMX",
  }
}

export function aliasDraft(fragment, domains) {
  const match = /^#new=(mx-[a-f0-9]{16})@([a-z0-9.-]{3,253})$/.exec(fragment)
  if (!match || !domains.includes(match[2])) return null
  return { name: match[1], domain: match[2], address: match[1] + "@" + match[2] }
}
