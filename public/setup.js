const disconnectNotes = new Map([
  [
    "missing_alias",
    "The original alias is missing. Compare your backup with the current installation before continuing.",
  ],
  ["paused", "The original alias must be enabled. Re-enabling it can resume forwarding."],
  [
    "destination",
    "Restore the original alias’s single forwarding inbox, including its exact spelling.",
  ],
  ["provider", "Set the original alias’s Worker sending provider back to Cloudflare."],
  [
    "sending",
    "Turn off API and SMTP sending on the original alias and revoke any remaining OwnMX SMTP password.",
  ],
  [
    "expiry",
    "Check the original alias’s expiry against your backup. Automatic setup requires no expiry.",
  ],
  [
    "extra_aliases",
    "Other aliases still use this domain. Plan where their mail will go before removing them.",
  ],
  ["rules", "Review and remove any pattern or catch-all rules, including disabled ones."],
  [
    "manual_reports",
    "Review the separately configured DMARC collector before disabling it. Disabling deletes saved reports.",
  ],
  [
    "report_ownership",
    "Ownership of the report collector could not be verified. Check your backup before making changes.",
  ],
  [
    "configured",
    "The Worker also lists this domain in DOMAINS. Review that setting before disconnecting.",
  ],
])

export function disconnectReview(codes) {
  const issues = new Set(codes)
  return {
    notes: [...issues].map(
      (code) => disconnectNotes.get(code) ?? "Refresh Domains and review the saved configuration.",
    ),
    edit:
      !issues.has("missing_alias") &&
      ["paused", "provider", "destination", "sending"].some((code) => issues.has(code)),
    aliases: issues.has("extra_aliases"),
    rules: issues.has("rules"),
    reports: issues.has("manual_reports"),
  }
}

export const dnsHosts = [
  { id: "cloudflare", label: "Cloudflare" },
  { id: "route53", label: "Amazon Route 53" },
  { id: "godaddy", label: "GoDaddy" },
  { id: "namecheap", label: "Namecheap" },
  { id: "other", label: "Other DNS host" },
]

export const sendServices = [
  { id: "cloudflare", label: "Cloudflare" },
  { id: "ses", label: "Amazon SES" },
  { id: "postmark", label: "Postmark" },
  { id: "smtp", label: "Other SMTP provider" },
]

export const validRegion = (value) =>
  typeof value === "string" && /^[a-z]{2}(?:-[a-z]+){1,3}-[0-9]{1,2}$/.test(value)
const supported = (id) => sendServices.some((service) => service.id === id)

// Browser preferences describe direct SMTP. The alias provider and Worker
// region supply initial suggestions only, never overwrite an explicit choice.
export function guideSelection(saved, provider, region) {
  return {
    dns: dnsHosts.some((host) => host.id === saved?.dns) ? saved.dns : "cloudflare",
    send: supported(saved?.send) ? saved.send : supported(provider) ? provider : "cloudflare",
    region:
      validRegion(saved?.region) || saved?.region === ""
        ? saved.region
        : validRegion(region)
          ? region
          : "",
  }
}

export function smtpSettings(id, region) {
  switch (id) {
    case "cloudflare":
      return {
        host: "smtp.mx.cloudflare.net",
        port: "465 · SSL/TLS",
        username: "api_token",
        password: "Email Sending Edit token",
        note: "Transactional email only. The token can send from all enabled domains in the account. Free accounts can send only to verified destinations.",
      }
    case "ses":
      return {
        host:
          validRegion(region) && /^(?:us|eu|af|ap|ca|il|me|mx|sa)-[a-z]+-\d+$/.test(region)
            ? "email-smtp." + region + ".amazonaws.com"
            : null,
        port: "465 · SSL/TLS",
        username: "SES SMTP username",
        password: "SES SMTP password",
        note: "Confirm the endpoint in SES. Use SMTP credentials from that region. Keep AWS API keys out of Gmail. Sandbox accounts can send only to verified recipients.",
      }
    case "postmark":
      return {
        host: "smtp.postmarkapp.com",
        port: "587 · STARTTLS",
        username: "SMTP token Access Key",
        password: "SMTP token Secret Key",
        note: "Use an SMTP token from your transactional message stream.",
      }
    default:
      return {
        host: null,
        port: "465 · SSL/TLS or 587 · STARTTLS",
        username: "Provider SMTP username",
        password: "Provider SMTP password",
        note: "Use your provider’s SMTP server and supported secure port.",
      }
  }
}

const cf = "https://developers.cloudflare.com/"
const aws = "https://docs.aws.amazon.com/"
const postmark = "https://postmarkapp.com/support/article/"

