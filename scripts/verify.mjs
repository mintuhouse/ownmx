// Opt-in deployment probe. The only write is a temporary read-only grant.
import { advertisesReadOnly, cliSession, sessionHelp } from "./admin.mjs"
import { mcpScope } from "../src/oauth.ts"

class ProbeError extends Error {}

function check(ok, step) {
  if (!ok) throw new ProbeError(step)
}

export async function verifyDeployment(argv, env) {
  const publicOnly = argv[0] === "--public"
  const positional = publicOnly ? argv.slice(1) : argv
  const origin = positional[0] ?? env.OWNMX_ORIGIN
  const session = publicOnly ? null : cliSession(env)
  const resource = origin + "/mcp"

  async function request(path, options = {}, status = 200) {
    const response = await fetch(origin + path, {
      ...options,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    })
    if (path === "/api/mcp/grants" && response.status === 401 && status !== 401)
      throw new ProbeError(sessionHelp(origin))
    check(
      Array.isArray(status) ? status.includes(response.status) : response.status === status,
      path + " returned HTTP " + response.status + " (expected " + status + ")",
    )
    return response
  }

  async function grant(method, body, status) {
    const result = await request(
      "/api/mcp/grants",
      {
        method,
        headers: { authorization: "Bearer " + session, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      status,
    )
    return result.json()
  }

  async function rpc(token, method, params = {}, status = 200) {
    const response = await request(
      "/mcp",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      },
      status,
    )
    if (status !== 200) return null
    const data = await response.json()
    check(data.id === 1 && data.result, "MCP " + method + " failed")
    return data.result
  }

  check(
    positional.length <= 1 &&
      URL.canParse(origin) &&
      new URL(origin).protocol === "https:" &&
      new URL(origin).origin === origin,
    "Pass the exact HTTPS Worker origin without a path or set OWNMX_ORIGIN.",
  )
  if (!publicOnly) check(session, sessionHelp(origin))
  const login = await request("/api/cloudflare/login?returnTo=%2F%23domains", {}, 302)
  const redirect = new URL(login.headers.get("location"))
  check(
    redirect.origin === "https://dash.cloudflare.com" &&
      redirect.pathname === "/oauth2/auth" &&
      redirect.searchParams.get("redirect_uri") === origin + "/api/cloudflare/callback" &&
      redirect.searchParams.get("code_challenge_method") === "S256" &&
      !!redirect.searchParams.get("state") &&
      !!redirect.searchParams.get("client_id"),
    "Cloudflare sign-in redirect",
  )
  await Promise.all(
    ["/api/state", "/api/cloudflare/domains", "/api/mcp/grants"].map((path) =>
      request(path, {}, 401),
    ),
  )
  console.log("Verified sign-in redirect and admin access controls")
  const issuer = await request(
    "/.well-known/oauth-authorization-server",
    {},
    publicOnly ? [200, 404] : 200,
  )
  if (issuer.status === 404) {
    await request("/.well-known/oauth-protected-resource/mcp", {}, 404)
    await request("/mcp", {}, 404)
    console.log("MCP is disabled.")
    return
  }
  const response = await request("/mcp", {}, 401)
  const challenge = response.headers.get("www-authenticate")
  check(
    challenge?.includes(origin + "/.well-known/oauth-protected-resource/mcp") &&
      challenge.includes('scope="' + mcpScope + '"'),
    "Resource challenge",
  )
  const protection = await (await request("/.well-known/oauth-protected-resource/mcp")).json()
  const server = await issuer.json()
  check(
    protection.resource === resource &&
      protection.authorization_servers?.[0] === origin &&
      advertisesReadOnly(protection) &&
      advertisesReadOnly(server) &&
      server.issuer === origin &&
      server.authorization_response_iss_parameter_supported,
    "Discovery",
  )
  check(
    server.authorization_endpoint === origin + "/oauth/authorize" &&
      server.token_endpoint === origin + "/oauth/token",
    "OAuth endpoints",
  )
  console.log("Verified MCP challenge and OAuth discovery")
  if (publicOnly) return
  const { id, token, scope, resource: audience } = await grant("POST", { expiresIn: 60 }, 201)
  try {
    check(id && token && scope === mcpScope && audience === resource, "Personal grant")
    const init = await rpc(token, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "ownmx-verify", version: "1" },
    })
    check(init.capabilities?.tools, "Tool discovery")
    const { tools } = await rpc(token, "tools/list")
    const expected = ["get_status", "list_aliases", "list_events", "preview_route"]
    check(
      tools.length === expected.length &&
        expected.every((name) =>
          tools.some((tool) => tool.name === name && tool.annotations?.readOnlyHint),
        ),
      "Read-only tools",
    )
    const call = async (name, args = {}) =>
      (await rpc(token, "tools/call", { name, arguments: args })).structuredContent
    const [stats, aliases, events] = await Promise.all([
      call("get_status"),
      call("list_aliases", { limit: 1 }),
      call("list_events", { limit: 1 }),
    ])
    check(
      Number.isInteger(stats.aliases) &&
        Array.isArray(events.events) &&
        Array.isArray(aliases.aliases),
      "Structured output",
    )
    check(
      aliases.aliases.every((row) =>
        Object.keys(row).every((key) =>
          ["address", "enabled", "provider", "destinationCount", "sendApi", "sendSmtp"].includes(
            key,
          ),
        ),
      ),
      "Alias redaction",
    )
    if (stats.domains.length) {
      const address = aliases.aliases[0]?.address ?? "probe@" + stats.domains[0]
      const preview = await call("preview_route", { address })
      check(
        Object.keys(preview).toSorted().join(",") === "blocked,enabled,match,target" &&
          (!aliases.aliases.length || (preview.match === "exact" && preview.target === address)),
        "Route preview",
      )
    }
    if (init.capabilities.events) {
      const definitions = await rpc(token, "events/list")
      check(
        definitions.events.length === 4 &&
          definitions.events.every((event) => event.delivery.includes("webhook")),
        "Event definitions",
      )
      console.log("Verified four webhook definitions")
    }
    await request("/api/state", { headers: { authorization: "Bearer " + token } }, 401)
    console.log("Verified four read-only tools and admin isolation")
  } finally {
    const result = await grant("DELETE", { id }, 200)
    check(result.revoked, "Probe grant revocation")
    await rpc(token, "ping", {}, 401)
  }
  console.log("Verified grant revocation.")
}

if (import.meta.main)
  verifyDeployment(process.argv.slice(2), process.env).catch((error) => {
    console.error(
      process.argv[2] === "--public"
        ? "Public check failed."
        : "Probe failed. Review active grants before retrying.",
      error instanceof ProbeError ? error.message : "Unexpected response or network error.",
    )
    process.exitCode = 1
  })
