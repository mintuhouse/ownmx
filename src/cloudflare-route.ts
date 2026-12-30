import { cloudflare, isCloudflareId, workerName } from "./cloudflare-client.ts"
import { domains, lookup, managed, readDestinations, type Env } from "./core.ts"
import { error, json } from "./http.ts"
import { isObject, isStringList } from "./json.ts"

const readScopes = ["zone.read", "zone-settings.read", "email-routing-rule.read"]

export async function cloudflareInboxes(
  request: Request,
  env: Env,
  token: string,
  scopes: string[],
): Promise<Response> {
  if (request.method !== "GET") return error("Use GET.", 405)
  if (!token || !scopes.includes("email-routing-address.read"))
    return error("Reconnect Cloudflare to read verified destinations.", 403)
  const account = env.CF_ACCOUNT_ID
  if (!isCloudflareId(account)) return error("Configure CF_ACCOUNT_ID.", 400)
  if (new URL(request.url).search) return error("No query parameters allowed.", 400)
  try {
    const verified = await cloudflare(token).verifiedInboxes(account)
    return json({ inboxes: [...verified.values()].filter((email) => !managed(env, email)) })
  } catch {
    return error("Could not load verified destinations. Enter an inbox manually.", 502)
  }
}

function ready(active: boolean, settings: unknown) {
  return active && isObject(settings) && settings.enabled === true && settings.status === "ready"
}

function catchallState(rule: unknown, worker: string) {
  if (
    !isObject(rule) ||
    typeof rule.enabled !== "boolean" ||
    !Array.isArray(rule.matchers) ||
    rule.matchers.length !== 1 ||
    !isObject(rule.matchers[0]) ||
    rule.matchers[0].type !== "all"
  )
    throw new Error("Invalid catch-all")
  if (!rule.enabled) return "disabled"
  const { actions } = rule
  if (!Array.isArray(actions) || actions.length !== 1 || !isObject(actions[0]))
    throw new Error("Ambiguous catch-all")
  const { type, value } = actions[0]
  if (type === "drop") return "other"
  if (
    (type !== "worker" && type !== "forward") ||
    !isStringList(value) ||
    value.length !== 1 ||
    !value[0]
  )
    throw new Error("Invalid catch-all action")
  return type === "worker" && value[0] === worker ? "connected" : "other"
}

export async function cloudflareCatchall(
  request: Request,
  env: Env,
  token: string,
  scopes: string[],
): Promise<Response> {
  if (request.method !== "GET") return error("Use GET.", 405)
  if (!token || !readScopes.every((s) => scopes.includes(s)))
    return error("Reconnect Cloudflare with the required routing permissions.", 403)
  const url = new URL(request.url)
  const worker = workerName(url.hostname)
  const account = env.CF_ACCOUNT_ID
  if (!worker || !isCloudflareId(account))
    return error("Use the workers.dev URL and configure CF_ACCOUNT_ID.", 400)
  const domain = url.searchParams.get("domain")?.toLowerCase() ?? ""
  if (url.searchParams.size !== 1 || !domains(env).includes(domain))
    return error("Select one managed domain.", 400)
  try {
    const { get, findZone } = cloudflare(token)
    const zone = await findZone(account, domain)
    if (zone === null) return json({ routing: false, route: "no_zone" })
    if (!zone) return error("Could not confirm a unique Cloudflare zone.", 409)
    const [settings, rule] = await Promise.all([
      get(zone.path),
      get(zone.path + "/rules/catch_all"),
    ])
    return json({ routing: ready(zone.active, settings), route: catchallState(rule, worker) })
  } catch {
    return error("Could not confirm the Cloudflare catch-all. Check permissions and refresh.", 502)
  }
}