function dnsEditor(id) {
  switch (id) {
    case "cloudflare":
      return {
        step: "Open the zone in Cloudflare → DNS → Records. Use DNS only for mail and verification CNAMEs.",
        label: "Cloudflare DNS",
        url: cf + "dns/manage-dns-records/how-to/create-dns-records/",
      }
    case "route53":
      return {
        step: "In Route 53 → Hosted zones, open the public zone. Choose Create record for new names. Leave the root name blank.",
        label: "Route 53 records",
        url: aws + "Route53/latest/DeveloperGuide/resource-record-sets-creating.html",
      }
    case "godaddy":
      return {
        step: "In GoDaddy → Domain Portfolio, select your domain → DNS → Add New Record. Use @ for the root.",
        label: "GoDaddy DNS",
        url: "https://www.godaddy.com/help/manage-dns-records-680",
      }
    case "namecheap":
      return {
        step: "In Namecheap → Domain List → Manage → Advanced DNS, add host records without the zone suffix. Hosting DNS uses cPanel.",
        label: "Namecheap records",
        url: "https://www.namecheap.com/support/knowledgebase/article.aspx/317/2237/how-do-i-add-txtspfdkimdmarc-records-for-my-domain/",
      }
    default:
      return {
        step: "Open your DNS zone editor. Check whether it adds the domain to each host name automatically.",
      }
  }
}

function sender(domain, id, region) {
  const settings = smtpSettings(id, region)
  const direct = `Use ${settings.host} on ${settings.port}. Username ${settings.username}. Password ${settings.password}. ${settings.note}`
  switch (id) {
    case "cloudflare":
      return {
        send: [
          "Cloudflare Email Sending requires Cloudflare DNS. Use it for transactional mail only.",
          `Onboard ${domain} in Email Sending. Review the cf-bounce MX, SPF and DKIM records before activation.`,
          "If DMARC is missing, Cloudflare adds p=reject. Verify all senders first. Free plans require verified recipients.",
        ],
        smtp: direct,
        links: [
          { label: "Cloudflare sending", url: cf + "email-service/get-started/send-emails/" },
          { label: "Cloudflare SMTP", url: cf + "email-service/api/send-emails/smtp/" },
        ],
      }
    case "ses": {
      const host = settings.host
        ? `Confirm ${settings.host} in the SES endpoint list.`
        : "Copy the SMTP endpoint for your region from SES."
      return {
        send: [
          `Create a domain identity for ${domain} in one SES region. Publish the Easy DKIM CNAMEs and wait for verification.`,
          "For custom MAIL FROM, use a dedicated subdomain. Publish the SES MX and SPF records there. Keep inbox MX intact.",
          "In the sandbox, verify test recipients. Request production access in that region for other recipients.",
        ],
        smtp: `${host} Use port ${settings.port} and SMTP credentials from that region. Keep AWS API keys out of Gmail.`,
        links: [
          { label: "SES verification", url: aws + "ses/latest/dg/creating-identities.html" },
          { label: "SES endpoints", url: aws + "general/latest/gr/ses.html" },
          { label: "SES credentials", url: aws + "ses/latest/dg/smtp-credentials.html" },
        ],
      }
    }
    case "postmark":
      return {
        send: [
          `In Postmark → Sender Signatures, add ${domain}. Publish its DKIM and custom Return-Path records and verify both.`,
          "For direct SMTP only, create an SMTP token in your transactional stream settings. Leave Worker sending unset.",
        ],
        smtp: direct,
        links: [
          { label: "Postmark verification", url: postmark + "how-do-i-verify-a-domain" },
          {
            label: "Postmark SMTP",
            url: postmark + "811-what-are-the-smtp-details-api-tokens-i-should-be-using",
          },
        ],
      }
    default:
      return {
        send: [
          `Choose an SMTP provider that supports your mail type. Verify ${domain} and publish the supplied DKIM and SPF records.`,
          "Authorize the alias and create dedicated credentials for direct SMTP. Leave Worker sending unset.",
        ],
        smtp: "Use your provider’s SMTP host, username and password. Select the supported secure port, usually 465 with SSL/TLS or 587 with STARTTLS.",
        links: [],
      }
  }
}

