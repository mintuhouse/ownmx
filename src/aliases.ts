import { validAddress, validDomain } from "./address.ts"
import { digest, lookup, managed, type Alias, type Env } from "./core.ts"
import { configured } from "./delivery.ts"
import { error, json, readJson } from "./http.ts"
import { record, type Context } from "./journal.ts"
import { isObject, isStringList } from "./json.ts"
import { sendOnce } from "./send-request.ts"
import { sendingPermissions } from "./permissions.ts"

export function smtpHost(env: Env) {
  return env.SMTP_TLS_HOST && validDomain(env.SMTP_TLS_HOST) ? env.SMTP_TLS_HOST : null
}

// Keep rule patterns and SMTP digests out of state. Enabled rules still
// target a paused or expired alias, which rejects matching mail.
export async function stateAliases(env: Env, names: string[]) {
  if (!names.length) return []
  const { results } = await env.DB.prepare(
    `SELECT a.address, a.destinations, a.enabled, a.provider, a.send_api, a.send_smtp, a.expires_at,
            COALESCE(a.secret <> '', 0) AS hasPassword,
            COUNT(r.id) AS ruleCount, COUNT(*) FILTER (WHERE r.kind='catchall') AS catchAll
     FROM effective_aliases a
     LEFT JOIN inbound_rules r ON r.target=a.address AND r.enabled=1
     WHERE lower(substr(a.address,instr(a.address,'@')+1)) IN (SELECT value FROM json_each(?))
     GROUP BY a.address ORDER BY a.address`,
  )
    .bind(JSON.stringify(names))
    .all<Omit<Alias, "secret"> & { hasPassword: number; ruleCount: number; catchAll: number }>()
  return results
}

// Called only after the owner or CLI session and managed domains have been resolved.
export async function aliasesApi(request: Request, pathname: string, env: Env, ctx?: Context) {
  const method = request.method
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return error("Not found.", 404)
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json")
    return error("JSON required.", 415)
  const { value: input, status } = await readJson(request, 65536)
  if (status === 413) return error("Invalid or oversized body.", 413)
  if (status === 400) return error("Invalid JSON.")
  if (!isObject(input) || typeof input.address !== "string") return error("Enter an alias.")
  const address = input.address.trim().toLowerCase()
  if (!managed(env, address)) return error("Use a valid alias on a configured domain.")
  if (pathname === "/api/aliases") {
    if (method === "DELETE") return deleteAlias(env, address, ctx)
    if (method === "PATCH") return patchAlias(env, address, input, ctx)
    return saveAlias(env, address, input, method === "POST", ctx)
  }

  if (pathname === "/api/password" && method === "DELETE") {
    const result = await env.DB.prepare(
      "UPDATE aliases SET secret = NULL WHERE address = ? AND secret IS NOT NULL",
    )
      .bind(address)
      .run()
    if (result.meta.changes) await record(env, ctx, address, "password_revoked")
    return json({})
  }
  const alias = await lookup(env, address)
  if (!alias?.enabled || !alias.provider || !configured(env, alias.provider))
    return error("Enable the alias and configure its provider first.", 409)
  if (pathname === "/api/password" && method === "POST" && smtpHost(env)) {
    if (alias.send_smtp !== 1) return error("SMTP sending is disabled for this alias.", 403)
    const password = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))
    const result = await env.DB.prepare(
      `UPDATE aliases SET secret = ? WHERE address = ? AND enabled = 1 AND provider = ? AND send_smtp = 1
       AND (expires_at IS NULL OR expires_at > unixepoch())`,
    )
      .bind(await digest(password), address, alias.provider)
      .run()
    if (result.meta.changes) await record(env, ctx, address, "password_rotated")
    return result.meta.changes ? json({ password }) : error("Alias changed. Try again.", 409)
  }
  if (pathname === "/api/send" && method === "POST") {
    if (alias.send_api !== 1) return error("API sending is disabled for this alias.", 403)
    const { to, subject, text } = input
    if (
      typeof to !== "string" ||
      !validAddress(to) ||
      typeof subject !== "string" ||
      !subject ||
      /[\r\n]/.test(subject) ||
      new TextEncoder().encode(subject).length > 45 ||
      typeof text !== "string" ||
      !text ||
      text.length > 8192
    ) {
      return error("Check the recipient, subject (1–45 bytes) and body (1–8192 characters).")
    }
    return sendOnce(request, env, ctx, alias.provider, { address, to, subject, text })
  }
  return error("Not found.", 404)
}

async function deleteAlias(env: Env, address: string, ctx?: Context) {
  const result = await env.DB.prepare(
    `DELETE FROM aliases WHERE address = ?
     AND NOT EXISTS (SELECT 1 FROM mail_setups WHERE address = aliases.address)
     AND NOT EXISTS (SELECT 1 FROM route_ownership WHERE address = aliases.address)`,
  )
    .bind(address)
    .run()
  if (result.meta.changes) await record(env, ctx, address, "deleted")
  else if (await lookup(env, address))
    return error(
      "Disconnect the Cloudflare route in Setup or use Disconnect email in Domains first.",
      409,
    )
  return json({})
}

