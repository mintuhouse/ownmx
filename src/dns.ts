// Inspect published records only. Do not follow user-controlled SPF includes.
export function mxState(exchanges: string[]) {
  if (!exchanges.length) return "missing"
  if (exchanges.includes(".")) return exchanges.length === 1 ? "null_mx" : "unknown"
  const count = exchanges.filter((name) => /^route\d+\.mx\.cloudflare\.net\.?$/i.test(name)).length
  if (!count) return "other"
  return count === exchanges.length ? "cloudflare" : "mixed"
}

export function spfState(rows: string[]) {
  const policies = rows.filter((row) => /^v=spf1(?:\s|$)/i.test(row))
  if (!policies.length) return "missing"
  if (policies.length !== 1 || !policies[0]) return "duplicate"
  const terms = policies[0].toLowerCase().split(/\s+/)
  const include = terms.findIndex((term) => /^\+?include:_spf\.mx\.cloudflare\.net$/.test(term))
  const all = terms.findIndex((term) => /^[?~+-]?all$/.test(term))
  return include > 0 && all > include && /^[-~]all$/.test(terms[all] ?? "") ? "cloudflare" : "other"
}

export function hasDkimKey(rows: string[]) {
  const [key] = rows
  if (!key || rows.length !== 1) return false
  const tags = key.split(";").filter((tag) => /^\s*p\s*=/i.test(tag))
  return tags.length === 1 && /^\s*p\s*=\s*[a-z0-9+/]+=*\s*$/i.test(tags[0] ?? "")
}

export function dmarcState(rows: string[], inherited = false) {
  const policies = rows.filter((row) => /^v=DMARC1(?:\s*;|$)/i.test(row))
  if (!policies.length) return "missing"
  if (policies.length !== 1 || !policies[0]) return "invalid"
  const tags = policies[0]
    .toLowerCase()
    .split(";")
    .map((tag) => tag.trim())
  const p = tags.filter((tag) => /^p\s*=/.test(tag))
  const sp = tags.filter((tag) => /^sp\s*=/.test(tag))
  const policy = p[0]?.split("=")[1]?.trim()
  const subdomain = sp[0]?.split("=")[1]?.trim()
  if (
    p.length !== 1 ||
    sp.length > 1 ||
    !/^p\s*=\s*(none|quarantine|reject)$/.test(p[0] ?? "") ||
    (sp.length && !/^sp\s*=\s*(none|quarantine|reject)$/.test(sp[0] ?? ""))
  )
    return "invalid"
  return (inherited && subdomain ? subdomain : policy) ?? "invalid"
}
