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

function routeState(rules: Record<string, unknown>[], address: string, worker: string) {
  let found: Record<string, unknown> | undefined
  for (const rule of rules) {
    const { matchers, actions } = rule
    if (!Array.isArray(matchers) || !matchers.length || !matchers.every(isObject))
      throw new Error("Invalid rule")
    for (const matcher of matchers) {
      if (matcher.type === "all") continue
      if (matcher.type !== "literal" || matcher.field !== "to" || typeof matcher.value !== "string")
        throw new Error("Invalid matcher")
      if (matcher.value.toLowerCase() !== address) continue
      if (
        found ||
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
        return "conflict"
      found = rule
    }
  }
  return found ?? "missing"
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

function matches(record: Provenance, rule: unknown) {
  return (
    isObject(rule) &&
    !!record.rule_id &&
    ruleId(rule) === record.rule_id &&
    snapshot(rule) === record.snapshot
  )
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
  if (url.searchParams.size !== (forget ? 2 : 1) || !managed(env, address))
    return error("Select one managed alias.", 400)

  try {
    if (write) {
      const setup = await env.DB.prepare("SELECT lease FROM mail_setups WHERE address=?")
        .bind(address)
        .first<{ lease: string }>()
      if (setup && (!setupLease || setup.lease !== setupLease))
        return error("Use Disconnect email in Domains for the first route.", 409)
    }
    const alias = await lookup(env, address)
    if (!alias) return error("Alias not found.", 404)
    const destinations = readDestinations(alias)
    if (destinations.some((d) => managed(env, d))) return error("Check forwarding loops.", 409)

    const domain = address.slice(address.indexOf("@") + 1)
    const { get, post, remove, list, findZone, verifiedInboxes } = cloudflare(token)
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

    const { path } = zone
    const [settings, inboxes, rules, record] = await Promise.all([
      get(path),
      verifiedInboxes(account),
      list(path + "/rules"),
      env.DB.prepare(
        "SELECT *, created_at <= unixepoch()-60 AS stale FROM route_ownership WHERE address=?",
      )
        .bind(address)
        .first<Provenance>(),
    ])
    const routing = ready(zone.active, settings)
    const verified = destinations.every((d) => inboxes.has(d.toLowerCase()))
    const match = routeState(rules, address, worker)
    const route = typeof match === "string" ? match : "connected"
    const direct = candidate === domain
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
    const sameScope =
      direct &&
      record?.account_id === account &&
      record.zone_id === zone.id &&
      record.worker === worker
    const unchanged =
      sameScope &&
      matches(record, match) &&
      !rules.some(
        (rule) => rule !== match && (rule.id === record.rule_id || rule.tag === record.rule_id),
      )
    const releasable = sameScope && (!!record.rule_id || !!record.stale)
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
        // Re-read the exact provider ID immediately before deletion. Cloudflare
        // does not expose a conditional delete for Email Routing rules.
        const target = path + "/rules/" + record.rule_id
        const current = await get(target)
        if (!matches(record, current)) return error("The rule changed. Refresh and check it.", 409)
        const deleted = await remove(target)
        if (!isObject(deleted) || ruleId(deleted) !== record.rule_id)
          throw new Error("Unconfirmed deletion")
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
       ON CONFLICT DO NOTHING`,
    )
      .bind(account, zone.id, worker, operation, address, alias.destinations)
      .run()
    if (!reserved.meta.changes) return error("The alias changed. Refresh and try again.", 409)
    const name = "OwnMX " + operation
    const created = await post(path + "/rules", {
      name,
      enabled: true,
      matchers: [{ type: "literal", field: "to", value: address }],
      actions: [{ type: "worker", value: [worker] }],
    })
    if (
      !isObject(created) ||
      created.name !== name ||
      routeState([created], address, worker) !== created
    )
      throw new Error("Unexpected rule")
    const id = ruleId(created)
    if (
      !id ||
      (created.source !== undefined && created.source !== "api") ||
      rules.some((rule) => rule.id === id || rule.tag === id)
    )
      throw new Error("Unconfirmed rule identity")
    const saved = await env.DB.prepare(
      "UPDATE route_ownership SET rule_id=?, snapshot=? WHERE address=? AND operation=? AND rule_id IS NULL",
    )
      .bind(id, snapshot(created), address, operation)
      .run()
    if (!saved.meta.changes) throw new Error("Unconfirmed ownership")
    return json(connected, 201)
  } catch {
    return error("Could not confirm Cloudflare routing. Check permissions and refresh.", 502)
  }
}
