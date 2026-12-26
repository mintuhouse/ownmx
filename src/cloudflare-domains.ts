import { validDomain } from "./address.ts"
import { cloudflare, isCloudflareId } from "./cloudflare-client.ts"
import { domains, type Env } from "./core.ts"
import { publicDns } from "./dns-check.ts"
import { error, json, readJson } from "./http.ts"
import { isObject } from "./json.ts"

type Zone = { domain: string; status: string; managed: boolean }

// Build a request-local view. Unselected zones never reach the admin state,
// SMTP, incoming handler, event journal, or MCP.
export async function withDomains(env: Env): Promise<Env> {
  if (!env.CF_ACCOUNT_ID) return env
  const { results } = await env.DB.prepare(
    "SELECT domain FROM connected_domains WHERE account_id = ? ORDER BY domain",
  )
    .bind(env.CF_ACCOUNT_ID.toLowerCase())
    .all<{ domain: string }>()
  if (!results.length) return env
  const names = new Set(domains(env))
  const importedDomains: string[] = []
  for (const { domain } of results) {
    const name = domain.toLowerCase()
    if (!validDomain(name) || names.has(name)) continue
    names.add(name)
    importedDomains.push(name)
  }
  return { ...env, DOMAINS: [...names].join(","), importedDomains }
}

export async function dmarcDomains(env: Env, names: string[]) {
  if (!names.length) return []
  const { results } = await env.DB.prepare(
    "SELECT domain FROM dmarc_collectors WHERE domain IN (SELECT value FROM json_each(?)) ORDER BY domain",
  )
    .bind(JSON.stringify(names))
    .all<{ domain: string }>()
  return results.map(({ domain }) => domain)
}

// Rules always target an alias on the same domain. Collectors are separate.
export function disconnectableDomains(
  env: Env,
  aliases: { address: string }[],
  collectors: string[],
) {
  const busy = new Set(collectors)
  for (const { address } of aliases) busy.add(address.slice(address.indexOf("@") + 1).toLowerCase())
  return (env.importedDomains ?? []).filter((name) => !busy.has(name))
}

// A local selection remains removable after a zone moves away. Recheck
// dependencies in the same write, even for an old browser tab.
export async function disconnectDomain(env: Env, domain: string) {
  if (!env.CF_ACCOUNT_ID || !env.importedDomains?.includes(domain))
    return error("Only domains added in OwnMX can be disconnected here.", 409)
  const result = await env.DB.prepare(
    `DELETE FROM connected_domains
     WHERE account_id = ? AND domain = ?
       AND NOT EXISTS (SELECT 1 FROM aliases
         WHERE lower(substr(address, instr(address,'@')+1)) = ?)
       AND NOT EXISTS (SELECT 1 FROM inbound_rules WHERE lower(domain) = ?)
       AND NOT EXISTS (SELECT 1 FROM dmarc_collectors WHERE domain = ?)`,
  )
    .bind(env.CF_ACCOUNT_ID.toLowerCase(), domain, domain, domain, domain)
    .run()
  if (!result.meta.changes)
    return error(
      "Disable DMARC collection and remove remaining aliases and rules before disconnecting.",
      409,
    )
  return json({ domain })
}

// Exact lookups recheck zone visibility and account membership on every
// preview or import. Never trust a zone ID or cached status from a browser.
async function listZones(
  token: string,
  account: string,
  managed: Set<string>,
  name: string | null,
) {
  const rows = await cloudflare(token, 16000).zones(account, name)
  const zones = new Map<string, Zone>()
  for (const zone of rows) {
    if (
      !isObject(zone.account) ||
      zone.account.id !== account ||
      typeof zone.name !== "string" ||
      !validDomain(zone.name) ||
      typeof zone.status !== "string" ||
      !/^[a-z_]{1,32}$/i.test(zone.status)
    )
      throw new Error("Invalid zone")
    const domain = zone.name.toLowerCase()
    if (zones.has(domain) || (name && domain !== name)) throw new Error("Ambiguous zone")
    zones.set(domain, { domain, status: zone.status.toLowerCase(), managed: managed.has(domain) })
  }
  return [...zones.values()]
}

export async function cloudflareDomains(
  request: Request,
  env: Env,
  token: string,
  scopes: string[],
) {
  const { origin, searchParams } = new URL(request.url)
  const disconnect = request.method === "DELETE"
  const write = request.method === "POST" || disconnect
  if (!write && request.method !== "GET") return error("Use GET, POST or DELETE.", 405)
  if (!token || !scopes.includes("zone.read"))
    return error("Sign in with Cloudflare and grant Zone Read.", 403)
  const account = env.CF_ACCOUNT_ID?.toLowerCase()
  if (!isCloudflareId(account)) return error("Configure CF_ACCOUNT_ID.", 400)
  let domain: string | null = null
  if (write) {
    if (request.headers.get("Origin") !== origin) return error("Invalid origin.", 403)
    if (searchParams.size) return error("Supply only a domain in the request body.", 400)
    if (
      request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json"
    )
      return error("JSON required.", 415)
    const { value: input, status } = await readJson(request, 1024)
    if (status === 413) return error("Invalid or oversized request.", 413)
    if (status === 400) return error("Invalid JSON.")
    if (!isObject(input) || Object.keys(input).length !== 1 || typeof input.domain !== "string")
      return error("Supply one domain.", 400)
    domain = input.domain.toLowerCase()
  } else if (searchParams.size) {
    if (searchParams.size !== 1 || !searchParams.has("domain"))
      return error("Select one domain.", 400)
    domain = searchParams.get("domain")?.toLowerCase() ?? ""
  }
  if (domain !== null && !validDomain(domain)) return error("Select a valid domain.", 400)
  if (disconnect && domain !== null) return disconnectDomain(env, domain)
  const managed = new Set(domains(env))
  let zones: Zone[]
  try {
    zones = await listZones(token, account, managed, domain)
  } catch {
    return error(
      "Could not confirm the Cloudflare zone list. Check Zone Read access and refresh.",
      502,
    )
  }
  if (domain === null) return json({ zones })
  const zone = zones[0]
  if (!zone) return error("This zone is not visible in the connected Cloudflare account.", 404)
  if (!write) return json(await publicDns(domain))
  if (zone.status !== "active") return error("Wait for Cloudflare to mark this zone active.", 409)
  if (zone.managed) return error("This domain is already managed.", 409)

  // Check and insert atomically so stale selections cannot reactivate orphaned
  // senders or redirect existing aliases back into OwnMX.
  const result = await env.DB.prepare(
    `INSERT INTO connected_domains(account_id, domain)
     SELECT ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM aliases WHERE lower(substr(address, instr(address,'@')+1)) = ?
     ) AND NOT EXISTS (
       SELECT 1 FROM aliases, json_each(aliases.destinations) AS dest
       WHERE lower(substr(dest.value, instr(dest.value,'@')+1)) = ?
     ) ON CONFLICT DO NOTHING`,
  )
    .bind(account, domain, domain, domain)
    .run()
  if (!result.meta.changes)
    return error(
      "Refresh and check existing aliases and forwarding destinations on this domain before adding it.",
      409,
    )
  return json({ domain }, 201)
}