// One pass over a complete provider inventory, even when checking every alias.
function indexRoutes(rules: Record<string, unknown>[], worker: string) {
  const routes = new Map<string, Record<string, unknown> | "conflict">()
  const ids = new Set<string>()
  const duplicates = new Set<string>()
  for (const rule of rules) {
    for (const id of new Set([rule.id, rule.tag])) {
      if (typeof id !== "string") continue
      if (ids.has(id)) duplicates.add(id)
      ids.add(id)
    }
    const { matchers, actions } = rule
    if (!Array.isArray(matchers) || !matchers.length || !matchers.every(isObject))
      throw new Error("Invalid rule")
    for (const matcher of matchers) {
      if (matcher.type === "all") continue
      if (matcher.type !== "literal" || matcher.field !== "to" || typeof matcher.value !== "string")
        throw new Error("Invalid matcher")
      const address = matcher.value.toLowerCase()
      if (
        routes.has(address) ||
        rule.enabled !== true ||
        matchers.length !== 1 ||
        !Array.isArray(actions) ||
        actions.length !== 1 ||
        !isObject(actions[0]) ||
        actions[0].type !== "worker" ||
        !isStringList(actions[0].value) ||
        actions[0].value.length !== 1 ||
        actions[0].value[0] !== worker
      )
        routes.set(address, "conflict")
      else routes.set(address, rule)
    }
  }
  return { routes, duplicates }
}

interface Provenance {
  account_id: string
  zone_id: string
  worker: string
  operation: string
  rule_id: string | null
  snapshot: string | null
  stale: number
}

function ruleId(rule: Record<string, unknown>) {
  const id = rule.id ?? rule.tag
  if (rule.tag !== undefined && rule.tag !== id) return null
  return isCloudflareId(id) ? id : null
}

// Preserve every provider field including timestamps, ignoring only JSON key order.
export function snapshot(rule: Record<string, unknown>) {
  return JSON.stringify(rule, (_key, value: unknown) =>
    isObject(value)
      ? Object.fromEntries(
          Object.keys(value)
            .toSorted()
            .map((key) => [key, value[key]]),
        )
      : value,
  )
}

function matches(record: Partial<Provenance>, rule: unknown) {
  return (
    isObject(rule) &&
    !!record.rule_id &&
    ruleId(rule) === record.rule_id &&
    snapshot(rule) === record.snapshot
  )
}

type RoutingService = ReturnType<typeof cloudflare>
export async function createWorkerRule(
  service: RoutingService,
  path: string,
  rules: Record<string, unknown>[],
  address: string,
  worker: string,
  operation: string,
) {
  const name = "OwnMX " + operation
  const created = await service.post(path + "/rules", {
    name,
    enabled: true,
    matchers: [{ type: "literal", field: "to", value: address }],
    actions: [{ type: "worker", value: [worker] }],
  })
  if (
    !isObject(created) ||
    created.name !== name ||
    indexRoutes([created], worker).routes.get(address) !== created
  )
    throw new Error("Unexpected rule")
  const id = ruleId(created)
  if (
    !id ||
    (created.source !== undefined && created.source !== "api") ||
    rules.some((rule) => rule.id === id || rule.tag === id)
  )
    throw new Error("Unconfirmed rule identity")
  return { rule_id: id, snapshot: snapshot(created) }
}

export async function removeWorkerRule(
  service: RoutingService,
  path: string,
  record: { rule_id: string; snapshot: string | null },
) {
  // Re-read the exact provider ID immediately before deletion. Cloudflare
  // does not expose a conditional delete for Email Routing rules.
  const target = path + "/rules/" + record.rule_id
  const current = await service.get(target)
  if (!matches(record, current)) return false
  const deleted = await service.remove(target)
  if (!isObject(deleted) || ruleId(deleted) !== record.rule_id)
    throw new Error("Unconfirmed deletion")
  return true
}

async function domainAliases(env: Env, domain: string) {
  const { results } = await env.DB.prepare(
    `SELECT a.address, a.destinations, a.enabled, r.account_id, r.zone_id, r.worker, r.rule_id, r.snapshot
     FROM effective_aliases a LEFT JOIN route_ownership r ON a.address = r.address
     WHERE lower(substr(a.address,instr(a.address,'@')+1)) = ? ORDER BY a.address`,
  )
    .bind(domain)
    .all<{ address: string; destinations: string; enabled: number } & Partial<Provenance>>()
  return results
}

