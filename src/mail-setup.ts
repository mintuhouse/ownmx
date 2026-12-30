import { validAddress, validDomain } from "./address.ts"
import { mailSetupAccess } from "./cloudflare-auth.ts"
import { cloudflare, isCloudflareId, workerName } from "./cloudflare-client.ts"
import { withDomains } from "./cloudflare-domains.ts"
import {
  cloudflareRoute,
  snapshot,
  createWorkerRule,
  removeWorkerRule,
} from "./cloudflare-route.ts"
import { domains, managed, type Env } from "./core.ts"
import { publicDns } from "./dns-check.ts"
import { error, json, jsonValue } from "./http.ts"
import { isObject } from "./json.ts"
import { record, type Context } from "./journal.ts"
import { mailInventory, reportingPolicy } from "./mail-inventory.ts"

interface Setup {
  domain: string
  address: string
  destination: string
  account_id: string
  zone_id: string
  worker: string
  operation: string
  status: "pending" | "active" | "review" | "disconnecting"
  lease: string
  reports: number
  report_route: string
  report_started: number
  dmarc: string
  sending: string
  routing: string
  sender: string
  settings: string
  catchall: string
}

type Service = ReturnType<typeof cloudflare>
const invalidSetup = () => error("Choose one domain, an alias and a verified external inbox.")
const conflict = (message: string) => error(message, 409)
const external =
  "Mail settings exist, changed or could not be verified. Review Cloudflare before continuing."

// Advisory checks for the owner only. The disconnect path still takes a
// lease, compares provider snapshots and checks dependencies in the write.
const checks = [
  "missing_alias",
  "paused",
  "destination",
  "provider",
  "sending",
  "expiry",
  "extra_aliases",
  "rules",
  "manual_reports",
  "report_ownership",
] as const

export async function setupList(env: Env) {
  if (!env.CF_ACCOUNT_ID) return []
  type Summary = Pick<Setup, "domain" | "address" | "status" | "reports"> &
    Record<(typeof checks)[number], number | null>
  const imported = env.importedDomains && new Set(env.importedDomains)
  const { results } = await env.DB.prepare(
    `SELECT s.domain,s.address,s.status,s.reports,
       a.address IS NULL AS missing_alias, a.enabled=0 AS paused,
       a.destinations<>json_array(s.destination) AS destination,
       a.address IS NOT NULL AND a.provider IS NOT 'cloudflare' AS provider,
       a.send_api OR a.send_smtp OR a.secret IS NOT NULL AS sending,
       a.expires_at IS NOT NULL AS expiry,
       totals.n>(a.address IS NOT NULL) AS extra_aliases,
       EXISTS (SELECT 1 FROM inbound_rules WHERE domain=s.domain) AS rules,
       s.reports=0 AND c.domain IS NOT NULL AS manual_reports,
       s.reports=1 AND c.generation IS NOT s.operation AS report_ownership
     FROM mail_setups s
     LEFT JOIN aliases a ON a.address=s.address
     LEFT JOIN dmarc_collectors c ON c.domain=s.domain
     LEFT JOIN (SELECT lower(substr(address,instr(address,'@')+1)) AS domain,count(*) AS n
       FROM aliases GROUP BY domain) totals ON totals.domain=s.domain
     WHERE s.account_id=? ORDER BY s.domain`,
  )
    .bind(env.CF_ACCOUNT_ID.toLowerCase())
    .all<Summary>()
  return results.map((row) => {
    const { domain, address, status, reports } = row
    const disconnectBlockers: string[] = checks.filter((key) => row[key])
    if (imported && !imported.has(domain)) disconnectBlockers.push("configured")
    const item: Pick<Setup, "domain" | "address" | "status"> & {
      reports?: true
      disconnectBlockers?: string[]
    } = { domain, address, status }
    if (reports) item.reports = true
    if (disconnectBlockers.length) item.disconnectBlockers = disconnectBlockers
    return item
  })
}

function identity(item: unknown, domain: string) {
  if (!isObject(item) || item.name !== domain || item.enabled !== true)
    throw new Error("Unconfirmed identity")
  const id = item.id ?? item.tag
  if (!isCloudflareId(id) || (item.tag !== undefined && item.tag !== id))
    throw new Error("Missing identity")
  return id
}

