import { error, json, jsonValue } from "./http.ts"
import { isObject } from "./json.ts"
import type { Env } from "./core.ts"
import { grantDigest, isMcpOrigin, mcpScope, randomSecret } from "./oauth.ts"

// Invoked only behind the short-lived CLI session check. No cookies, no access via MCP.
export async function grants(request: Request, env: Env) {
  if (!request.headers.has("Authorization")) return error("CLI session required.", 403)
  if (request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT g.id, g.resource, g.failed_callbacks AS failedCallbacks, g.last_callback_failure AS lastCallbackFailure,g.expires_at AS expiresAt, g.access_expires_at AS accessExpiresAt,
         CASE WHEN g.refresh_hash IS NULL THEN 'personal' ELSE 'oauth' END AS kind,
         (SELECT COUNT(*) FROM mcp_subscriptions s WHERE s.grant_id = g.id AND s.expires_at > unixepoch()) AS subscriptions,
         (SELECT COUNT(*) FROM mcp_deliveries d JOIN mcp_subscriptions s ON s.id=d.subscription_id WHERE s.grant_id=g.id) AS queued
       FROM mcp_grants g WHERE g.access_hash IS NOT NULL AND g.expires_at > unixepoch() ORDER BY g.expires_at`,
    ).all<Record<string, unknown>>()
    return json({ grants: results })
  }
  if (request.method !== "POST" && request.method !== "DELETE")
    return error("Unsupported method.", 405)
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json")
    return error("JSON required.", 415)
  const input = await jsonValue(request, 1024)
  if (input === undefined) return error("Invalid JSON.")
  if (!isObject(input)) return error("Invalid request.")
  if (request.method === "DELETE") {
    if (typeof input.id !== "string" || !input.id) return error("Grant ID required.")
    const result = await env.DB.prepare("DELETE FROM mcp_grants WHERE id = ?").bind(input.id).run()
    return json({ revoked: result.meta.changes > 0 })
  }
  if (!isMcpOrigin(request, env)) return error("MCP is disabled on this host.", 404)
  const ttl = input.expiresIn ?? 900
  if (
    Object.keys(input).some((key) => key !== "expiresIn") ||
    typeof ttl !== "number" ||
    !Number.isInteger(ttl) ||
    ttl < 60 ||
    ttl > 86400
  )
    return error("Choose a lifetime of 60–86400 seconds.")
  const token = randomSecret()
  const id = crypto.randomUUID()
  const resource = env.MCP_ORIGIN + "/mcp"
  const row = await env.DB.prepare(
    `INSERT INTO mcp_grants(id,resource,access_hash,access_expires_at,expires_at)
     VALUES (?,?,?,unixepoch()+?,unixepoch()+?) RETURNING expires_at AS expiresAt`,
  )
    .bind(id, resource, await grantDigest(resource, "personal", token), ttl, ttl)
    .first<{ expiresAt: number }>()
  if (!row) return error("Grant creation failed.", 500)
  return json({ id, token, resource, expiresAt: row.expiresAt, scope: mcpScope }, 201)
}

export async function callbackWarning(env: Env) {
  if (!env.MCP_ORIGIN || !env.MCP_WEBHOOK_ORIGINS) return null
  return env.DB.prepare(`SELECT sum(failed_callbacks) AS count, max(last_callback_failure) AS latest
    FROM mcp_grants WHERE resource=? AND access_hash IS NOT NULL AND expires_at>unixepoch()
    AND failed_callbacks>0 HAVING sum(failed_callbacks)>0`)
    .bind(env.MCP_ORIGIN + "/mcp")
    .first<{ count: number; latest: number }>()
}
