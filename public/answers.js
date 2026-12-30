import { alignmentTotals, eventAdvice, eventCounts, expiresSoon } from "./flow.js"

const reply = (page, text) => ({ text, page })

function names(aliases) {
  const list = aliases.slice(0, 3).map((alias) => alias.address)
  const more =
    aliases.length > list.length ? " and " + (aliases.length - list.length) + " more" : ""
  return list.join(", ") + more
}

function deadlines(domain, aliases) {
  const now = Date.now()
  const due = aliases
    .filter((alias) => alias.address.endsWith("@" + domain) && expiresSoon(alias, now))
    .toSorted((a, b) => a.expiresAt - b.expiresAt)
  if (!due.length)
    return reply("aliases", `No active aliases on ${domain} expire in the next 7 days.`)
  const warning = due.some((alias) => alias.ruleUsage?.catchAll)
    ? " A catch-all target expires in this window."
    : due.some((alias) => alias.ruleUsage?.count)
      ? " Check the rules that use these aliases."
      : ""
  return reply(
    "aliases",
    `Auto-pause is due within 7 days for ${names(due)}.${warning} Choose Expires soon in Aliases to review the dates.`,
  )
}

function activity(domain, events, aliases) {
  if (!events)
    return reply("activity", `Couldn’t load activity for ${domain}. Try Refresh in Activity.`)
  if (!events.length) return reply("activity", `No recent Worker events for ${domain}.`)
  const counts = eventCounts(events)
  const failures = counts.get("mail.failed") ?? 0
  const latest = events.find((event) => event.name === "mail.failed")
  const alias = aliases.find((item) => item.address === latest?.data?.alias)
  const scope = `latest ${events.length} Worker ${events.length === 1 ? "event" : "events"} for ${domain}`
  if (!latest)
    return reply(
      "activity",
      `No mail failures in the ${scope}. Direct provider SMTP isn’t tracked here.`,
    )
  const action = latest.data?.action
  const reason =
    action === "submit"
      ? "sending"
      : action?.startsWith("blocked_loop")
        ? "a blocked forwarding loop"
        : "forwarding"
  const detail = `The most recent failure${alias ? " for " + alias.address : ""} involved ${reason}. ${eventAdvice(latest)}`
  return reply(
    "activity",
    `The ${scope} show${events.length === 1 ? "s" : ""} ${failures} mail ${failures === 1 ? "failure" : "failures"}. ${detail}`,
  )
}

function authentication(domain, reports) {
  if (!reports)
    return reply("dmarc", `Couldn’t load DMARC reports for ${domain}. Try Refresh in DMARC.`)
  if (!reports.length)
    return reply("dmarc", `No DMARC reports for ${domain} yet. Check report collection in DMARC.`)
  const { passed, total, failed } = alignmentTotals(reports.flatMap((report) => report.rows))
  return reply(
    "dmarc",
    `For ${domain}, ${passed} of ${total} reported messages passed DMARC and ${failed} failed. Verify unfamiliar sources before changing policy.`,
  )
}

// Only summarize the selected domain’s dashboard data. Never echo free-form
// input, provider details, reporter names or forwarding destinations.
export function answer(question, { domain, aliases = [], reports, events }) {
  if (!domain) return reply("domains", "Choose a domain to review its mail settings.")
  const query = question.toLowerCase()
  if (
    /\b(delete|remove|pause|resume|enable|disable|change|update|revoke|create|disconnect)\b/.test(
      query,
    )
  )
    return reply(
      "setup",
      "I can explain your settings, but I can’t change them. Review the domain in Setup.",
    )
  if (/\b(dmarc|dkim|spf|authentication)\b/.test(query)) return authentication(domain, reports)
  if (/\bexpir(e|es|ing|y|ation)\b/.test(query)) return deadlines(domain, aliases)
  if (/\b(fail(?:ed|ing|ures?)?|errors?|bounces?|activity|events?|recently)\b/.test(query))
    return activity(domain, events, aliases)
  if (/\b(rules?|wildcards?|regex|catch[ -]?all|patterns?)\b/.test(query))
    return reply(
      "rules",
      "Exact aliases take priority. Use Preview routing in Rules to check which address matches. A paused match rejects mail.",
    )
  if (/\b(gmail|sending|send|smtp|reply|ses)\b/.test(query))
    return reply(
      "sending",
      "I can’t send mail. Open Sending → Client settings for your alias. Use a suitable SMTP provider for personal replies. Cloudflare supports transactional mail only.",
    )
  if (/\b(setup|set up|forwarding|dns|route|connect|verify|receive)\b/.test(query))
    return reply(
      "setup",
      `In Setup for ${domain}, check the inbox and route. Once Email Routing is enabled, send a test from another mailbox and confirm it arrives.`,
    )
  if (/\b(aliases|alias|paused|enabled|active)\b/.test(query)) {
    if (!aliases.length)
      return reply("aliases", `There are no aliases on ${domain} yet. Choose New alias to add one.`)
    const paused = aliases.filter((alias) => !alias.enabled)
    const list = paused.length ? ` Forwarding is paused for ${names(paused)}.` : ""
    return reply(
      "aliases",
      `${domain} has ${aliases.length - paused.length} enabled and ${paused.length} paused.${list}`,
    )
  }
  return reply(
    "aliases",
    "I can summarize aliases, recent failures and DMARC, or explain setup, rules and sending. Try “Which aliases are paused?”",
  )
}

// SDK parts stay in this browser. Only the selected read endpoint and domain
// go to the Worker. Questions are never sent as query parameters.
export async function* streamAnswer(question, { domain, aliases, api }) {
  const { createUIMessageStream, readUIMessageStream } = await import("./vendor/ai-ui.js")
  const stream = createUIMessageStream({
    async execute({ writer }) {
      const context = { domain, aliases }
      let response = answer(question, context)
      const activityPage = response.page === "activity"
      if (activityPage || response.page === "dmarc") {
        const name = activityPage ? "activity" : "DMARC reports"
        writer.write({ type: "data-status", data: "Checking " + name + "…" })
        const params = new URLSearchParams({ domain })
        if (activityPage) params.set("limit", "15")
        const data = await api((activityPage ? "events?" : "dmarc?") + params).catch(() => null)
        if (activityPage) context.events = data?.events
        else if (data?.domain === domain) context.reports = data.reports
        response = answer(question, context)
      }
      writer.write({ type: "data-answer", data: response })
    },
  })
  for await (const message of readUIMessageStream({ stream, terminateOnError: true })) {
    yield message.parts.at(-1)
  }
}