function settingsSnapshot(item: unknown, domain: string) {
  identity(item, domain)
  if (!isObject(item)) throw new Error("Missing settings")
  // Routing sync and rule changes update these three service fields independently.
  // All configuration, creation, rule and DNS metadata must still match.
  return snapshot({ ...item, status: null, synced: null, modified: null })
}

// Sending can share the dormant routing domain's original creation time.
// In that case require the exact shared timestamp and a fresh modification.
function newlyEnabled(
  sender: Record<string, unknown>,
  settings: Record<string, unknown>,
  started: number,
) {
  const fresh = (value: unknown) =>
    typeof value === "string" &&
    Date.parse(value) >= started - 1000 &&
    Date.parse(value) <= Date.now() + 1000
  return (
    fresh(sender.created) ||
    (typeof sender.created === "string" &&
      Number.isFinite(Date.parse(sender.created)) &&
      sender.created === settings.created &&
      fresh(sender.modified))
  )
}

function provider(api: Service, zone: string, domain: string) {
  const root = "zones/" + zone
  const routing = root + "/email/routing"
  const senders = root + "/email/sending/subdomains"
  const dns = root + "/dns_records"
  const inventory = async (created?: { group: "sending" | "routing"; since: number }) =>
    mailInventory(domain, await api.list(dns), created)

  async function verifiedSender(id: string) {
    const result = await api.get(senders + "/" + id + "/dns/status")
    return (
      isObject(result) &&
      result.status === "ready" &&
      (result.errors === undefined || (Array.isArray(result.errors) && result.errors.length === 0))
    )
  }

  async function inspect(setup?: Setup) {
    const [records, settings, send, rules, fallback] = await Promise.all([
      inventory(),
      api.get(routing),
      api.list(senders),
      api.list(routing + "/rules"),
      api.get(routing + "/rules/catch_all"),
    ])
    if (
      records.dmarc !== (setup?.dmarc ?? "") ||
      records.routing !== (setup?.routing ?? "") ||
      records.sending !== (setup?.sending ?? "")
    )
      throw new Error("Unowned DNS")
    if (
      !isObject(settings) ||
      (setup?.settings
        ? settingsSnapshot(settings, domain) !==
          settingsSnapshot(JSON.parse(setup.settings), domain)
        : settings.enabled !== false ||
          settings.status !== "unconfigured" ||
          settings.name !== domain)
    )
      throw new Error("Unowned routing")
    if (
      !isObject(fallback) ||
      fallback.enabled !== false ||
      !Array.isArray(fallback.matchers) ||
      fallback.matchers.length !== 1 ||
      !isObject(fallback.matchers[0]) ||
      fallback.matchers[0].type !== "all" ||
      (setup && snapshot(fallback) !== setup.catchall)
    )
      throw new Error("Catch-all changed")
    // The rules endpoint can include the separately inspected disabled catch-all.
    // Exclude at most one exact copy. All other rules still block setup.
    const catchall = snapshot(fallback)
    const index = rules.findIndex((rule) => snapshot(rule) === catchall)
    if (index >= 0) rules.splice(index, 1)
    // Only set aside a collector rule whose exact snapshot we journaled on
    // creation. An unknown or changed rule always blocks the operation.
    let reportId = ""
    if (setup?.report_route) {
      const reportIndex = rules.findIndex((rule) => snapshot(rule) === setup.report_route)
      const rule = rules[reportIndex]
      const id = rule?.id ?? rule?.tag
      if (
        !setup.reports ||
        !isCloudflareId(id) ||
        id === fallback.id ||
        id === fallback.tag ||
        rules.some((other, i) => i !== reportIndex && (other.id === id || other.tag === id))
      )
        throw new Error("Report route changed")
      reportId = id
      rules.splice(reportIndex, 1)
    }
    const sender = send[0]
    if (
      setup?.sender
        ? send.length !== 1 || !sender || snapshot(sender) !== setup.sender
        : send.length !== 0
    )
      throw new Error("Unowned sender")
    return {
      rules,
      reportId,
      records,
      settings,
      catchall,
      senderId: sender ? identity(sender, domain) : "",
    }
  }
  return { inspect, routing, senders, dns, inventory, verifiedSender }
}

