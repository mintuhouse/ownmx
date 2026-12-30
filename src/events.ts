import { eventNames, type RouteEvent } from "./event-types.ts"
import { isObject } from "./json.ts"
import { digest, managed, type Env } from "./core.ts"
import {
  callbackOrigin,
  post,
  seal,
  trusted,
  unseal,
  validSecret,
  verifyCallback,
} from "./webhook.ts"

const descriptions = {
  "mail.forwarded": "An inbound message was forwarded to all configured destinations.",
  "mail.failed": "A forwarding or submission attempt failed in part or in full.",
  "mail.submitted": "An outbound provider accepted a message submitted through OwnMX.",
  "alias.changed": "An alias was created, edited or removed, or its SMTP credentials changed.",
}

const events = eventNames.map((name) => ({
  name,
  description: descriptions[name],
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      alias: {
        type: "string",
        description: "Only this managed alias address. Omit for all managed aliases.",
      },
    },
  },
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["alias", "action", "succeeded", "failed"],
    properties: {
      alias: { type: "string" },
      action: { type: "string" },
      succeeded: { type: "integer", minimum: 0 },
      failed: { type: "integer", minimum: 0 },
    },
  },
}))

const invalid = { error: { code: -32602, message: "Invalid event parameters" } }
const endpoint = (reason: string, requestedOrigin?: string | null) => ({
  error: {
    code: -32015,
    message: "Callback endpoint error",
    data: requestedOrigin ? { reason, requestedOrigin } : { reason },
  },
})
const now = () => Math.floor(Date.now() / 1000)

interface Stored {
  credentials: string
  previous: string | null
  previous_until: number | null
}

async function forget(env: Env, id: string, credentials: string) {
  // Don't remove a subscription renewed by a concurrent request.
  await env.DB.prepare("DELETE FROM mcp_subscriptions WHERE id=? AND credentials=?")
    .bind(id, credentials)
    .run()
}

async function loadCredentials(env: Env, id: string, credentials: string) {
  try {
    return await unseal(env, id, credentials)
  } catch {
    // The installation's admin key changed, or the ciphertext is damaged.
    await forget(env, id, credentials)
    return null
  }
}

export async function eventRequest(
  env: Env,
  grantId: string,
  method: string,
  params: Record<string, unknown>,
) {
  if (method === "events/list")
    return params.cursor === null || params.cursor === undefined ? { result: { events } } : invalid
  if (method !== "events/subscribe" && method !== "events/unsubscribe")
    return { error: { code: -32601, message: "Method not found" } }
  const { name, delivery, ttlMs, cursor } = params
  const args = params.arguments === undefined ? {} : params.arguments
  if (
    typeof name !== "string" ||
    !events.some((event) => event.name === name) ||
    !isObject(args) ||
    Object.keys(args).some((field) => field !== "alias") ||
    !isObject(delivery) ||
    delivery.mode !== "webhook" ||
    typeof delivery.url !== "string"
  )
    return invalid
  if (
    args.alias !== undefined &&
    (typeof args.alias !== "string" || (method === "events/subscribe" && !managed(env, args.alias)))
  )
    return invalid
  const alias = args.alias?.toLowerCase() ?? null
  const { url, secret } = delivery
  const hash = await digest(JSON.stringify([grantId, url]))
  const id =
    "sub_" +
    (await digest(JSON.stringify([hash, name, alias])))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "")
  if (method === "events/unsubscribe") {
    await env.DB.prepare("DELETE FROM mcp_subscriptions WHERE id=? AND grant_id=?")
      .bind(id, grantId)
      .run()
    return { result: {} }
  }
  if (
    !validSecret(secret) ||
    (cursor !== null && cursor !== undefined) ||
    (ttlMs !== null &&
      ttlMs !== undefined &&
      (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs < 1))
  )
    return invalid
  if (!trusted(env, url)) return endpoint("origin_not_allowed", callbackOrigin(url))
  const cached = await env.DB.prepare(`SELECT verified_at FROM mcp_subscriptions
    WHERE grant_id=? AND callback_hash=? AND expires_at>unixepoch() AND verified_at>unixepoch()-300
    ORDER BY verified_at DESC LIMIT 1`)
    .bind(grantId, hash)
    .first<{ verified_at: number }>()
  let current = await env.DB.prepare(
    "SELECT * FROM mcp_subscriptions WHERE id=? AND expires_at>unixepoch()",
  )
    .bind(id)
    .first<Stored>()
  const credentials = current && (await loadCredentials(env, id, current.credentials))
  const verified = current && !credentials ? null : cached
  if (!credentials) current = null
  if (!verified) {
    const reason = await verifyCallback(env, id, url, secret)
    if (reason) return endpoint(reason)
  }

  const rotated = current && credentials?.secret !== secret ? current.credentials : null
  const lifetime = Math.max(60, Math.min(604800, Math.floor((ttlMs ?? 86400000) / 1000)))
  // Expired subscriptions cannot replay outstanding deliveries on reactivation.
  await env.DB.prepare("DELETE FROM mcp_subscriptions WHERE id=? AND expires_at<=unixepoch()")
    .bind(id)
    .run()
  const row = await env.DB.prepare(`INSERT INTO mcp_subscriptions
    (id,grant_id,name,alias,callback_hash,verified_at,credentials,previous,previous_until,expires_at)
    SELECT ?,id,?,?,?,?,?,?,?,min(expires_at,unixepoch()+?) FROM mcp_grants
    WHERE id=? AND expires_at>unixepoch() AND access_hash IS NOT NULL AND resource=?
      AND (SELECT count(*) FROM mcp_subscriptions WHERE grant_id=? AND id!=? AND expires_at>unixepoch())<16
    ON CONFLICT(id) DO UPDATE SET verified_at=excluded.verified_at, credentials=excluded.credentials,
      previous=excluded.previous, previous_until=excluded.previous_until, expires_at=excluded.expires_at
    RETURNING expires_at`)
    .bind(
      id,
      name,
      alias,
      hash,
      verified?.verified_at ?? now(),
      await seal(env, id, { url, secret }),
      rotated ?? current?.previous ?? null,
      rotated ? now() + 300 : (current?.previous_until ?? null),
      lifetime,
      grantId,
      env.MCP_ORIGIN + "/mcp",
      grantId,
      id,
    )
    .first<{ expires_at: number }>()
  if (!row)
    return { error: { code: -32000, message: "Subscription limit reached or grant expired" } }
  return {
    result: {
      id,
      refreshBefore: new Date(row.expires_at * 1000).toISOString(),
      cursor: null,
      truncated: false,
    },
  }
}

