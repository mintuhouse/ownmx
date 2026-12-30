import { eventNames, type RouteEvent } from "./event-types.ts"
import { publish, retry } from "./events.ts"
import { domains, managed, type Env } from "./core.ts"

export interface Context {
  waitUntil(promise: Promise<unknown>): void
}

type Change = "created" | "updated" | "deleted" | "password_rotated" | "password_revoked"

// Count mail operations, never collect the message, owner, destinations or provider response.
export async function record(
  env: Env,
  ctx: Context | undefined,
  alias: string,
  action: Change | "forward" | "submit" | "blocked_loop",
  succeeded = 0,
  failed = 0,
  match: "exact" | "wildcard" | "regex" | "catchall" = "exact",
) {
  // Preserve exact-route evidence without storing the matched address or pattern.
  const detail = match === "exact" ? action : action + "_" + match
  const event: RouteEvent = {
    eventId: "evt_" + crypto.randomUUID(),
    name:
      failed > 0
        ? "mail.failed"
        : action === "forward"
          ? "mail.forwarded"
          : action === "submit"
            ? "mail.submitted"
            : "alias.changed",
    timestamp: new Date().toISOString(),
    data: { alias, action: detail, succeeded, failed },
    cursor: null,
  }
  // A failed journal or callback must never cause a mail client to resend accepted mail.
  try {
    const target = env.MCP_ORIGIN && env.MCP_WEBHOOK_ORIGINS ? env.MCP_ORIGIN + "/mcp" : null
    // The trigger persists matching jobs in the same transaction. Only the
    // immediate attempt is deferred. Cron can resume after interruption.
    await env.DB.prepare(
      "INSERT INTO route_events(event_id, payload, delivery_resource) VALUES (?, ?, ?)",
    )
      .bind(event.eventId, JSON.stringify(event), target)
      .run()
    if (target) {
      const delivery = publish(env, event).catch(() => {
        console.warn("Event notification deferred")
      })
      if (ctx) ctx.waitUntil(delivery)
      else await delivery
    }
  } catch {
    console.warn("Event persistence or notification failed")
  }
}

export async function scheduled(_controller: unknown, env: Env) {
  await Promise.all([
    env.DB.prepare("DELETE FROM send_requests WHERE expires_at<=unixepoch()").run(),
    env.DB.prepare(
      "UPDATE aliases SET enabled=0, secret=NULL WHERE expires_at<=unixepoch() AND enabled=1",
    ).run(),
    env.DB.prepare("DELETE FROM route_events WHERE created_at <= unixepoch() - 604800").run(),
    env.DB.prepare("DELETE FROM mcp_grants WHERE expires_at <= unixepoch()").run(),
    env.DB.prepare("DELETE FROM dmarc_reports WHERE received <= unixepoch() - 2592000").run(),
  ])
  await retry(env)
}

export function pageSize(value: unknown) {
  if (value === undefined) return 20
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 50
    ? value
    : null
}

function sequence(value: unknown) {
  return typeof value === "string" &&
    /^(0|[1-9][0-9]{0,15})$/.test(value) &&
    Number.isSafeInteger(Number(value))
    ? Number(value)
    : null
}

interface EventRow {
  seq: number | null
  payload: string | null
  latest: number | null
  gap: number
}

// Read newest first for interactive browsing. With "after", return oldest first
// so a headless consumer can save a checkpoint and resume without skipping rows.
export async function listEvents(env: Env, params: Record<string, unknown>) {
  const limit = pageSize(params.limit)
  const { cursor, alias, name, after, domain } = params
  const allowed = domains(env)
  const ascending = after !== undefined
  const anchor = sequence(ascending ? after : cursor)
  if (
    !limit ||
    (ascending && cursor !== undefined) ||
    ((ascending || cursor !== undefined) && anchor === null) ||
    (alias !== undefined && (typeof alias !== "string" || !managed(env, alias))) ||
    (domain !== undefined &&
      (typeof domain !== "string" || !allowed.includes(domain.toLowerCase()))) ||
    (name !== undefined && !eventNames.some((event) => event === name))
  )
    return null

  // Read the checkpoint and page in one snapshot. A separate latest-sequence
  // lookup after the page could skip a matching event inserted between reads.
  const order = ascending ? "ASC" : "DESC"
  const { results } = await env.DB.prepare(
    `WITH retained AS NOT MATERIALIZED (
       SELECT seq, payload, json_extract(payload,'$.data.alias') AS alias
       FROM route_events WHERE created_at > unixepoch() - 604800
     ), visible AS NOT MATERIALIZED (
       SELECT *, substr(alias,instr(alias,'@')+1) AS domain FROM retained
       WHERE substr(alias,instr(alias,'@')+1) IN (SELECT value FROM json_each(?))
     ), bounds AS (
       SELECT MAX(seq) AS latest,
              NOT EXISTS (SELECT 1 FROM retained WHERE seq IN (?,?)) AS gap
       FROM visible
     ), page AS (
       SELECT seq, payload FROM visible
       WHERE seq ${ascending ? ">" : "<"} ?
         AND (? IS NULL OR domain = ?)
         AND (? IS NULL OR alias = ?)
         AND (? IS NULL OR json_extract(payload,'$.name') = ?)
       ORDER BY seq ${order} LIMIT ?
     )
     SELECT seq, payload, latest, gap FROM bounds LEFT JOIN page ON 1 ORDER BY seq ${order}`,
  )
    .bind(
      JSON.stringify(allowed),
      anchor,
      anchor === null ? null : anchor + 1,
      anchor ?? Number.MAX_SAFE_INTEGER,
      domain?.toLowerCase() ?? null,
      domain?.toLowerCase() ?? null,
      alias?.toLowerCase() ?? null,
      alias?.toLowerCase() ?? null,
      typeof name === "string" ? name : null,
      typeof name === "string" ? name : null,
      limit + 1,
    )
    .all<EventRow>()
  // The left join preserves bounds even when no events match the filter.
  const first = results[0]
  const events: unknown[] = []
  for (const { payload } of results.slice(0, limit)) {
    if (payload !== null) events.push(JSON.parse(payload))
  }
  const possibleGap = ascending && anchor !== null && anchor > 0 && first?.gap
  const next = results.length > limit ? results[limit - 1]?.seq : null
  // A drained poll can advance past unrelated activity. A partial poll
  // must resume at the last returned event so it never skips a match.
  let checkpoint = first?.latest ?? 0
  if (ascending) checkpoint = Math.max(anchor ?? 0, next ?? checkpoint)
  else if (cursor !== undefined) checkpoint = first?.seq ?? 0
  return {
    events,
    ...(possibleGap ? { possibleGap: true } : {}),
    nextCursor: next?.toString() ?? null,
    checkpoint: String(checkpoint),
  }
}
