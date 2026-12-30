import { domains, lookup, managed, readDestinations, type Alias, type Env } from "./core.ts"
import { error, json, readJson } from "./http.ts"
import { isObject } from "./json.ts"
import { compilePattern } from "./pattern.ts"
import { collector } from "./dmarc.ts"

type Kind = "wildcard" | "regex" | "catchall"
interface Rule {
  id: number
  domain: string
  kind: Kind
  pattern: string
  target: string
  priority: number
  enabled: number
}

interface Resolution {
  match: "exact" | Kind | "none"
  alias: Alias | null
  pattern?: string
}

async function list(env: Env, domain: string) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM inbound_rules WHERE domain=? ORDER BY kind='catchall', priority, id",
  )
    .bind(domain)
    .all<Rule>()
  return results
}

// A paused exact recipient or target is still a match. Never redirect its mail
// to a less specific rule. Only inbound delivery and the preview use this path.
export async function resolveRecipient(env: Env, address: string): Promise<Resolution> {
  if (!managed(env, address)) return { match: "none", alias: null }
  const alias = await lookup(env, address)
  if (alias) return { match: "exact", alias }
  const at = address.indexOf("@")
  const rules = await list(env, address.slice(at + 1).toLowerCase())
  return matchRules(env, address.slice(0, at), rules)
}

async function matchRules(env: Env, local: string, rules: Rule[]): Promise<Resolution> {
  const rule = rules.find((r) => r.enabled && compilePattern(r.kind, r.pattern)?.(local))
  return rule
    ? { match: rule.kind, pattern: rule.pattern, alias: await lookup(env, rule.target) }
    : { match: "none", alias: null }
}

export async function previewRecipient(env: Env, address: string) {
  if (await collector(env, address))
    return { match: "dmarc", target: null, enabled: true, blocked: undefined }
  return summary(env, await resolveRecipient(env, address))
}

function summary(env: Env, { match, pattern, alias }: Resolution) {
  const loop = alias?.enabled && readDestinations(alias).some((to) => managed(env, to))
  return {
    match,
    pattern,
    blocked: loop ? ("loop" as const) : undefined,
    target: alias?.address ?? null,
    enabled: !!alias?.enabled,
  }
}

async function deletionPreview(env: Env, address: string) {
  const before = await previewRecipient(env, address)
  if (before.match !== "exact")
    return error("Refresh your aliases. This address has no exact alias.", 404)
  const at = address.indexOf("@")
  const [rules, linked] = await Promise.all([
    list(env, address.slice(at + 1)),
    env.DB.prepare(
      "SELECT 1 FROM route_ownership WHERE address=? UNION ALL SELECT 1 FROM mail_setups WHERE address=?",
    )
      .bind(address, address)
      .first(),
  ])
  // Mirror ON DELETE CASCADE, including disabled rules and self-matches.
  const removedRules = rules
    .filter((r) => r.target === address)
    .map(({ kind, pattern }) => ({ kind, pattern }))
  const kept = rules.filter((r) => r.target !== address)
  const after = summary(env, await matchRules(env, address.slice(0, at), kept))
  return json({ before, after, removedRules, requiresDisconnect: !!linked })
}

// A single statement keeps the alias list and pattern targets on the same
// SQLite snapshot. Select only forwarding fields, even for send-enabled aliases.
async function exportRoutes(env: Env, domain: string) {
  type ExportRow =
    | (Pick<Alias, "address" | "destinations" | "enabled" | "expires_at"> & { kind: null })
    | Rule
  const { results } = await env.DB.prepare(`SELECT * FROM (
   SELECT address,destinations,enabled,expires_at,
          NULL AS kind,NULL AS pattern,NULL AS target,NULL AS priority,NULL AS id
   FROM effective_aliases WHERE lower(substr(address,instr(address,'@')+1))=?
   UNION ALL
   SELECT NULL,NULL,enabled,NULL,kind,pattern,target,priority,id
   FROM inbound_rules WHERE domain=?
 ) ORDER BY address IS NULL,address,kind='catchall',priority,id LIMIT 1051`)
    .bind(domain, domain)
    .all<ExportRow>()
  const aliases = []
  const rules = []
  for (const row of results) {
    if (row.kind === null) {
      const destinations = readDestinations(row)
      // A single-domain file cannot represent a loop through another managed domain.
      if (destinations.some((to) => managed(env, to)))
        return error("Check forwarding destinations on managed domains before exporting.", 409)
      aliases.push({
        address: row.address,
        destinations,
        enabled: !!row.enabled,
        expiresAt: row.expires_at,
      })
    } else {
      rules.push({
        domain,
        kind: row.kind,
        pattern: row.pattern,
        target: row.target,
        priority: row.priority,
        enabled: !!row.enabled,
      })
    }
  }
  // The offline checker caps plans at 1,000 aliases. Never silently truncate.
  if (aliases.length > 1000 || rules.length > 50)
    return error("Too many routes for offline checks. Use a private database backup.", 413)
  const body = JSON.stringify({ version: 1, aliases, rules }, null, 2) + "\n"
  if (new TextEncoder().encode(body).length > 2097152)
    return error("The plan exceeds 2 MiB. Use a private database backup.", 413)
  return new Response(body, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
      "Content-Disposition": 'attachment; filename="routes.json"',
      "X-Content-Type-Options": "nosniff",
    },
  })
}