// Public lookups alone can never prove ownership. Only report a match after
// comparing the fresh zone inventory against the journal from this Worker.
export async function dnsOwnership(env: Env, domain: string, token: string) {
  const account = env.CF_ACCOUNT_ID?.toLowerCase()
  if (!account || !env.importedDomains?.includes(domain)) return undefined
  const row = await env.DB.prepare("SELECT * FROM mail_setups WHERE domain=? AND account_id=?")
    .bind(domain, account)
    .first<Setup>()
  if (!row) return undefined
  if (!env.CF_ADMIN_ORIGIN || !new URL(env.CF_ADMIN_ORIGIN).hostname.startsWith(row.worker + "."))
    return "Unknown"
  try {
    const api = cloudflare(token)
    const zone = await api.findZone(account, domain)
    if (!zone?.active || !zone.full || zone.id !== row.zone_id) return "Unknown"
    const records = await provider(api, zone.id, domain).inventory()
    if (
      records.routing !== row.routing ||
      records.dmarc !== row.dmarc ||
      records.sending !== row.sending
    )
      return "Changed"
    return row.routing && row.dmarc && row.sending ? "Managed by OwnMX" : "Unknown"
  } catch {
    return "Unknown"
  }
}

async function reserve(
  env: Env,
  api: Service,
  zone: string,
  account: string,
  worker: string,
  domain: string,
  address: string,
  destination: string,
  lease: string,
  reports: boolean,
) {
  const [report, inboxes, view] = await Promise.all([
    publicDns(domain),
    api.verifiedInboxes(account),
    provider(api, zone, domain).inspect(),
  ])
  if (
    !inboxes.has(destination) ||
    view.rules.length ||
    [report.mx, report.spf, report.dmarc, report.bounceMx, report.bounceSpf, report.dkim].some(
      (item) => item !== "missing",
    )
  )
    return false
  const result = await env.DB.prepare(
    `INSERT INTO mail_setups(domain,account_id,zone_id,worker,address,destination,operation,status,lease,expires,catchall,reports)
     SELECT ?,?,?,?,?,?,?,'pending',?,unixepoch()+120,?,?
     WHERE NOT EXISTS (SELECT 1 FROM connected_domains WHERE domain IN (?,?))
     AND NOT EXISTS (SELECT 1 FROM dmarc_collectors WHERE domain=?)
     AND NOT EXISTS (SELECT 1 FROM inbound_rules WHERE domain=?)
     AND NOT EXISTS (SELECT 1 FROM aliases WHERE substr(address,instr(address,'@')+1)=?)
     AND NOT EXISTS (SELECT 1 FROM aliases,json_each(aliases.destinations) AS d WHERE lower(substr(d.value,instr(d.value,'@')+1))=?)`,
  )
    .bind(
      domain,
      account,
      zone,
      worker,
      address,
      destination,
      crypto.randomUUID(),
      lease,
      view.catchall,
      Number(reports),
      domain,
      destination.split("@")[1] ?? "",
      domain,
      domain,
      domain,
      domain,
    )
    .run()
  return !!result.meta.changes
}

