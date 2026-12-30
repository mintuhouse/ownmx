// Read-only OwnMX MCP client. Keep the endpoint independent of the credential file.
import { readText } from "../src/json.ts"
import { mcpScope } from "../src/oauth.ts"

const protocolVersion = "2025-11-25"
const usage = "Use node examples/check-failures.mjs --demo or --live with a grant on stdin."

class CheckError extends Error {}
function requireValid(
  ok,
  message = "Incomplete event history. Check the Worker version and retry.",
) {
  if (!ok) throw new CheckError(message)
}

function countFailure(summary, event) {
  const { action, succeeded, failed } = event.data
  requireValid(
    event.name === "mail.failed" &&
      typeof action === "string" &&
      Number.isSafeInteger(failed) &&
      failed > 0 &&
      Number.isSafeInteger(succeeded) &&
      succeeded >= 0,
  )
  if (action === "submit") summary.submissions++
  else if (/^forward(_(regex|wildcard|catchall))?$/.test(action)) summary.forwards++
  else if (/^blocked_loop(_(regex|wildcard|catchall))?$/.test(action)) summary.blockedLoops++
  else throw new CheckError("Unrecognized failure. Check Activity for details.")
  if (succeeded > 0) summary.partial++
  summary.failures++
}

export async function checkFailures(origin, grant, fetcher = fetch) {
  requireValid(
    URL.canParse(origin) &&
      new URL(origin).protocol === "https:" &&
      new URL(origin).origin === origin,
    "Set OWNMX_ORIGIN to your exact HTTPS Worker origin.",
  )
  const endpoint = origin + "/mcp"
  requireValid(
    grant?.resource === endpoint &&
      grant.scope === mcpScope &&
      typeof grant.token === "string" &&
      /^[a-zA-Z0-9_-]{43}$/.test(grant.token) &&
      Number.isSafeInteger(grant.expiresAt) &&
      grant.expiresAt > Date.now() / 1000,
    "Use an unexpired read-only grant for this Worker.",
  )
  const signal = AbortSignal.timeout(30000)
  let sequence = 0
  async function rpc(method, params) {
    const id = method === "notifications/initialized" ? undefined : ++sequence
    const response = await fetcher(endpoint, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        Authorization: "Bearer " + grant.token,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": protocolVersion,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    })
    if (response.status === 401)
      throw new CheckError("The grant was rejected. Request a fresh grant.")
    if (!id) {
      requireValid(response.status === 202)
      return null
    }
    requireValid(response.status === 200)
    const text = await readText(response, 128 * 1024)
    requireValid(text)
    const reply = JSON.parse(text)
    requireValid(
      reply.jsonrpc === "2.0" &&
        reply.id === id &&
        !reply.error &&
        reply.result &&
        !reply.result.isError,
    )
    return reply.result
  }

  const server = await rpc("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "ownmx-check-failures", version: "1" },
  })
  requireValid(server.protocolVersion === protocolVersion && server.capabilities?.tools)
  await rpc("notifications/initialized", {})
  const summary = { failures: 0, forwards: 0, submissions: 0, blockedLoops: 0, partial: 0 }
  const seen = new Set()
  let cursor
  // OwnMX retains at most 1,000 events. A failed page invalidates the entire result.
  for (let page = 0; page < 20; page++) {
    // oxlint-disable-next-line no-await-in-loop -- Each request needs the previous page's cursor.
    const result = await rpc("tools/call", {
      name: "list_events",
      arguments: { name: "mail.failed", limit: 50, cursor },
    })
    const { events, nextCursor } = result.structuredContent
    requireValid(Array.isArray(events) && events.length <= 50)
    for (const event of events) {
      requireValid(typeof event.eventId === "string" && event.eventId && !seen.has(event.eventId))
      seen.add(event.eventId)
      countFailure(summary, event)
    }
    if (nextCursor === null) return summary
    requireValid(
      events.length &&
        typeof nextCursor === "string" &&
        /^[1-9]\d{0,15}$/.test(nextCursor) &&
        Number.isSafeInteger(Number(nextCursor)) &&
        (!cursor || Number(nextCursor) < Number(cursor)),
    )
    cursor = nextCursor
  }
  throw new CheckError("Too many pages. Check Activity for details.")
}

// Exercise the same protocol and database entirely in memory.
async function demo() {
  const { localMcp } = await import("../test/support/mcp.mjs")
  const { record } = await import("../src/journal.ts")
  const origin = "https://worker.example.org"
  const { env, grant, fetcher } = await localMcp(origin)
  try {
    await record(env, undefined, "shop@example.org", "forward", 1, 1, "wildcard")
    await record(env, undefined, "shop@example.org", "blocked_loop", 0, 1)
    await record(env, undefined, "hello@example.org", "submit", 0, 1)
    return await checkFailures(origin, grant, fetcher)
  } finally {
    env.DB.close()
  }
}

async function main() {
  const [mode, ...extra] = process.argv.slice(2)
  if (mode === "--help") {
    console.log(usage)
    return
  }
  requireValid(!extra.length && (mode === "--demo" || mode === "--live"), usage)
  if (mode === "--demo") {
    console.log(JSON.stringify({ demo: true, ...(await demo()) }))
    return
  }
  requireValid(!process.stdin.isTTY, "Pass the grant JSON on standard input.")
  let input = ""
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    input += chunk
    requireValid(input.length <= 4096, "Expected a small grant JSON object.")
  }
  const summary = await checkFailures(process.env.OWNMX_ORIGIN, JSON.parse(input))
  console.log(JSON.stringify(summary))
  if (summary.failures) process.exitCode = 1
}

if (import.meta.main)
  main().catch((error) => {
    // Raw network errors and provider responses can include private identifiers.
    console.error(
      error instanceof CheckError
        ? error.message
        : "Could not read failures. Check the grant and connection.",
    )
    process.exitCode = 2
  })
