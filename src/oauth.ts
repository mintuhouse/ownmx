import { readText } from "./json.ts"
import { cloudflareSession } from "./cloudflare-auth.ts"
import { digest, randomSecret, type Env } from "./core.ts"

export { randomSecret }

// One pre-registered public client, one read-only scope, one resource per deployment.
// A grant never authorizes the admin API, SMTP submission, or another Worker origin.
const client = "ownmx-chatgpt"
const callback = "https://chatgpt.com/connector_platform_oauth_redirect"
const metadataPath = "/.well-known/oauth-protected-resource"
export const mcpScope = "ownmx:read"
const accessTTL = 3600
const noStore = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }

// A registration or audience change must not silently transfer existing
// credentials. CLI-issued grants belong to the owner, outside the OAuth client.
export function grantDigest(
  resource: string,
  purpose: "code" | "access" | "refresh" | "personal",
  token: string,
) {
  const registration = purpose === "personal" ? null : client
  return digest(JSON.stringify(["ownmx/mcp/v1", registration, mcpScope, resource, purpose, token]))
}

function base64url(base64: string) {
  return base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

export function isMcpOrigin(request: Request, env: Env) {
  const url = new URL(request.url)
  return (
    url.protocol === "https:" &&
    url.origin === env.MCP_ORIGIN &&
    !!env.SESSION_SECRET &&
    env.SESSION_SECRET.length >= 32
  )
}

function failure(error: string, status = 400) {
  return Response.json({ error }, { status, headers: noStore })
}

export function challenge(env: Env) {
  if (!env.MCP_ORIGIN) return failure("not_found", 404)
  return Response.json(
    { error: "unauthorized" },
    {
      status: 401,
      headers: {
        ...noStore,
        "WWW-Authenticate": `Bearer resource_metadata="${env.MCP_ORIGIN}${metadataPath}/mcp", scope="${mcpScope}"`,
      },
    },
  )
}

export async function authenticateMcp(request: Request, env: Env) {
  if (!isMcpOrigin(request, env) || new URL(request.url).pathname !== "/mcp") return null
  const token = /^Bearer +([a-zA-Z0-9_-]{43})$/i.exec(
    request.headers.get("Authorization") ?? "",
  )?.[1]
  if (!token) return null
  const resource = env.MCP_ORIGIN + "/mcp"
  const grant = await env.DB.prepare(
    `SELECT id FROM mcp_grants WHERE access_hash IN (?, ?) AND resource = ?
     AND expires_at > unixepoch() AND access_expires_at > unixepoch()`,
  )
    .bind(
      await grantDigest(resource, "access", token),
      await grantDigest(resource, "personal", token),
      resource,
    )
    .first<{ id: string }>()
  return grant?.id ?? null
}

function unique(params: URLSearchParams) {
  const keys = [...params.keys()]
  return keys.length === new Set(keys).size
}

async function readForm(request: Request) {
  if (
    request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !==
    "application/x-www-form-urlencoded"
  )
    return null
  const text = await readText(request, 8192)
  if (!text) return null
  const params = new URLSearchParams(text)
  return unique(params) ? params : null
}

function consent(signedIn: boolean, returnTo: string) {
  // Keep the signed login cookie bounded even for clients with a long OAuth state.
  const login =
    returnTo.length <= 2000
      ? `<a href="/api/cloudflare/login?returnTo=${encodeURIComponent(returnTo)}">Sign in with Cloudflare</a>`
      : '<a href="/api/cloudflare/login" target="_blank" rel="noreferrer">Sign in with Cloudflare in a new tab</a>, then reload this page.'
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect OwnMX to ChatGPT</title>
<h1>Connect OwnMX to ChatGPT?</h1>
<p>Only continue if you just requested this connection in ChatGPT.</p>
<p>For up to 30 days ChatGPT can read your domains, aliases, routing status and event summaries, and subscribe to those events. This excludes forwarding addresses, email contents, sending mail and changing routes.</p>
<form method="post">
${signedIn ? '<button name="decision" value="approve">Allow read access</button>' : `<p>${login}</p>`}
<button name="decision" value="deny">Cancel</button>
</form></html>`,
    {
      headers: {
        "Cache-Control": "no-store",
        "Referrer-Policy": "same-origin",
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${callback}`,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      },
    },
  )
}