// Only the original alias, with its original privileges and no dependent
// local rules, may be automatically removed. A lease serializes retries.
async function execute(
  request: Request,
  env: Env,
  token: string,
  scopes: string[],
  api: Service,
  row: Setup,
  remove: boolean,
  ctx: Context | undefined,
) {
  const { domain, address, zone_id: zone, lease } = row
  const { inspect, routing, senders, dns, inventory, verifiedSender } = provider(api, zone, domain)
  const result = () =>
    json({ domain, address, status: row.status, ...(row.reports ? { reports: true } : {}) })
  // Enabling or disabling routing touches the shared sender timestamp.
  // Only rebase that field immediately after our own confirmed routing write.
  async function routingChanged(started: number) {
    if (!row.sender) return
    const send = await api.list(senders)
    const sender = send[0]
    const previous: unknown = JSON.parse(row.sender)
    if (send.length !== 1 || !sender || !isObject(previous)) throw new Error("Sender changed")
    if (snapshot(sender) === row.sender) return
    if (
      typeof sender.modified !== "string" ||
      !(
        Date.parse(sender.modified) >= started - 1000 &&
        Date.parse(sender.modified) <= Date.now() + 1000
      ) ||
      snapshot({ ...sender, modified: previous.modified }) !== row.sender
    )
      throw new Error("Sender changed")
    row.sender = snapshot(sender)
  }
  async function save() {
    const written = await env.DB.prepare(
      `UPDATE mail_setups SET status=?,dmarc=?,routing=?,sending=?,sender=?,settings=?,report_route=?,report_started=?
       WHERE domain=? AND lease=? AND expires>unixepoch()`,
    )
      .bind(
        row.status,
        row.dmarc,
        row.routing,
        row.sending,
        row.sender,
        row.settings,
        row.report_route,
        row.report_started,
        domain,
        lease,
      )
      .run()
    if (!written.meta.changes) throw new Error("Lease expired")
  }
  const routeUrl = new URL("/api/cloudflare/route", request.url)
  routeUrl.searchParams.set("address", address)
  async function route(method: "POST" | "DELETE") {
    const response = await cloudflareRoute(
      new Request(routeUrl, { method, headers: { Origin: routeUrl.origin } }),
      env,
      token,
      scopes,
      lease,
    )
    if (!response.ok) throw new Error("Route not confirmed")
  }

  try {
    if (!remove && !(await api.verifiedInboxes(row.account_id)).has(row.destination))
      throw new Error("Inbox verification changed")
    if (
      row.reports &&
      !(await env.DB.prepare("SELECT 1 FROM dmarc_collectors WHERE domain=? AND generation=?")
        .bind(domain, row.operation)
        .first())
    )
      throw new Error("Collector changed")
    // An unconfirmed POST may still appear in Cloudflare's rule list.
    if (row.report_started > Math.floor(Date.now() / 1000) - 60)
      throw new Error("Wait for report route")
    let view = await inspect(row)
    // A failed route POST can leave a reservation. Only clear it after the
    // in-flight window and a fresh, complete list proving no rule exists.
    if (!view.rules.length) {
      await env.DB.prepare(`DELETE FROM route_ownership WHERE address=? AND zone_id=? AND account_id=?
        AND worker=? AND rule_id IS NULL AND created_at<=unixepoch()-60`)
        .bind(address, zone, row.account_id, row.worker)
        .run()
    }
    const owned = await env.DB.prepare(
      "SELECT rule_id,snapshot,account_id,zone_id,worker FROM route_ownership WHERE address=?",
    )
      .bind(address)
      .first<{
        rule_id: string | null
        snapshot: string | null
        account_id: string
        zone_id: string
        worker: string
      }>()
    if (
      owned
        ? !owned.rule_id ||
          owned.account_id !== row.account_id ||
          owned.zone_id !== zone ||
          owned.worker !== row.worker ||
          view.rules.length !== 1 ||
          !view.rules[0] ||
          snapshot(view.rules[0]) !== owned.snapshot
        : view.rules.length !== 0
    )
      throw new Error("External rule")

    if (remove) {
      async function safeToRemove(check: typeof view) {
        if (
          (row.routing && check.settings.status !== "ready") ||
          (row.sending && !(await verifiedSender(check.senderId)))
        )
          throw new Error("Service is not locked and ready")
      }
      await safeToRemove(view)
      const locked = await env.DB.prepare(
        `UPDATE mail_setups SET status='disconnecting' WHERE domain=? AND lease=?
         AND EXISTS (SELECT 1 FROM aliases WHERE address=? AND destinations=json_array(?) AND enabled=1
          AND expires_at IS NULL AND provider='cloudflare' AND send_api=0 AND send_smtp=0 AND secret IS NULL)
         AND NOT EXISTS (SELECT 1 FROM aliases WHERE address<>? AND substr(address,instr(address,'@')+1)=?)
         AND NOT EXISTS (SELECT 1 FROM inbound_rules WHERE domain=?)
         AND NOT EXISTS (SELECT 1 FROM dmarc_collectors WHERE domain=? AND (mail_setups.reports=0 OR generation<>mail_setups.operation))`,
      )
        .bind(domain, lease, address, row.destination, address, domain, domain, domain)
        .run()
      if (!locked.meta.changes)
        return conflict(
          "Restore the original alias and remove additional aliases, rules and any manually enabled DMARC collector first.",
        )
      row.status = "disconnecting"
      if (view.reportId) {
        if (
          !(await removeWorkerRule(api, routing, {
            rule_id: view.reportId,
            snapshot: row.report_route,
          }))
        )
          throw new Error("Report route changed")
        row.report_route = ""
        await save()
      }
      if (owned) await route("DELETE")
      async function clean() {
        const current = await inspect(row)
        await safeToRemove(current)
        if (current.rules.length) throw new Error("Another route exists")
        return current
      }
      if (row.routing) {
        await clean()
        const started = Date.now()
        const disabled = await api.remove(routing + "/dns", {})
        if (!isObject(disabled) || disabled.name !== domain || disabled.enabled !== false)
          throw new Error("Routing removal unconfirmed")
        await routingChanged(started)
        row.settings = row.routing = ""
        await save()
      }
      if (row.sending) {
        const current = await clean()
        await api.remove(senders + "/" + current.senderId)
        row.sender = row.sending = ""
        await save()
      }
      if (row.dmarc) {
        const current = await clean()
        const target = dns + "/" + current.records.dmarcId
        const before = await api.get(target)
        if (!isObject(before) || snapshot(before) !== row.dmarc) throw new Error("DMARC changed")
        const removed = await api.remove(target)
        if (!isObject(removed) || removed.id !== current.records.dmarcId)
          throw new Error("DMARC removal unconfirmed")
        row.dmarc = ""
        await save()
      }
      await clean()
      const deleted = await env.DB.prepare(
        "DELETE FROM mail_setups WHERE domain=? AND lease=? AND status='disconnecting'",
      )
        .bind(domain, lease)
        .run()
      if (!deleted.meta.changes) throw new Error("Cleanup interrupted")
      await record(env, ctx, address, "deleted")
      return json({ domain, status: "disconnected" })
    }

    if (!row.dmarc) {
      const comment = "OwnMX " + row.operation
      const policy = row.reports ? reportingPolicy(domain) : "v=DMARC1; p=reject;"
      const created = await api.post(dns, {
        name: "_dmarc." + domain,
        type: "TXT",
        content: '"' + policy + '"',
        ttl: 1,
        comment,
      })
      if (
        !isObject(created) ||
        created.comment !== comment ||
        (created.content !== policy && created.content !== '"' + policy + '"') ||
        !mailInventory(domain, [created]).dmarc
      )
        throw new Error("DMARC not confirmed")
      row.dmarc = snapshot(created)
      // Give the DNS list time to reflect this write before the next step.
      row.status = "pending"
      await save()
      return result()
    }
    if (!row.sending) {
      if (view.rules.length) throw new Error("Route appeared")
      const started = Date.now()
      const created = await api.post(senders, { name: domain })
      if (
        !isObject(created) ||
        !newlyEnabled(created, view.settings, started) ||
        created.return_path_domain !== "cf-bounce." + domain ||
        created.dkim_selector !== "cf-bounce"
      )
        throw new Error("Unconfirmed new sending domain")
      identity(created, domain)
      const records = await inventory({ group: "sending", since: started })
      if (!records.sending || records.routing || records.dmarc !== row.dmarc)
        throw new Error("Sending not confirmed")
      row.sender = snapshot(created)
      row.sending = records.sending
      // Resume in a new request with a fresh inventory and subrequest budget.
      row.status = "pending"
      await save()
      return result()
    }
    if (!row.routing) {
      if (view.rules.length) throw new Error("Route appeared")
      const started = Date.now()
      const created = await api.post(routing + "/dns", {})
      const settings = settingsSnapshot(created, domain)
      const records = await inventory({ group: "routing", since: started })
      if (!records.routing || records.sending !== row.sending || records.dmarc !== row.dmarc)
        throw new Error("Routing not confirmed")
      row.settings = settings
      row.routing = records.routing
      await routingChanged(started)
      await save()
      view = await inspect(row)
    }
    const ready = await verifiedSender(view.senderId)
    row.status = "pending"
    if (view.settings.status === "ready") {
      if (!owned) await route("POST")
      // Use a fresh inventory after the first route exists. Never claim an
      // existing report rule, even one pointing to this exact Worker.
      if (row.reports && !row.report_route && owned) {
        row.report_started = Math.floor(Date.now() / 1000)
        await save()
        const created = await createWorkerRule(
          api,
          routing,
          view.rules,
          "dmarc-reports@" + domain,
          row.worker,
          crypto.randomUUID(),
        )
        row.report_route = created.snapshot
        row.report_started = 0
      }
      if (ready && (!row.reports || row.report_route)) row.status = "active"
    }
    await save()
    return result()
  } catch {
    if (row.status !== "disconnecting") {
      row.status = "review"
      await env.DB.prepare("UPDATE mail_setups SET status='review' WHERE domain=? AND lease=?")
        .bind(domain, lease)
        .run()
    }
    return result()
  } finally {
    await env.DB.prepare("UPDATE mail_setups SET lease='',expires=0 WHERE domain=? AND lease=?")
      .bind(domain, lease)
      .run()
  }
}

