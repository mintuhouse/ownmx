import { dnsHosts } from "./setup.js"

const mx = {
  null_mx: "explicitly declines mail",
  cloudflare: "Cloudflare",
  mixed: "mixed hosts",
  other: "external hosts",
}
const spf = {
  cloudflare: "Cloudflare included",
  duplicate: "multiple policies",
  other: "other policy",
}
/** @type {Record<string, [string, Record<string,string>]>} */
const fields = {
  mx: ["Incoming MX", mx],
  spf: ["Domain SPF", spf],
  dmarc: [
    "DMARC",
    { none: "monitoring", quarantine: "quarantine", reject: "reject", invalid: "invalid" },
  ],
  bounceMx: ["Bounce MX", mx],
  bounceSpf: ["Bounce SPF", spf],
  dkim: ["Cloudflare DKIM", { published: "key found", invalid: "invalid key" }],
}

function status(field, value) {
  if (value === "missing") return "missing"
  const labels = fields[field][1]
  return typeof value === "string" && Object.hasOwn(labels, value) ? labels[value] : "unknown"
}

// A snapshot contains classifications only. Never present it as a zone backup.
export function compareDns(before, after) {
  if (!before?.domain || before.domain !== after?.domain) return []
  const changes = []
  for (const [field, [name]] of Object.entries(fields)) {
    const from = status(field, before[field])
    const to = status(field, after[field])
    if (from !== to) changes.push(name + " · " + from + " → " + to)
  }
  return changes
}

function senderStep(report, service) {
  switch (service) {
    case "cloudflare":
      if (
        report.bounceMx === "cloudflare" &&
        report.bounceSpf === "cloudflare" &&
        report.dkim === "published"
      )
        return "Confirm Email Sending is active for this exact domain. Keep the existing bounce and DKIM records."
      return "For transactional sending, review Cloudflare’s proposed cf-bounce MX, SPF and DKIM records. Keep inbox MX separate."
    case "ses":
      return "Verify the domain and Easy DKIM in your SES region. Use a dedicated subdomain for custom MAIL FROM MX and SPF."
    case "postmark":
      return "Verify the Postmark DKIM and custom Return-Path records. Use direct SMTP in your mail client."
    default:
      return "Verify DKIM and the return path with your SMTP provider. Keep the provider’s bounce records separate from inbox MX."
  }
}

export function migrationPlan(report, dnsId = "cloudflare", senderId = "cloudflare") {
  const steps = []
  const warnings = []
  const step = (title, detail) => steps.push({ title, detail })
  const sending = senderId === "cloudflare"
  const external = report.mx === "other"
  const routed = report.mx === "cloudflare"
  const checks = sending ? Object.keys(fields) : ["mx", "spf", "dmarc"]
  const unknown = checks.some((key) => status(key, report[key]) === "unknown")
  if (unknown)
    warnings.push(
      "Retry unavailable checks before editing DNS. A failed lookup cannot confirm a missing record.",
    )
  if (report.mx === "null_mx")
    warnings.push(
      "This domain explicitly declines incoming mail with a null MX record. Confirm the policy should change before enabling forwarding.",
    )
  if (report.mx === "mixed")
    warnings.push(
      "Cloudflare and another mail host share the incoming MX records. Check which service should receive mail before changing them.",
    )
  if (report.spf === "duplicate" || (sending && report.bounceSpf === "duplicate"))
    warnings.push(
      "Merge duplicate SPF records at each affected name into one policy that covers all active senders.",
    )
  if (report.dmarc === "invalid")
    warnings.push("Resolve conflicting or invalid DMARC records before switching senders.")
  if (
    sending &&
    (["mixed", "other", "null_mx"].includes(report.bounceMx) ||
      report.bounceSpf === "other" ||
      report.dkim === "invalid")
  )
    warnings.push(
      "Review the existing cf-bounce records and DKIM key with Cloudflare before replacing anything.",
    )

  if (warnings.length) {
    step(
      "Save the current setup",
      "Export DNS records and list active inboxes, aliases and senders. Keep all services running.",
    )
    step(
      "Recheck DNS",
      "Resolve any conflicts with your current provider. Run the check again for an updated plan.",
    )
    return {
      title: "Review DNS first",
      summary: "Pause the migration until you confirm the current configuration.",
      steps,
      warnings,
      rollback: "Keep the current configuration in place. This check makes no DNS changes.",
    }
  }

  if (report.dmarc === "missing")
    warnings.push(
      "Check for inherited DMARC first." +
        (sending
          ? " Cloudflare Email Sending adds p=reject when absent. Verify all senders before activation."
          : " Review alignment before publishing a policy."),
    )
  if (report.dmarc === "reject" || report.dmarc === "quarantine")
    warnings.push(
      "DMARC uses p=" + report.dmarc + ". Test alignment for every sender before switching.",
    )
  if (!routed || dnsId !== "cloudflare") {
    step(
      "Prepare the switch",
      "Export the zone with priorities and TTLs. List every address and sender. Verify destination inboxes in Cloudflare and prepare the aliases.",
    )
    if (dnsId !== "cloudflare") {
      const host =
        dnsHosts.find((item) => item.id === dnsId && item.id !== "other")?.label || "your DNS host"
      step(
        "Move DNS separately",
        "Copy and check all records from " +
          host +
          ", including existing MX. Follow Cloudflare’s DNSSEC migration steps before changing nameservers. Keep your registrar. Wait for an active zone.",
      )
    }
  }
  if (external) {
    step(
      "Schedule a mail switch",
      "If MTA-STS is enforced, authorize both providers’ hosts, update the policy ID and wait for cached policies to expire. Keep the old service active for at least its MX TTL after switching.",
    )
    step(
      "Switch only when ready",
      "Remove the old MX for this name in Cloudflare and immediately enable Email Routing. Create all named routes at once. Missing routes can reject mail permanently.",
    )
  } else if (routed) {
    step(
      "Check existing routes",
      "Keep the current MX. Confirm Email Routing is enabled and each verified inbox has the intended alias and Worker route.",
    )
  } else {
    step(
      "Enable Email Routing",
      "Confirm this name is available for mail. Select the domain or add the routing subdomain in Cloudflare, then point each named address at the Worker.",
    )
  }
  if (report.spf !== "cloudflare")
    warnings.push(
      report.spf === "missing"
        ? "Check the SPF record Cloudflare creates when routing starts."
        : "Check Cloudflare’s routing include in the existing SPF policy. Keep one policy per name.",
    )
  step(
    "If you also send mail",
    senderStep(report, senderId) + " Keep old senders’ SPF and DKIM until retired.",
  )
  step(
    "Verify delivery",
    "Recheck DNS and wait for Enabled. Send from another mailbox and check every inbox. Test outbound SPF, DKIM and DMARC in the recipient’s original message.",
  )
  return {
    title: routed
      ? "Keep existing mail routing"
      : external
        ? "Plan a mail migration"
        : "Set up incoming mail",
    summary: routed
      ? "MX points to Cloudflare. Check delivery before changing anything."
      : external
        ? "Keep existing MX for sending-only setup. For forwarding, confirm any no-mail policy first or test on a separate subdomain."
        : "No MX found for this name. Check existing use before enabling mail.",
    steps,
    warnings,
    rollback: routed
      ? "If a test fails, restore the previous route and sender settings. Keep inbox MX intact."
      : "If delivery fails, unlock routing records and restore the exported MX, SPF and route settings. Keep both services active while DNS caches refresh.",
  }
}