export async function rulesApi(request: Request, env: Env): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url)
  const method = request.method
  if (pathname === "/api/resolve") {
    if (method !== "GET") return error("Use GET.", 405)
    const address = searchParams.get("address")
    const deleting = searchParams.get("preview") === "delete"
    if (searchParams.size !== (deleting ? 2 : 1) || !address || !managed(env, address))
      return error("Provide one valid recipient on a managed domain.")
    if (deleting) return deletionPreview(env, address.toLowerCase())
    return json(await previewRecipient(env, address))
  }
  const exporting = pathname === "/api/routes"
  if (!exporting && pathname !== "/api/rules") return error("Not found.", 404)
  if (exporting && method !== "GET") return error("Use GET.", 405)
  if (method === "GET") {
    const domain = searchParams.get("domain")?.toLowerCase()
    if (searchParams.size !== 1 || !domain || !domains(env).includes(domain))
      return error("Select one managed domain.")
    if (exporting) return exportRoutes(env, domain)
    const rules = await list(env, domain)
    return json({
      rules: rules.map(({ id, kind, pattern, target, priority, enabled }) => ({
        id,
        domain,
        kind,
        pattern,
        target,
        priority,
        enabled: !!enabled,
      })),
    })
  }
  if (!["POST", "PUT", "DELETE"].includes(method)) return error("Unsupported method.", 405)
  if (searchParams.size) return error("Use the request body for changes.")
  if (
    request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    return error("JSON required.", 415)
  const { value: input, status } = await readJson(request, 4096)
  if (status === 413) return error("Invalid or oversized request.", 413)
  if (status === 400) return error("Invalid JSON.")
  if (!isObject(input) || typeof input.domain !== "string") return error("Select a domain.")
  const domain = input.domain.toLowerCase()
  if (!domains(env).includes(domain)) return error("Select a managed domain.")
  const { id, kind, pattern, priority, enabled } = input
  if (method !== "POST" && (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1))
    return error("Provide a valid rule ID.")
  if (method === "DELETE") {
    if (Object.keys(input).length !== 2) return error("Only domain and id are required.")
    const result = await env.DB.prepare("DELETE FROM inbound_rules WHERE id=? AND domain=?")
      .bind(Number(id), domain)
      .run()
    return result.meta.changes ? json({}) : error("Rule not found.", 404)
  }
  if (
    Object.keys(input).length !== (method === "POST" ? 6 : 7) ||
    (kind !== "wildcard" && kind !== "regex" && kind !== "catchall") ||
    typeof pattern !== "string" ||
    !compilePattern(kind, pattern)
  )
    return error("Check the rule fields and pattern syntax.")
  if (
    typeof priority !== "number" ||
    !Number.isInteger(priority) ||
    priority < 1 ||
    priority > 9999 ||
    typeof enabled !== "boolean"
  )
    return error("Provide an enabled flag and a priority from 1 to 9999.")
  if (
    typeof input.target !== "string" ||
    !managed(env, input.target) ||
    !input.target.toLowerCase().endsWith("@" + domain)
  )
    return error("Choose an alias on the same domain.")
  const target = input.target.toLowerCase()
  // Check the target and cap in the same statement as the write, including
  // when multiple admins submit changes concurrently.
  const statement =
    method === "POST"
      ? env.DB.prepare(
          `INSERT INTO inbound_rules(domain, kind, pattern, target, priority, enabled)
       SELECT ?, ?, ?, address, ?, ? FROM aliases
       WHERE address=? AND (SELECT count(*) FROM inbound_rules WHERE domain=?) < 50
       ON CONFLICT DO NOTHING RETURNING id`,
        ).bind(domain, kind, pattern, priority, Number(enabled), target, domain)
      : env.DB.prepare(
          `UPDATE OR IGNORE inbound_rules SET kind=?, pattern=?, target=?, priority=?, enabled=?
       WHERE id=? AND domain=? AND EXISTS (SELECT 1 FROM aliases WHERE address=?) RETURNING id`,
        ).bind(kind, pattern, target, priority, Number(enabled), Number(id), domain, target)
  const saved = await statement.first<{ id: number }>()
  if (saved) return json(saved, method === "POST" ? 201 : 200)
  if (!(await lookup(env, target))) return error("Target alias not found.", 404)
  if (method === "PUT" && !(await list(env, domain)).some((r) => r.id === id))
    return error("Rule not found.", 404)
  return error("Check for a duplicate pattern or the 50-rule limit for this domain.", 409)
}