export async function mailSetup(
  request: Request,
  env: Env,
  token: string,
  scopes: string[],
  ctx?: Context,
) {
  const url = new URL(request.url)
  const remove = request.method === "DELETE"
  if (!remove && request.method !== "POST") return error("Use POST or DELETE.", 405)
  if (!token || !mailSetupAccess(scopes) || request.headers.get("Origin") !== url.origin)
    return error("Sign in with email setup permissions.", 403)
  const worker = workerName(url.hostname)
  const account = env.CF_ACCOUNT_ID?.toLowerCase()
  if (!worker || !isCloudflareId(account))
    return conflict("Use your configured workers.dev origin.")
  if (url.search || request.headers.get("Content-Type")?.split(";")[0] !== "application/json")
    return invalidSetup()
  const input = await jsonValue(request, 2048)
  if (!isObject(input) || typeof input.domain !== "string" || !validDomain(input.domain))
    return invalidSetup()
  const domain = input.domain.toLowerCase()
  const reports = input.reports === true
  const fields = Object.keys(input).length
  const start = !remove && fields !== 1
  if (remove && fields !== (reports ? 2 : 1)) return invalidSetup()
  const address = typeof input.address === "string" ? input.address.toLowerCase() : ""
  const destination = typeof input.destination === "string" ? input.destination.toLowerCase() : ""
  if (
    start &&
    (domain.length > 191 ||
      fields !== (reports ? 4 : 3) ||
      (reports && address === "dmarc-reports@" + domain) ||
      !validAddress(address) ||
      !address.endsWith("@" + domain) ||
      !validAddress(destination) ||
      destination.endsWith("@" + domain) ||
      managed(env, destination))
  )
    return invalidSetup()
  if (start ? domains(env).includes(domain) : !env.importedDomains?.includes(domain))
    return conflict("Refresh the domain list.")
  const lease = crypto.randomUUID()
  try {
    const api = cloudflare(token)
    const zone = await api.findZone(account, domain)
    if (!zone?.active || !zone.full) return conflict("Choose an active Cloudflare DNS zone.")
    if (start) {
      if (
        !(await reserve(
          env,
          api,
          zone.id,
          account,
          worker,
          domain,
          address,
          destination,
          lease,
          reports,
        ))
      )
        return conflict(external)
      env = await withDomains(env)
      await record(env, ctx, address, "created")
    } else {
      const claim = await env.DB.prepare(
        `UPDATE mail_setups SET lease=?,expires=unixepoch()+120 WHERE domain=? AND account_id=? AND zone_id=? AND worker=?
         AND expires<=unixepoch() AND (?=1 OR status IN ('review','pending'))
         AND (?=0 OR reports=?)
         AND EXISTS (SELECT 1 FROM aliases WHERE aliases.address=mail_setups.address AND enabled=1
           AND destinations=json_array(mail_setups.destination) AND provider='cloudflare'
           AND expires_at IS NULL AND secret IS NULL AND send_api=0 AND send_smtp=0)`,
      )
        .bind(
          lease,
          domain,
          account,
          zone.id,
          worker,
          Number(remove),
          Number(remove),
          Number(reports),
        )
        .run()
      if (!claim.meta.changes)
        return conflict("Setup is busy or the domain changed. Refresh and try again.")
    }
    const row = await env.DB.prepare("SELECT * FROM mail_setups WHERE domain=? AND lease=?")
      .bind(domain, lease)
      .first<Setup>()
    if (!row) return conflict("Refresh the domain list.")
    return await execute(request, env, token, scopes, api, row, remove, ctx)
  } catch {
    return conflict(external)
  }
}
