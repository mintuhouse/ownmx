import { validDomain } from "./address.ts"

interface Aggregate {
  domain: string
  reporter: string
  reportId: string
  begin: number
  end: number
  policy: string
  rows: { ip: string; count: number; disposition: string; dkim: boolean; spf: boolean }[]
}

interface Element {
  name: string
  children: Element[]
  text: string
}

function invalid(): never {
  throw new Error("Invalid DMARC aggregate report")
}

const entities = new Map([
  ["&amp;", "&"],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&apos;", "'"],
  ["&quot;", '"'],
])

function decode(text: string): string {
  return text.replace(/&(?:#x[\da-fA-F]{1,6};|#\d{1,7};|[a-z]{2,4};)?/g, (ref) => {
    if (!ref.startsWith("&#")) return entities.get(ref) ?? invalid()
    const code = Number(ref.slice(2, -1).replace(/^x/, "0x"))
    if (
      (code < 32 && code !== 9 && code !== 10 && code !== 13) ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff) ||
      code === 65534 ||
      code === 65535
    )
      invalid()
    return String.fromCodePoint(code)
  })
}

// Bounded subset for aggregate reports. Consume the entire input, never
// resolve DTDs or custom entities, and keep extension namespaces separate.
function feedback(xml: string) {
  if (xml.length > 1024 * 1024 || /[\p{Cs}\uFFFE\uFFFF]|(?![\t\n\r])\p{Cc}/u.test(xml)) invalid()
  const start =
    /^\uFEFF?(?:<\?xml\s+version\s*=\s*(?:"1\.0"|'1\.0')(?:\s+encoding\s*=\s*(?:"utf-8"|'utf-8'))?(?:\s+standalone\s*=\s*(?:"(?:yes|no)"|'(?:yes|no)'))?\s*\?>)?/i
  let pos = start.exec(xml)?.[0].length ?? 0
  let budget = 100000
  function take(pattern: RegExp) {
    pattern.lastIndex = pos
    const match = pattern.exec(xml)
    if (match) pos = pattern.lastIndex
    return match
  }
  const document: Element = { name: "", children: [], text: "" }
  const stack = [{ tag: "", node: document, scope: new Map([["", ""]]) }]
  let namespace = ""
  while (pos < xml.length) {
    const current = stack.at(-1)
    if (!current || --budget < 0 || stack.length > 20) invalid()
    const plain = take(/[^<]+/y)
    if (plain) {
      if (plain[0].includes("]]>")) invalid()
      current.node.text += decode(plain[0])
      continue
    }
    if (xml.startsWith("<!--", pos)) {
      const end = xml.indexOf("--", pos + 4)
      if (end < 0 || xml[end + 2] !== ">") invalid()
      pos = end + 3
      continue
    }
    const data = take(/<!\[CDATA\[([\s\S]*?)\]\]>/y)
    if (data) {
      if (stack.length === 1) invalid()
      current.node.text += data[1]
      continue
    }
    const close = take(/<\/([\w.:-]+)\s*>/y)
    if (close) {
      if (current.tag !== close[1]) invalid()
      stack.pop()
      continue
    }
    const tag = take(/<([a-zA-Z_][\w.-]*(?::[a-zA-Z_][\w.-]*)?)/y)?.[1] ?? invalid()
    let scope = current.scope
    const seen = new Set<string>()
    for (;;) {
      const attr = take(/\s+([a-zA-Z_][\w.-]*(?::[a-zA-Z_][\w.-]*)?)\s*=\s*("[^"<]*"|'[^'<]*')/y)
      if (!attr) break
      const key = attr[1] ?? invalid()
      const value = decode((attr[2] ?? invalid()).slice(1, -1))
      if (seen.has(key) || seen.size >= 16) invalid()
      seen.add(key)
      if (key === "xmlns" || key.startsWith("xmlns:")) {
        if (key !== "xmlns" && !value) invalid()
        if (scope === current.scope) scope = new Map(current.scope)
        scope.set(key.slice(6), value)
      }
    }
    const prefix = tag.slice(0, Math.max(0, tag.indexOf(":")))
    const uri = scope.get(prefix) ?? invalid()
    const legacy = "http://dmarc.org/dmarc-xml/0.1"
    if (stack.length === 1) {
      if (uri && uri !== legacy && !/^urn:ietf:params:xml:ns:dmarc-[12]\.0$/.test(uri)) invalid()
      namespace = uri
    }
    // The RFC 7489 schema permits unqualified children of its feedback element.
    const name =
      uri === namespace || (!uri && namespace === legacy) ? tag.slice(tag.indexOf(":") + 1) : ""
    const node: Element = { name, children: [], text: "" }
    current.node.children.push(node)
    if (!take(/\s*\/>/y)) {
      if (!take(/\s*>/y)) invalid()
      stack.push({ tag, node, scope })
    }
  }
  if (stack.length !== 1 || document.children.length !== 1) invalid()
  return child(document, "feedback")
}

function child(parent: Element, name: string) {
  const items = parent.children.filter((item) => item.name === name)
  if (parent.text.trim() || items.length !== 1 || !items[0]) invalid()
  return items[0]
}

function field(parent: Element, name: string, limit = 256) {
  const node = child(parent, name)
  const value = node.text.trim()
  if (!value || value.length > limit || node.children.length || /[\p{Cc}\p{Cf}]/u.test(value))
    invalid()
  return value
}

function integer(parent: Element, name: string) {
  const digits = field(parent, name, 10)
  if (!/^\d+$/.test(digits)) invalid()
  return Number(digits)
}

function address(ip: string) {
  // The URL parser canonicalizes bracketed IPv6. IPv4 must already use
  // dotted decimal, excluding the parser's abbreviated and octal forms.
  if (ip.includes(":") && /^[\da-fA-F:.]+$/.test(ip)) {
    try {
      return new URL("https://[" + ip + "]").hostname.slice(1, -1)
    } catch {
      invalid()
    }
  }
  const parts = ip.split(".")
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d?\d?)$/.test(p) && Number(p) <= 255))
    invalid()
  return ip
}

function aligned(result: string) {
  if (result !== "pass" && result !== "fail") invalid()
  return result === "pass"
}

export function parseAggregate(xml: string): Aggregate {
  const root = feedback(xml)
  const metadata = child(root, "report_metadata")
  const reporter = field(metadata, "org_name", 200)
  const reportId = field(metadata, "report_id")
  const dates = child(metadata, "date_range")
  const begin = integer(dates, "begin")
  const end = integer(dates, "end")
  const published = child(root, "policy_published")
  const domain = field(published, "domain").toLowerCase()
  const policy = field(published, "p")
  if (begin >= end || !validDomain(domain) || !["none", "quarantine", "reject"].includes(policy))
    invalid()
  const records = root.children.filter((item) => item.name === "record")
  if (!records.length || records.length > 1000) invalid()
  const rows = records.map((record) => {
    const row = child(record, "row")
    const ip = address(field(row, "source_ip", 45))
    const count = integer(row, "count")
    const evaluation = child(row, "policy_evaluated")
    const disposition = field(evaluation, "disposition")
    if (!count || !["none", "pass", "quarantine", "reject"].includes(disposition)) invalid()
    // Raw auth_results can pass without aligning with the From domain.
    const dkim = aligned(field(evaluation, "dkim"))
    const spf = aligned(field(evaluation, "spf"))
    return { ip, count, disposition, dkim, spf }
  })
  return { domain, reporter, reportId, begin, end, policy, rows }
}
