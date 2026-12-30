import { lstatSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { validDomain } from "../src/address.ts"
import { isObject, isStringList, readText } from "../src/json.ts"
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
  ["export-routes", ["GET", "routes", "domain"]],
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
    if (command === "export-routes") {
      if (
        args.length !== 2 ||
        !validDomain(args[0]) ||
        !args[1].trim() ||
        args[1].startsWith("-") ||
        args[1].endsWith("/")
      )
        return null
    } else if (args.length !== 1 || !args[0]) return null
    const query = new URLSearchParams([[param, args[0]]])
    return { method, path: path + (path.includes("?") ? "&" : "?") + query }
  }
  if (command !== "events" && args.length) return null
  return { method, path }
}

const fileHelp = "Choose a new file in a writable private directory."
const maxBytes = 2 * 1024 * 1024
const limitHelp = "Route exports support up to 1,000 aliases, 50 rules and 2 MiB of JSON."

async function exportRoutes(response, domain, file) {
  if (response.status === 409)
    throw new Error("Check forwarding destinations on managed domains before exporting.")
  if (response.status === 413) throw new Error(limitHelp)
  if (!response.ok) throw new Error("Route export failed (HTTP " + response.status + ").")
  const text = await readText(response, maxBytes)
  if (text === null) throw new Error(limitHelp)
  let json, counts
  try {
    const { version, aliases, rules } = JSON.parse(text)
    if (version !== 1 || !Array.isArray(aliases) || !Array.isArray(rules)) throw new Error()
    counts = { aliases: aliases.length, rules: rules.length }
    // Copy only the forwarding fields for this domain. Never persist extra Worker metadata.
    const plan = {
      version,
      aliases: aliases.map(({ address, destinations, enabled, expiresAt }) => {
        if (
          !address.endsWith("@" + domain) ||
          !isStringList(destinations) ||
          typeof enabled !== "boolean" ||
          !(expiresAt === null || Number.isSafeInteger(expiresAt))
        )
          throw new Error()
        return { address, destinations, enabled, expiresAt }
      }),
      rules: rules.map(({ domain: scope, kind, pattern, target, priority, enabled }) => {
        if (
          scope !== domain ||
          !target.endsWith("@" + domain) ||
          !["catchall", "regex", "wildcard"].includes(kind) ||
          typeof pattern !== "string" ||
          !Number.isInteger(priority) ||
          typeof enabled !== "boolean"
        )
          throw new Error()
        return { domain, kind, pattern, target, priority, enabled }
      }),
    }
    json = JSON.stringify(plan, null, 2) + "\n"
  } catch {
    throw new Error("Unexpected route export. Check the Worker version and domain.")
  }
  if (!counts.aliases) throw new Error("No aliases to export for this domain.")
  if (counts.aliases > 1000 || counts.rules > 50 || Buffer.byteLength(json) > maxBytes)
    throw new Error(limitHelp)
  try {
    writeFileSync(file, json, { flag: "wx", mode: 0o600 })
  } catch {
    throw new Error(fileHelp)
  }
  console.log(JSON.stringify(counts))
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  const target = adminTarget(command, args)
  if (!target) {
    console.error("Usage: node scripts/admin.mjs <" + [...commands.keys()].join("|") + ">")
    console.error(
      "Provide JSON on stdin for changes. Use events key=value, dns|rules|dmarc example.com or resolve|preview-delete user@example.com.",
    )
    console.error("Use export-routes example.org NEW_FILE to save a private forwarding inventory.")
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
  const exporting = command === "export-routes"
  const signIn = exporting
    ? "Approve a fresh CLI session and set OWNMX_SESSION."
    : sessionHelp(origin)
  if (!token) throw new Error(signIn)
  if (exporting) {
    try {
      if (
        !statSync(dirname(args[1])).isDirectory() ||
        lstatSync(args[1], { throwIfNoEntry: false })
      )
        throw new Error()
    } catch {
      throw new Error(fileHelp)
    }
  }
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
  }).catch((error) => {
    if (exporting) throw new Error("Could not reach the Worker for route export.")
    throw error
  })
  if (response.status === 401) throw new Error(signIn)
  if (exporting) {
    await exportRoutes(response, args[0].toLowerCase(), args[1])
    return
  }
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
