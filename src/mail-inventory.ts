import { validDomain } from "./address.ts"
import { snapshot } from "./cloudflare-route.ts"
import { hasDkimKey } from "./dns.ts"
import { isObject } from "./json.ts"

type RecordRow = Record<string, unknown>

// Scan the complete zone, including selectors and subdomains that public
// lookups on the apex miss. A disabled or delegated mail host still matters.
const mailLabel =
  /^(?:_domainkey|_dmarc|_bimi|_mta-sts|_smtp|_submission|_submissions|_imap|_imaps|_pop3|_pop3s|_autodiscover|_amazonses|cf-bounce|autodiscover|autoconfig|mta-sts|smtp|imap|pop3?|mail|webmail)$/
const policy = /^v\s*=\s*(?:spf|dkim|dmarc|tlsrpt|stsv|bimi)/i
export const reportingPolicy = (domain: string) =>
  "v=DMARC1; p=reject; rua=mailto:dmarc-reports@" + domain + ";"
const dmarcOwner = /^OwnMX [0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function complete(group: Record<string, RecordRow>) {
  const size = Object.keys(group).length
  if (!size) return ""
  if (size !== 5) throw new Error("Incomplete mail DNS")
  return snapshot(group)
}

// Matching the documented shape is necessary but never sufficient for
// ownership. The caller must also have observed a successful creation from
// an empty inventory and compare the resulting snapshots before removal.
export function mailInventory(
  domain: string,
  records: RecordRow[],
  created?: { group: "sending" | "routing"; since: number },
) {
  if (!validDomain(domain)) throw new Error("Invalid DNS zone")
  const routing: Record<string, RecordRow> = {}
  const sending: Record<string, RecordRow> = {}
  const ids = new Set<string>()
  let dmarc = ""
  let dmarcId = ""
  for (const record of records) {
    const { id, type, name, content, priority, created_on, modified_on, comment, tags } = record
    if (
      typeof id !== "string" ||
      !/^[a-f0-9]{32}$/.test(id) ||
      ids.has(id) ||
      typeof type !== "string" ||
      !/^[A-Z][A-Z0-9]*$/.test(type) ||
      typeof name !== "string" ||
      (name !== domain && !name.endsWith("." + domain)) ||
      typeof content !== "string"
    )
      throw new Error("Invalid DNS record")
    ids.add(id)
    const host = name === domain ? "" : name.slice(0, -domain.length - 1).toLowerCase()
    const value = content
      .replace(/^"(.*)"$/, "$1")
      .replace(/"\s*"/g, "")
      .trim()
    if (
      type !== "MX" &&
      type !== "SPF" &&
      type !== "NS" &&
      !host.includes("*") &&
      !host.split(".").some((part) => mailLabel.test(part)) &&
      !(type === "CNAME" && (!host || content.toLowerCase().includes("._domainkey."))) &&
      !(type === "TXT" && (policy.test(value) || content.includes("\\")))
    )
      continue
    if (
      typeof created_on !== "string" ||
      !Number.isFinite(Date.parse(created_on)) ||
      typeof modified_on !== "string" ||
      !Number.isFinite(Date.parse(modified_on)) ||
      record.proxied === true ||
      (tags !== undefined && (!Array.isArray(tags) || tags.length))
    )
      throw new Error("Unexpected mail DNS metadata")
    if (
      host === "_dmarc" &&
      type === "TXT" &&
      (/^v=DMARC1;\s*p=reject;?$/i.test(value) || value === reportingPolicy(domain)) &&
      !dmarc &&
      typeof comment === "string" &&
      dmarcOwner.test(comment)
    ) {
      dmarc = snapshot(record)
      dmarcId = id
      continue
    }
    if (
      comment ||
      record.locked === false ||
      (isObject(record.meta) && record.meta.locked === false)
    )
      throw new Error("External mail DNS")
    const outbound = host === "cf-bounce" || host === "cf-bounce._domainkey"
    if (
      created?.group === (outbound ? "sending" : "routing") &&
      (Date.parse(created_on) < created.since - 1000 || Date.parse(created_on) > Date.now() + 1000)
    )
      throw new Error("Mail record predates activation")
    const group = outbound ? sending : routing
    const base = outbound ? "cf-bounce" : ""
    const selector = outbound ? "cf-bounce._domainkey" : "cf2024-1._domainkey"
    let role: string
    if (
      host === base &&
      type === "MX" &&
      /^route[123]\.mx\.cloudflare\.net\.?$/i.test(content) &&
      typeof priority === "number" &&
      Number.isInteger(priority) &&
      priority >= 0 &&
      priority <= 65535
    )
      role = content.slice(0, 6).toLowerCase()
    else if (
      host === base &&
      type === "TXT" &&
      /^v=spf1 include:_spf\.mx\.cloudflare\.net ~all$/i.test(value)
    )
      role = "spf"
    else if (
      host === selector &&
      type === "TXT" &&
      /^v=DKIM1\s*;/i.test(value) &&
      hasDkimKey([value])
    )
      role = "dkim"
    else throw new Error("Unexpected mail DNS")
    if (Object.hasOwn(group, role)) throw new Error("Duplicate mail DNS")
    group[role] = record
  }
  return { routing: complete(routing), sending: complete(sending), dmarc, dmarcId }
}
