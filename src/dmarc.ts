import { domains, digest, managed, type Env } from "./core.ts"
import { error, json, jsonValue } from "./http.ts"
import { isObject } from "./json.ts"
import { reportXml } from "./dmarc-mime.ts"
import { parseAggregate } from "./dmarc-xml.ts"

const prefix = "dmarc-reports@"
const days = 30
const seconds = days * 86400
const invalidSetting = () => error("Select one managed domain and a valid processor setting.")

async function generation(env: Env, domain: string) {
  const row = await env.DB.prepare("SELECT generation FROM dmarc_collectors WHERE domain=?")
    .bind(domain)
    .first<{ generation: string }>()
  return row?.generation
}

export async function collector(env: Env, address: string) {
  const recipient = address.toLowerCase()
  if (!recipient.startsWith(prefix) || !managed(env, recipient)) return undefined
  const domain = recipient.slice(prefix.length)
  const id = await generation(env, domain)
  return id ? { domain, id } : undefined
}

export async function collectorImpact(env: Env, domain: string) {
  // Disabling cascades to every stored summary, including any awaiting expiry.
  const row = await env.DB.prepare(`SELECT
    EXISTS(SELECT 1 FROM mail_setups WHERE domain=c.domain AND reports=1) AS automatic,
    (SELECT count(*) FROM dmarc_reports WHERE generation=c.generation) AS reports
    FROM dmarc_collectors c WHERE c.domain=?`)
    .bind(domain)
    .first<{ automatic: number; reports: number }>()
  return {
    address: prefix + domain,
    enabled: !!row,
    automatic: !!row?.automatic,
    reports: row?.reports ?? 0,
  }
}

export async function ingest(
  env: Env,
  target: { domain: string; id: string },
  raw?: ReadableStream<Uint8Array>,
) {
  if (!raw) return false
  const report = await reportXml(raw)
    .then(parseAggregate)
    .catch(() => null)
  const now = Math.floor(Date.now() / 1000)
  if (
    !report ||
    report.domain !== target.domain ||
    report.end > now + 86400 ||
    report.end <= now - seconds
  )
    return false
  const { reportId, ...summary } = report
  const key = await digest(JSON.stringify([report.reporter.toLowerCase(), reportId]))
  // Cap the entire per-domain response even under forged reports. Recheck
  // generation atomically so a disable/re-enable never resurrects old data.
  const result = await env.DB.prepare(`INSERT INTO dmarc_reports(generation,fingerprint,report)
    SELECT generation,?,? FROM dmarc_collectors WHERE generation=? AND
      (SELECT count(*)<512 AND coalesce(sum(json_array_length(report,'$.rows')),0)+?<=5000
       FROM dmarc_reports WHERE generation=? AND received>unixepoch()-?)
    ON CONFLICT(generation,fingerprint) DO NOTHING`)
    .bind(key, JSON.stringify(summary), target.id, report.rows.length, target.id, seconds)
    .run()
  if (result.meta.changes) return true
  return !!(await env.DB.prepare("SELECT 1 FROM dmarc_reports WHERE generation=? AND fingerprint=?")
    .bind(target.id, key)
    .first())
}

export async function dmarcApi(request: Request, env: Env) {
  const params = new URL(request.url).searchParams
  let domain: string
  if (request.method === "GET") {
    domain = params.get("domain")?.toLowerCase() ?? ""
    if (params.size !== 1 || !domains(env).includes(domain)) return invalidSetting()
  } else if (request.method === "PUT") {
    if (params.size || request.headers.get("Content-Type")?.split(";")[0] !== "application/json")
      return invalidSetting()
    const body = await jsonValue(request, 2048)
    if (
      !isObject(body) ||
      Object.keys(body).length !== 2 ||
      typeof body.domain !== "string" ||
      typeof body.enabled !== "boolean"
    )
      return invalidSetting()
    domain = body.domain.toLowerCase()
    if (!managed(env, prefix + domain)) return invalidSetting()
    if (body.enabled) {
      const changed = await env.DB.prepare(`INSERT INTO dmarc_collectors(domain,generation)
        SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM aliases WHERE address=?)
        AND NOT EXISTS (SELECT 1 FROM mail_setups WHERE domain=? AND status<>'active')
        AND (?=0 OR EXISTS (SELECT 1 FROM connected_domains WHERE domain=? AND account_id=?))
        ON CONFLICT(domain) DO NOTHING`)
        .bind(
          domain,
          crypto.randomUUID(),
          prefix + domain,
          domain,
          Number(env.importedDomains?.includes(domain) ?? false),
          domain,
          env.CF_ACCOUNT_ID?.toLowerCase() ?? "",
        )
        .run()
      if (!changed.meta.changes && !(await generation(env, domain)))
        return error("Check for an existing alias or unfinished domain setup.", 409)
    } else {
      const deletion = await env.DB.prepare("DELETE FROM dmarc_collectors WHERE domain=?")
        .bind(domain)
        .run()
      if (!deletion.meta.changes && (await generation(env, domain)))
        return error(
          "Collection is managed by automatic setup. Review Disconnect email in Setup.",
          409,
        )
    }
  } else return error("Use GET or PUT.", 405)
  const id = await generation(env, domain)
  const { results } = id
    ? await env.DB.prepare(
        "SELECT received, report FROM dmarc_reports WHERE generation=? AND received>unixepoch()-? ORDER BY received DESC, fingerprint",
      )
        .bind(id, seconds)
        .all<{ received: number; report: string }>()
    : { results: [] }
  const reports = results.map(({ received, report }) => {
    const summary: unknown = JSON.parse(report)
    if (!isObject(summary)) throw new Error("Invalid report summary")
    return Object.assign(summary, { received })
  })
  const address = prefix + domain
  const mailto = "mailto:" + address
  return json({
    domain,
    address,
    enabled: !!id,
    mailto,
    policy: "v=DMARC1; p=none; rua=" + mailto,
    days,
    reports,
  })
}