export async function cloudflareRoute(
  request: Request,
  env: Env,
  token: string,
  scopes: string[],
  setupLease?: string,
): Promise<Response> {
  const url = new URL(request.url)
  const write = request.method !== "GET"
  if (write && request.method !== "POST" && request.method !== "DELETE")
    return error("Use GET, POST or DELETE.", 405)
  if (write && request.headers.get("Origin") !== url.origin) return error("Invalid origin.", 403)
  const permission = scopes.includes("email-routing-rule.write")
  if (
    !token ||
    !readScopes.every((s) => scopes.includes(s)) ||
    !scopes.includes("email-routing-address.read") ||
    (write && !permission)
  )
    return error("Reconnect Cloudflare with the required routing permissions.", 403)
  const account = env.CF_ACCOUNT_ID
  const worker = workerName(url.hostname)
  if (!worker || !isCloudflareId(account))
    return error("Use the workers.dev URL and configure CF_ACCOUNT_ID.", 400)
  const address = url.searchParams.get("address")?.toLowerCase() ?? ""
  const forget = request.method === "POST" && url.searchParams.get("action") === "forget"
  const batch = !write && url.searchParams.has("domain")
  const domain = batch
    ? (url.searchParams.get("domain")?.toLowerCase() ?? "")
    : address.slice(address.indexOf("@") + 1)
  if (
    url.searchParams.size !== (forget ? 2 : 1) ||
    (batch ? !domains(env).includes(domain) : !managed(env, address))
  )
    return error("Select one managed alias.", 400)

  try {
    if (write) {
      const setup = await env.DB.prepare("SELECT lease FROM mail_setups WHERE address=?")
        .bind(address)
        .first<{ lease: string }>()
      if (setup && (!setupLease || setup.lease !== setupLease))
        return error("Use Disconnect email in Domains for the first route.", 409)
    }
    const alias = batch ? null : await lookup(env, address)
    if (!batch && !alias) return error("Alias not found.", 404)
    const destinations = alias ? readDestinations(alias) : []
    if (destinations.some((d) => managed(env, d))) return error("Check forwarding loops.", 409)

    const service = cloudflare(token)
    const { get, list, findZone, verifiedInboxes } = service
    // Routing subdomains can have named rules on a parent zone. Inspect only
    // the nearest visible zone, never falling through an ambiguous response.
    let candidate = domain
    let zone = await findZone(account, candidate)
    if (!write) {
      for (let depth = 0; zone === null && depth < 4; depth++) {
        candidate = candidate.slice(candidate.indexOf(".") + 1)
        if (!candidate.includes(".")) break
        // oxlint-disable-next-line no-await-in-loop -- Stop at the first visible parent.
        zone = await findZone(account, candidate)
      }
    }
    if (!zone)
      return error("No matching Cloudflare zone. Configure subdomain routes manually.", 409)

    const { path, id: zoneId } = zone
    const [settings, inboxes, rules, record, aliases] = await Promise.all([
      get(path),
      verifiedInboxes(account),
      list(path + "/rules"),
      batch
        ? null
        : env.DB.prepare(
            "SELECT *, created_at <= unixepoch()-60 AS stale FROM route_ownership WHERE address=?",
          )
            .bind(address)
            .first<Provenance>(),
      batch ? domainAliases(env, domain) : null,
    ])
    const routing = ready(zone.active, settings)
    const direct = candidate === domain
    const { routes, duplicates } = indexRoutes(rules, worker)
    function inspect(name: string, targets: string[], saved?: Partial<Provenance> | null) {
      const verified = targets.every((d) => inboxes.has(d.toLowerCase()))
      const match = routes.get(name) ?? "missing"
      const route = typeof match === "string" ? match : "connected"
      const sameScope =
        direct &&
        !!saved &&
        saved.account_id === account &&
        saved.zone_id === zoneId &&
        saved.worker === worker
      const unchanged =
        sameScope && !!saved.rule_id && !duplicates.has(saved.rule_id) && matches(saved, match)
      const ownership = saved
        ? unchanged
          ? "managed"
          : "changed"
        : route === "connected"
          ? "external"
          : route === "missing"
            ? "empty"
            : "conflict"
      return { verified, route, sameScope, unchanged, ownership }
    }
    if (aliases) {
      const selected = new Set(domains(env))
      const checks = aliases.map((row) => {
        const targets = readDestinations(row)
        const { verified, route, ownership } = inspect(
          row.address,
          targets,
          typeof row.account_id === "string" ? row : null,
        )
        return {
          address: row.address,
          enabled: !!row.enabled,
          verified,
          route,
          ownership,
          loop: targets.some((d) => selected.has(d.slice(d.indexOf("@") + 1).toLowerCase())),
        }
      })
      return json({ domain, routing, ...(direct ? {} : { parentZone: candidate }), checks })
    }
    if (!alias) return error("Alias not found.", 404)
    const { verified, route, sameScope, unchanged } = inspect(address, destinations, record)
    const allowed = direct && permission
    const base = { routing, verified, ...(direct ? {} : { parentZone: candidate }) }
    const empty = {
      ...base,
      route: "missing",
      ownership: "empty",
      canCreate: allowed && !!alias.enabled && routing && verified,
      canDisconnect: false,
      canForget: false,
    }
    const untracked =
      route === "missing"
        ? empty
        : {
            ...base,
            route,
            ownership: route === "connected" ? "external" : "conflict",
            canCreate: false,
            canDisconnect: false,
            canForget: false,
          }
    const connected = {
      ...base,
      route: "connected",
      ownership: "managed",
      canCreate: false,
      canDisconnect: allowed,
      canForget: false,
    }
    const releasable = sameScope && !!record && (!!record.rule_id || !!record.stale)
    const changed = {
      ...base,
      route,
      ownership: "changed",
      canCreate: false,
      canDisconnect: false,
      canForget: releasable && permission,
      canAuthorizeForget: releasable && !permission,
    }
    if (!write) return json(record ? (unchanged ? connected : changed) : untracked)

    if (forget || request.method === "DELETE") {
      if (!record || (forget ? unchanged || !changed.canForget : !unchanged))
        return error(
          "Refresh and check ownership. Only an unchanged OwnMX rule can be removed.",
          409,
        )
      if (!forget && record.rule_id) {
        if (
          !(await removeWorkerRule(service, path, {
            rule_id: record.rule_id,
            snapshot: record.snapshot,
          }))
        )
          return error("The rule changed. Refresh and check it.", 409)
      }
      const removed = await env.DB.prepare(
        "DELETE FROM route_ownership WHERE address=? AND operation=? AND rule_id IS ?",
      )
        .bind(address, record.operation, record.rule_id)
        .run()
      if (!removed.meta.changes) return error("The connection changed. Refresh and try again.", 409)
      return json(forget ? untracked : empty)
    }
    if (record || !untracked.canCreate)
      return error("Check the alias, inbox verification and existing routes.", 409)
    const operation = crypto.randomUUID()
    const reserved = await env.DB.prepare(
      `INSERT INTO route_ownership(address,account_id,zone_id,worker,operation)
       SELECT address,?,?,?,? FROM aliases WHERE address=? AND enabled=1 AND destinations=?
       AND (expires_at IS NULL OR expires_at > unixepoch())
       ON CONFLICT DO NOTHING`,
    )
      .bind(account, zone.id, worker, operation, address, alias.destinations)
      .run()
    if (!reserved.meta.changes) return error("The alias changed. Refresh and try again.", 409)
    const created = await createWorkerRule(service, path, rules, address, worker, operation)
    const saved = await env.DB.prepare(
      "UPDATE route_ownership SET rule_id=?, snapshot=? WHERE address=? AND operation=? AND rule_id IS NULL",
    )
      .bind(created.rule_id, created.snapshot, address, operation)
      .run()
    if (!saved.meta.changes) throw new Error("Unconfirmed ownership")
    return json(connected, 201)
  } catch {
    return error("Could not confirm Cloudflare routing. Check permissions and refresh.", 502)
  }
}