function validScope(params: URLSearchParams) {
  return !params.has("scope") || params.get("scope") === mcpScope
}

async function authorize(
  request: Request,
  env: Env,
  { origin, searchParams: params, search }: URL,
) {
  if (
    search.length > 8192 ||
    !unique(params) ||
    params.get("client_id") !== client ||
    params.get("redirect_uri") !== callback
  )
    return failure("invalid_request")
  const state = params.get("state")
  function redirect(key: "code" | "error", value: string) {
    const url = new URL(callback)
    url.searchParams.set(key, value)
    url.searchParams.set("iss", origin)
    if (state !== null) url.searchParams.set("state", state)
    // Always switch POST to GET, so credentials can never be forwarded.
    return new Response(null, { status: 303, headers: { ...noStore, Location: url.href } })
  }

  const pkce = params.get("code_challenge")
  if (params.get("response_type") !== "code") return redirect("error", "unsupported_response_type")
  if (!validScope(params)) return redirect("error", "invalid_scope")
  if (params.get("resource") !== origin + "/mcp") return redirect("error", "invalid_target")
  if (params.get("code_challenge_method") !== "S256" || !pkce || !/^[a-zA-Z0-9_-]{43}$/.test(pkce))
    return redirect("error", "invalid_request")

  if (request.headers.has("Authorization")) return failure("access_denied", 403)
  if (request.method === "GET")
    return consent(!!(await cloudflareSession(request, env)), "/oauth/authorize" + search)
  if (request.method !== "POST") return failure("invalid_request", 405)
  if (request.headers.get("Origin") !== origin) return failure("access_denied", 403)
  const form = await readForm(request)
  if (form?.get("decision") === "deny") return redirect("error", "access_denied")
  if (form?.get("decision") !== "approve") return failure("invalid_request")
  if (form.size !== 1 || !(await cloudflareSession(request, env)))
    return failure("access_denied", 403)

  const code = randomSecret()
  const resource = origin + "/mcp"
  await env.DB.prepare(
    "INSERT INTO mcp_grants(id,resource,expires_at,code_hash,challenge) VALUES(?,?,unixepoch()+300,?,?)",
  )
    .bind(crypto.randomUUID(), resource, await grantDigest(resource, "code", code), pkce)
    .run()
  return redirect("code", code)
}