export function guide(domain, dnsId = "cloudflare", sendId = "cloudflare", region) {
  const { step, label, url } = dnsEditor(dnsId)
  const outbound = sender(domain, sendId, region)
  const hosted = dnsId === "cloudflare"
  const links = []
  if (url) links.push({ label, url })
  if (!hosted)
    links.push({ label: "Move DNS safely", url: cf + "dns/zone-setups/full-setup/setup/" })
  links.push(
    { label: "Email Routing", url: cf + "email-service/get-started/route-emails/" },
    ...outbound.links,
    { label: "Gmail setup", url: "https://support.google.com/mail/answer/22370" },
  )
  return {
    dns: [
      `Check the authoritative nameservers for ${domain}. Your DNS host may differ from your registrar.`,
      step,
      "Keep one SPF policy per host and one DMARC policy at each _dmarc name. Review existing records before adding any.",
    ],
    receive: hosted
      ? [
          "Check existing MX records first. If another service receives mail, keep it in place until you plan a switch.",
          "Enable Email Routing, verify each inbox and point the exact alias to your OwnMX Worker. Wait for Enabled before testing.",
        ]
      : [
          "Keep your current MX records to receive mail there. Set forwarding at that provider if supported. OwnMX cannot manage or track those forwards.",
          "OwnMX inbound routing requires Cloudflare DNS. Before moving, copy and verify all DNS records and review DNSSEC. Your registrar can stay the same.",
          "Once the zone is active, switch this guide to Cloudflare and review the MX changes before enabling Email Routing.",
        ],
    send: outbound.send,
    client: [
      "Confirm incoming delivery from a different mailbox. In Gmail → Settings → Accounts and Import → Send mail as, add your alias.",
      outbound.smtp,
      "Confirm Gmail’s verification email. Send a test from the alias and check SPF, DKIM and DMARC in the recipient’s original message.",
    ],
    links,
  }
}

// Only report published DNS signals. External senders choose their own
// DKIM selectors and return-path domains, which cannot be guessed here.
function row(name, value, hints, conflicts = []) {
  if (typeof value !== "string" || !Object.hasOwn(hints, value))
    return { name, hint: "Lookup unavailable. Retry before editing DNS.", badge: "Unknown" }
  const badge = value === "missing" ? "Empty" : conflicts.includes(value) ? "Conflict" : "Existing"
  return { name, hint: hints[value], badge }
}

function dnsRows(report, service) {
  const spf = {
    missing: "No SPF policy found.",
    cloudflare: "Cloudflare include found",
    duplicate: "Multiple SPF policies. Merge them at this name.",
    other: "One policy found. Review authorized senders before editing.",
  }
  const rows = [
    row(
      "Incoming MX",
      report?.mx,
      {
        cloudflare: "Cloudflare Email Routing",
        null_mx: "Null MX. This domain explicitly declines mail.",
        missing: "No MX found. Check the receiving provider.",
        mixed: "Mixed mail hosts. Review routing before switching.",
        other: "Non-Cloudflare MX. Keep existing records until you plan a switch.",
      },
      ["mixed", "null_mx"],
    ),
    row("Domain SPF", report?.spf, spf, ["duplicate"]),
    row(
      "DMARC",
      report?.dmarc,
      {
        reject: "p=reject",
        quarantine: "p=quarantine",
        none: "p=none · Monitoring only",
        invalid: "Conflicting or invalid policy. Review _dmarc.",
        missing: "No direct policy. Check the organizational domain for inheritance.",
      },
      ["invalid"],
    ),
  ]
  if (service === "cloudflare") {
    rows.push(
      row(
        "Bounce MX",
        report?.bounceMx,
        {
          cloudflare: "Cloudflare MX found",
          mixed: "Mixed MX records on cf-bounce. Review before sending.",
          other: "Review the existing MX at cf-bounce.",
          null_mx: "Null MX. This name explicitly declines bounces.",
          missing: "No MX found at cf-bounce.",
        },
        ["mixed", "null_mx", "other"],
      ),
      row("Bounce SPF", report?.bounceSpf, spf, ["duplicate", "other"]),
      row(
        "Cloudflare DKIM",
        report?.dkim,
        {
          published: "Public key found",
          missing: "No key found at cf-bounce._domainkey.",
          invalid: "Review the key at cf-bounce._domainkey.",
        },
        ["invalid"],
      ),
    )
  }
  return rows
}

export function dnsSummary(report, service) {
  return dnsRows(report, service).map(({ name, hint }) => [name, hint])
}

export function dnsBadges(report, service) {
  return dnsRows(report, service).map(({ badge }) => badge)
}