interface Job {
  subscription_id: string
  event_id: string
  attempts: number
}

interface Delivery extends Stored {
  payload: string
  alias: string
}

async function attempt(env: Env, job: Job) {
  const { subscription_id: id, event_id: eventId } = job
  // Recheck permission and current keys after claiming, including on retries.
  const row = await env.DB.prepare(`SELECT s.credentials,s.previous,s.previous_until,e.payload,
    json_extract(e.payload,'$.data.alias') AS alias FROM mcp_subscriptions s
    JOIN mcp_grants g ON g.id=s.grant_id
    JOIN mcp_deliveries q ON q.subscription_id=s.id AND q.event_id=?
    JOIN route_events e ON e.event_id=q.event_id
    WHERE s.id=? AND s.expires_at>unixepoch() AND g.expires_at>unixepoch()
    AND g.access_hash IS NOT NULL AND g.resource=?`)
    .bind(eventId, id, env.MCP_ORIGIN + "/mcp")
    .first<Delivery>()
  if (!row || !managed(env, row.alias)) return false
  const credentials = await loadCredentials(env, id, row.credentials)
  if (!credentials || !trusted(env, credentials.url)) return false
  const { url, secret } = credentials
  const secrets = [secret]
  if (row.previous && row.previous_until && row.previous_until > now()) {
    secrets.push((await unseal(env, id, row.previous)).secret)
  }
  const response = await post(env, id, url, secrets, eventId, row.payload)
  // Receipt is acknowledged by the status. A truncated response body doesn't
  // turn a successful delivery into a retry.
  await response.body?.cancel().catch(() => {})
  if (response.status === 410) {
    await forget(env, id, row.credentials)
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500) return "retry"
  return response.ok || response.status === 410 ? false : "failed"
}

// Atomically claim a bounded batch and schedule 5, 10, 20, 40 minute backoff.
// A crash leaves a durable retry. Concurrent Worker invocations cannot claim the same job.
async function drain(env: Env, eventId: string | null) {
  // During a hostname change both Workers may run cron on the same D1.
  // Claim only the original audience's jobs, before applying the batch limit.
  const { results } = await env.DB.prepare(`UPDATE mcp_deliveries
    SET attempts=attempts+1, due_at=unixepoch()+(300 << attempts)
    WHERE rowid IN (SELECT q.rowid FROM mcp_deliveries q
      JOIN route_events e ON e.event_id=q.event_id
      WHERE e.delivery_resource=? AND (? IS NULL OR q.event_id=?)
        AND q.due_at<=unixepoch() AND q.attempts<5 ORDER BY q.due_at LIMIT 10)
    RETURNING subscription_id,event_id,attempts`)
    .bind(env.MCP_ORIGIN + "/mcp", eventId, eventId)
    .all<Job>()
  await Promise.all(
    results.map(async (job) => {
      const status = await attempt(env, job).catch(() => "retry")
      if (status !== "retry" || job.attempts >= 5) {
        if (status) {
          // One count per terminal response. No addresses, URLs or event IDs.
          await env.DB.prepare(
            `UPDATE mcp_grants SET failed_callbacks=failed_callbacks+1,last_callback_failure=unixepoch()
             WHERE id=(SELECT grant_id FROM mcp_subscriptions WHERE id=?) AND resource=?`,
          )
            .bind(job.subscription_id, env.MCP_ORIGIN + "/mcp")
            .run()
        }
        await env.DB.prepare(
          "DELETE FROM mcp_deliveries WHERE subscription_id=? AND event_id=? AND attempts=?",
        )
          .bind(job.subscription_id, job.event_id, job.attempts)
          .run()
      }
    }),
  )
}

export async function publish(env: Env, event: RouteEvent) {
  if (!env.MCP_ORIGIN || !env.MCP_WEBHOOK_ORIGINS) return
  await drain(env, event.eventId)
}

export async function retry(env: Env) {
  if (!env.MCP_ORIGIN) return
  const resource = env.MCP_ORIGIN + "/mcp"
  const grants = "SELECT id FROM mcp_grants WHERE resource=?"
  await env.DB.prepare(
    `DELETE FROM mcp_subscriptions WHERE expires_at<=unixepoch() AND grant_id IN (${grants})`,
  )
    .bind(resource)
    .run()
  await env.DB.prepare(
    `UPDATE mcp_subscriptions SET previous=NULL,previous_until=NULL
     WHERE previous_until<=unixepoch() AND grant_id IN (${grants})`,
  )
    .bind(resource)
    .run()
  await env.DB.prepare(
    `DELETE FROM mcp_deliveries WHERE attempts>=5 AND due_at<=unixepoch()
     AND event_id IN (SELECT event_id FROM route_events WHERE delivery_resource=?)`,
  )
    .bind(resource)
    .run()
  if (env.MCP_WEBHOOK_ORIGINS) await drain(env, null)
}