async function patchAlias(
  env: Env,
  address: string,
  input: Record<string, unknown>,
  ctx?: Context,
) {
  const { enabled, sendApi, sendSmtp } = input
  let mutation
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean" || Object.keys(input).length !== 2)
      return error("Provide only the alias address and enabled status.")
    // Explicit reactivation clears a spent deadline and never restores a password.
    mutation = env.DB.prepare(
      enabled
        ? `UPDATE aliases SET enabled=1, secret=NULL,
           expires_at=CASE WHEN expires_at<=unixepoch() THEN NULL ELSE expires_at END
           WHERE address=? AND (enabled=0 OR expires_at<=unixepoch())`
        : "UPDATE aliases SET enabled=0, secret=NULL WHERE address=? AND enabled=1",
    ).bind(address)
  } else {
    if (
      typeof sendApi !== "boolean" ||
      typeof sendSmtp !== "boolean" ||
      Object.keys(input).length !== 3
    )
      return error("Provide only the alias address and both sending permissions.")
    const apiFlag = Number(sendApi)
    const smtpFlag = Number(sendSmtp)
    mutation = env.DB.prepare(
      `UPDATE aliases SET send_api=?, send_smtp=?,
       secret=CASE WHEN send_smtp=1 AND ?=1 THEN secret ELSE NULL END
       WHERE address=? AND provider IS NOT NULL AND (send_api<>? OR send_smtp<>?)`,
    ).bind(apiFlag, smtpFlag, smtpFlag, address, apiFlag, smtpFlag)
  }
  const result = await mutation.run()
  if (result.meta.changes) await record(env, ctx, address, "updated")
  else {
    const current = await lookup(env, address)
    if (!current) return error("Alias no longer exists.", 404)
    if (!current.provider && (sendApi || sendSmtp))
      return error("Choose a sending provider first.", 409)
  }
  return json({})
}

async function saveAlias(
  env: Env,
  address: string,
  input: Record<string, unknown>,
  creating: boolean,
  ctx?: Context,
) {
  const { enabled, provider, destinations, expiresAt } = input
  if (
    expiresAt !== undefined &&
    expiresAt !== null &&
    (typeof expiresAt !== "number" ||
      !Number.isInteger(expiresAt) ||
      expiresAt <= Math.floor(Date.now() / 1000) ||
      expiresAt > 253402300799)
  )
    return error("Use a future expiry in Unix seconds, or null to remove it.")
  if (
    typeof enabled !== "boolean" ||
    !(provider === null || provider === "cloudflare" || provider === "ses")
  ) {
    return error("Check the alias status and provider.")
  }
  if (
    !isStringList(destinations) ||
    destinations.length < 1 ||
    destinations.length > 10 ||
    destinations.some((d) => !validAddress(d) || managed(env, d))
  ) {
    return error("Enter 1–10 valid destinations outside your managed domains.")
  }
  if (new Set(destinations.map((d) => d.toLowerCase())).size !== destinations.length)
    return error("Remove duplicate destinations.")
  const permissions = sendingPermissions(input, provider, creating)
  if (!permissions) return error("Check the sending permissions and provider.")
  // Recheck the domains in the write in case another request changed them.
  const external = `NOT EXISTS (
      SELECT 1 FROM connected_domains JOIN json_each(?) AS dest
        ON domain = substr(dest.value, instr(dest.value,'@')+1)
      WHERE account_id = ?
    )`
  const targets = JSON.stringify(destinations)
  const account = env.CF_ACCOUNT_ID?.toLowerCase() ?? null
  const values = [targets, Number(enabled), provider, address, targets, account]
  if (creating) {
    const domain = address.slice(address.indexOf("@") + 1)
    const imported = Number(env.importedDomains?.includes(domain) ?? false)
    const result = await env.DB.prepare(
      `INSERT INTO aliases(send_api, send_smtp, expires_at, destinations, enabled, provider, address)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${external}
         AND (? = 0 OR EXISTS (SELECT 1 FROM connected_domains WHERE account_id = ? AND domain = ?))
         ON CONFLICT(address) DO NOTHING`,
    )
      .bind(
        permissions.api,
        permissions.smtp,
        expiresAt ?? null,
        ...values,
        imported,
        account,
        domain,
      )
      .run()
    if (result.meta.changes) await record(env, ctx, address, "created")
    return result.meta.changes
      ? json({}, 201)
      : error(
          "Alias already exists or the connected domains changed. Refresh and check the addresses.",
          409,
        )
  }
  const setDeadline = expiresAt !== undefined
  const result = await env.DB.prepare(
    `UPDATE aliases SET secret = CASE WHEN ? = 1 AND provider = ? AND send_smtp = 1
       AND COALESCE(?, send_smtp) = 1 AND (expires_at IS NULL OR expires_at>unixepoch())
       THEN secret ELSE NULL END,
       send_api = COALESCE(?, send_api), send_smtp = COALESCE(?, send_smtp),
       expires_at = CASE WHEN ? THEN ? ELSE expires_at END,
       destinations = ?, enabled = ?, provider = ? WHERE address = ? AND ${external}
       AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM mail_setups WHERE address=aliases.address))
       AND (? OR expires_at IS NULL OR expires_at>unixepoch())`,
  )
    .bind(
      Number(enabled),
      provider,
      permissions.smtp,
      permissions.api,
      permissions.smtp,
      Number(setDeadline),
      expiresAt ?? null,
      ...values,
      expiresAt ?? null,
      Number(!enabled || setDeadline),
    )
    .run()
  if (!result.meta.changes) {
    const current = await lookup(env, address)
    if (!current) return error("Alias no longer exists.", 404)
    if (
      expiresAt &&
      (await env.DB.prepare("SELECT 1 FROM mail_setups WHERE address=?").bind(address).first())
    )
      return error("The first alias created by automatic setup cannot expire.", 409)
    if (enabled && !setDeadline && current.expires_at && current.expires_at <= Date.now() / 1000)
      return error("This alias expired. Set a new expiry or reactivate it.", 409)
    return error("A destination domain was added. Refresh and check the addresses.", 409)
  }
  await record(env, ctx, address, "updated")
  return json({})
}