export function dnsOverview(report) {
  const rows = dnsRows(report, "cloudflare")
  const incomplete = rows.some((item) => item.badge === "Unknown")
  const conflict = rows.find((item) => item.badge === "Conflict")
  if (conflict)
    return { label: "Conflict", detail: conflict.name + " · " + conflict.hint, incomplete }
  if (incomplete)
    return {
      label: "Unknown",
      detail: "Some checks are incomplete. Retry before changing DNS.",
      incomplete,
    }
  if (rows.every((item) => item.badge === "Empty"))
    return {
      label: "Empty",
      detail: "No records found in these six checks. Confirm existing mail use with your provider.",
      incomplete,
    }
  const detail =
    report.mx === "cloudflare"
      ? "MX points to Cloudflare. Check existing routes before adding an alias."
      : report.mx === "other"
        ? "MX points to another provider. Keep those records to preserve delivery."
        : "No incoming MX found, but other mail records exist. Check with your provider."
  return { label: "Existing", detail, incomplete }
}

// A paused alias can be resumed, so its destinations still block connection.
// Group by exact domain, counting an alias only once per destination domain.
export function forwardingUse(aliases) {
  const uses = new Map()
  for (const alias of aliases) {
    for (const inbox of alias.destinations) {
      const domain = inbox.split("@")[1]?.toLowerCase()
      if (!domain) continue
      if (!uses.has(domain)) uses.set(domain, new Set())
      uses.get(domain).add(alias.address)
    }
  }
  return uses
}

// Only discovered, active zones need discovery checks. Managed names use Setup.
export function scanSelection(zones, results, query, filter, uses) {
  const term = query.trim().toLowerCase()
  const visible = zones.filter(({ domain, managed, status }) => {
    if (!domain.includes(term)) return false
    if (!filter) return true
    if (managed || status !== "active") return false
    if (filter === "Conflict" && uses?.has(domain)) return true
    const result = results.get(domain)
    if (filter === "Incomplete") return result?.incomplete
    return (result?.label ?? "Unchecked") === filter
  })
  const pending = visible
    .filter(
      ({ domain, managed, status }) => !managed && status === "active" && !results.has(domain),
    )
    .map(({ domain }) => domain)
  return { visible, pending: pending.slice(0, 10) }
}

// Each lookup fans out to six public DNS checks. Bound both batch and concurrency.
export async function scanDns(domains, lookup, active, report) {
  const batch = [...domains]
  let completed = 0
  async function next() {
    const name = batch.shift()
    if (!name || !active()) return
    const data = await lookup(name).catch(() => null)
    if (!active()) return
    report(name, dnsOverview(data?.domain === name ? data : null), ++completed)
    return next()
  }
  await Promise.all([next(), next()])
}

export function catchallSummary({ routing, route }) {
  if (route === "no_zone")
    return "No visible zone for this domain. Check account access or set up named routes on the parent zone for a subdomain."
  const target = {
    connected: "The catch-all points to this Worker.",
    disabled: "The catch-all is off. Only mail covered by named routes can reach this Worker.",
    other: "Another action handles unmatched mail. Review it before switching.",
  }[route]
  if (!target) return "Could not confirm the catch-all. Check Cloudflare."
  return (
    target +
    (routing
      ? " Active named routes take precedence."
      : " Email Routing is not ready. Check Cloudflare before testing.")
  )
}

export function clientSettings(provider, input = "") {
  const code = input.trim().toLowerCase()
  const region = validRegion(code) ? code : ""
  return {
    ...smtpSettings(provider, region),
    region,
    invalidRegion: provider === "ses" && !!code && !region,
    gmailSecurity:
      provider === "cloudflare" || provider === "ses"
        ? "Choose SSL on port 465."
        : provider === "postmark"
          ? "Choose TLS on port 587."
          : "Check which secure port your provider supports. Choose SSL for 465 or TLS for 587.",
  }
}

export function workerTest(address, to) {
  return {
    address,
    to,
    subject: "OwnMX test " + crypto.randomUUID().slice(0, 8),
    text: "This message came from the OwnMX Worker API. To check direct SMTP, send a separate message from your mail app.",
  }
}

// A timeout can occur after the provider accepted the message. Never retry here.
export async function sendTest(api, message) {
  try {
    const response = await api("send", "POST", message)
    if (response?.accepted === true)
      return {
        title: "Provider accepted the test",
        help: "Check the inbox and spam folder. If the message is missing, check the provider’s log before sending again.",
      }
  } catch (error) {
    if (error.outcome === "suppressed")
      return { title: "Recipient suppressed", help: error.message }
    if ([400, 403, 409, 413, 415].includes(error.status)) throw error
  }
  return {
    title: "Delivery unknown",
    help: "This message may have been accepted. Search the receiving inbox and spam folder for this subject and check the provider’s log before retrying. Resending could create a duplicate.",
  }
}
