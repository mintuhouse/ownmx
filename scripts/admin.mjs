import { readFileSync } from "node:fs"
import { isObject } from "../src/json.ts"
import { mcpScope } from "../src/oauth.ts"

export function advertisesReadOnly(metadata) {
  const scopes = metadata?.scopes_supported
  return Array.isArray(scopes) && scopes.length === 1 && scopes[0] === mcpScope
}

const commands = new Map([
  ["state", ["GET", "state"]],
  ["events", ["GET", "events"]],
  ["dns", ["GET", "dns", "domain"]],
  ["rules", ["GET", "rules", "domain"]],
  ["resolve", ["GET", "resolve", "address"]],
  ["preview-delete", ["GET", "resolve?preview=delete", "address"]],
  ["dmarc", ["GET", "dmarc", "domain"]],
  ["create-rule", ["POST", "rules"]],
  ["update-rule", ["PUT", "rules"]],
  ["delete-rule", ["DELETE", "rules"]],
  ["create", ["POST", "aliases"]],
  ["update", ["PUT", "aliases"]],
  ["permissions", ["PATCH", "aliases"]],
  ["status", ["PATCH", "aliases"]],
  ["delete", ["DELETE", "aliases"]],
  ["rotate-password", ["POST", "password"]],
  ["revoke-password", ["DELETE", "password"]],
  ["send", ["POST", "send"]],
  ["grants", ["GET", "mcp/grants"]],
  ["grant", ["POST", "mcp/grants"]],
  ["revoke", ["DELETE", "mcp/grants"]],
])

export function cliSession(env) {
  const token = env.OWNMX_SESSION
  return typeof token === "string" &&
    token !== env.SESSION_SECRET &&
    token.length >= 32 &&
    token.length <= 4000 &&
    /^ownmx_cli_[a-zA-Z0-9+/]+={0,2}$/.test(token)
    ? token
    : null
}

export function sessionHelp(origin) {
  return (
    "Open " +
    origin +
    "/api/cli, approve with Cloudflare and set OWNMX_SESSION. Sessions last up to 15 minutes."
  )
}

export function adminTarget(command, args) {
  const target = commands.get(command)
  if (!target) return null
  const [method, path, param] = target
  if (param) {
    if (args.length !== 1 || !args[0]) return null
    const query = new URLSearchParams([[param, args[0]]])
    return { method, path: path + (path.includes("?") ? "&" : "?") + query }
  }
  if (command !== "events" && args.length) return null
  return { method, path }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const target = adminTarget(command, args)
  if (!target) {
    console.error("Usage: node scripts/admin.mjs <" + [...commands.keys()].join("|") + ">")
    console.error(
      "Provide JSON on stdin for changes. Use events key=value, dns|rules|dmarc example.com or resolve|preview-delete user@example.com.",
    )
    process.exitCode = command === "--help" ? 0 : 1
    return
  }
  const origin = process.env.OWNMX_ORIGIN
  const token = cliSession(process.env)
  if (
    !URL.canParse(origin) ||
    new URL(origin).protocol !== "https:" ||
    new URL(origin).origin !== origin
  )
    throw new Error("Set OWNMX_ORIGIN to the exact HTTPS origin without a trailing slash.")
  if (!token) throw new Error(sessionHelp(origin))
  const { method, path } = target
  const url = new URL("/api/" + path, origin)
  for (const arg of command === "events" ? args : []) {
    const i = arg.indexOf("=")
    if (i < 1 || !["alias", "domain", "cursor", "after", "limit", "name"].includes(arg.slice(0, i)))
      throw new Error(
        "Use events [domain=...] [name=...] [alias=...] [limit=...] [after=...|cursor=...]",
      )
    url.searchParams.append(arg.slice(0, i), arg.slice(i + 1))
  }
  if ((command === "grant" || command === "rotate-password") && process.stdout.isTTY)
    throw new Error("Redirect this one-time credential to a protected file or pipe.")
  let body
  if (method !== "GET") {
    if (process.stdin.isTTY) throw new Error("Provide a JSON object on stdin.")
    try {
      const input = JSON.parse(readFileSync(0, "utf8"))
      if (!isObject(input)) throw new Error()
      body = JSON.stringify(input)
    } catch {
      throw new Error("Expected a JSON object on stdin.")
    }
  }
  const response = await fetch(url, {
    method,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...(command === "send" && process.env.OWNMX_IDEMPOTENCY_KEY !== undefined
        ? { "Idempotency-Key": process.env.OWNMX_IDEMPOTENCY_KEY }
        : {}),
    },
  })
  if (response.status === 401) throw new Error(sessionHelp(origin))
  const data = await response.json().catch(() => {
    throw new Error("Unexpected Worker response. Check OWNMX_ORIGIN.")
  })
  if (!response.ok)
    throw new Error("HTTP " + response.status + " " + (data.error ?? "Request failed"))
  console.log(JSON.stringify(data))
}
if (import.meta.main)
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