async function exchange(env: Env, resource: string, params: URLSearchParams) {
  if (params.get("resource") !== resource) return failure("invalid_target")
  if (!validScope(params)) return failure("invalid_scope")
  const access = randomSecret()
  const refresh = randomSecret()
  const tokens = [
    await grantDigest(resource, "access", access),
    accessTTL,
    await grantDigest(resource, "refresh", refresh),
    resource,
  ]
  const type = params.get("grant_type")

  if (type === "authorization_code") {
    const verifier = params.get("code_verifier")
    const code = params.get("code")
    if (
      // OAuth 2.1 omits this field at the token endpoint. Older clients echo it.
      (params.has("redirect_uri") && params.get("redirect_uri") !== callback) ||
      !code ||
      !verifier ||
      !/^[a-zA-Z0-9._~-]{43,128}$/.test(verifier)
    )
      return failure("invalid_grant")
    const codeHash = await grantDigest(resource, "code", code)
    const pkce = base64url(await digest(verifier))
    const result = await env.DB.prepare(
      `UPDATE mcp_grants SET access_hash=?, access_expires_at=unixepoch()+?, refresh_hash=?, expires_at=unixepoch()+2592000
       WHERE resource=? AND code_hash=? AND challenge=? AND access_hash IS NULL AND expires_at>unixepoch()`,
    )
      .bind(...tokens, codeHash, pkce)
      .run()
    if (!result.meta.changes) {
      // A valid code and verifier presented twice indicate a compromised grant.
      await env.DB.prepare(
        "DELETE FROM mcp_grants WHERE resource=? AND code_hash=? AND challenge=? AND access_hash IS NOT NULL",
      )
        .bind(resource, codeHash, pkce)
        .run()
      return failure("invalid_grant")
    }
  } else if (type === "refresh_token") {
    const previous = params.get("refresh_token")
    if (!previous) return failure("invalid_grant")
    const hash = await grantDigest(resource, "refresh", previous)
    const result = await env.DB.prepare(
      `UPDATE mcp_grants SET access_hash=?, access_expires_at=min(expires_at,unixepoch()+?), refresh_hash=?
       WHERE resource=? AND refresh_hash=? AND expires_at>unixepoch()
       RETURNING expires_at - unixepoch() AS remaining`,
    )
      .bind(...tokens, hash)
      .first<{ remaining: number }>()
    if (!result) {
      await env.DB.prepare(
        "DELETE FROM mcp_grants WHERE resource=? AND id=(SELECT grant_id FROM mcp_used_refresh WHERE token_hash=?)",
      )
        .bind(resource, hash)
        .run()
      return failure("invalid_grant")
    }
    return tokenResponse(access, refresh, Math.min(result.remaining, accessTTL))
  } else return failure("unsupported_grant_type")
  return tokenResponse(access, refresh, accessTTL)
}

function tokenResponse(access: string, refresh: string, expires: number) {
  return Response.json(
    {
      access_token: access,
      token_type: "Bearer",
      expires_in: expires,
      refresh_token: refresh,
      scope: mcpScope,
    },
    { headers: { ...noStore, Pragma: "no-cache" } },
  )
}

export async function oauth(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url)
  const { origin, pathname } = url
  if (!pathname.startsWith("/oauth/") && !pathname.startsWith("/.well-known/oauth-")) return null
  if (!isMcpOrigin(request, env)) return failure("not_found", 404)

  if (request.method === "GET") {
    if (pathname === metadataPath || pathname === metadataPath + "/mcp")
      return Response.json({
        resource: origin + "/mcp",
        authorization_servers: [origin],
        scopes_supported: [mcpScope],
        bearer_methods_supported: ["header"],
      })
    if (pathname === "/.well-known/oauth-authorization-server")
      return Response.json({
        issuer: origin,
        authorization_response_iss_parameter_supported: true,
        authorization_endpoint: origin + "/oauth/authorize",
        token_endpoint: origin + "/oauth/token",
        revocation_endpoint: origin + "/oauth/revoke",
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: [mcpScope],
      })
  }
  if (pathname === "/oauth/authorize") return authorize(request, env, url)
  if (pathname !== "/oauth/token" && pathname !== "/oauth/revoke") return failure("not_found", 404)
  if (request.method !== "POST") return failure("invalid_request", 405)
  const params = await readForm(request)
  if (!params) return failure("invalid_request")
  if (
    request.headers.has("Authorization") ||
    params.get("client_id") !== client ||
    params.has("client_secret") ||
    params.has("client_assertion")
  )
    return failure("invalid_client")
  if (pathname === "/oauth/token") return exchange(env, origin + "/mcp", params)

  const token = params.get("token")
  if (!token) return failure("invalid_request")
  const resource = origin + "/mcp"
  await env.DB.prepare(
    "DELETE FROM mcp_grants WHERE resource=? AND (access_hash=? OR refresh_hash=?)",
  )
    .bind(
      resource,
      await grantDigest(resource, "access", token),
      await grantDigest(resource, "refresh", token),
    )
    .run()
  return new Response(null, { status: 200, headers: noStore })
}
