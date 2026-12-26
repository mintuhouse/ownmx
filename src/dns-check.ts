import { dmarcState, hasDkimKey, mxState, spfState } from "./dns.ts"
import { isObject, readText } from "./json.ts"

// Cloudflare returns a quoted string per TXT chunk, separated by spaces.
// Join only the simple quoted chunks used by mail configuration records.
function value(data: string, type: number) {
  if (type === 15) {
    const exchange = /^\d+\s+(\S+)$/.exec(data)?.[1]
    if (!exchange || (exchange === "." && !/^0\s+\.$/.test(data))) throw new Error("Invalid MX")
    return exchange
  }
  if (data.startsWith('"') && data.endsWith('"'))
    return data.slice(1, -1).replace(/"\s+"/g, "").trim()
  return data.trim()
}

async function lookup(name: string, type: 15 | 16, signal: AbortSignal) {
  const url = new URL("https://1.1.1.1/dns-query")
  url.searchParams.set("name", name)
  url.searchParams.set("type", type === 15 ? "MX" : "TXT")
  const response = await fetch(url, {
    headers: { Accept: "application/dns-json" },
    redirect: "manual",
    signal,
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error("DNS unavailable")
  }
  const data: unknown = JSON.parse((await readText(response, 131072)) ?? "")
  if (!isObject(data) || data.TC !== false || (data.Status !== 0 && data.Status !== 3))
    throw new Error("DNS unavailable")
  if (data.Status === 3 || data.Answer === undefined) return []
  if (!Array.isArray(data.Answer) || !data.Answer.every(isObject)) throw new Error("Invalid answer")
  const rows: string[] = []
  for (const answer of data.Answer) {
    if (answer.type !== type) continue
    if (typeof answer.data !== "string") throw new Error("Invalid record")
    rows.push(value(answer.data, type))
  }
  return rows
}

export async function publicDns(domain: string) {
  const signal = AbortSignal.timeout(8000)
  const bounce = "cf-bounce." + domain
  // Return individual failures as unknown so a timeout never suggests changing DNS.
  const check = async <T>(name: string, type: 15 | 16, inspect: (rows: string[]) => T) => {
    try {
      return inspect(await lookup(name, type, signal))
    } catch {
      return "unknown" as const
    }
  }
  const [mx, spf, bounceMx, bounceSpf, dkim, dmarc] = await Promise.all([
    check(domain, 15, mxState),
    check(domain, 16, spfState),
    check(bounce, 15, mxState),
    check(bounce, 16, spfState),
    check("cf-bounce._domainkey." + domain, 16, (rows) =>
      hasDkimKey(rows) ? "published" : rows.length ? "invalid" : "missing",
    ),
    check("_dmarc." + domain, 16, dmarcState),
  ])
  return { domain, mx, spf, bounceMx, bounceSpf, dkim, dmarc }
}
