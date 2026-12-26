import { eventRequest } from "./events.ts"
import { isObject, readText } from "./json.ts"
import type { Env } from "./core.ts"
import { withDomains } from "./cloudflare-domains.ts"
import { authenticateMcp, challenge, isMcpOrigin } from "./oauth.ts"
import { callTool, tools } from "./tools.ts"

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"]
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
const invalid = { error: { code: -32602, message: "Invalid parameters" } }
const missing = { error: { code: -32601, message: "Method not found" } }

async function dispatch(env: Env, owner: string, method: string, params: Record<string, unknown>) {
  switch (method) {
    case "initialize": {
      const version = params.protocolVersion
      if (
        typeof version !== "string" ||
        !isObject(params.capabilities) ||
        !isObject(params.clientInfo)
      )
        return invalid
      return {
        result: {
          protocolVersion: versions.includes(version) ? version : versions[0],
          capabilities: env.MCP_WEBHOOK_ORIGINS ? { tools: {}, events: {} } : { tools: {} },
          serverInfo: { name: "ownmx", title: "OwnMX", version: "1.0.0" },
          instructions:
            "Read-only routing metadata. Direct provider SMTP bypasses OwnMX. The server has no inbox or message contents.",
        },
      }
    }
    case "ping":
      return { result: {} }
    case "tools/list":
      return params.cursor === undefined || params.cursor === null ? { result: { tools } } : invalid
    case "tools/call": {
      const args = params.arguments === undefined ? {} : params.arguments
      if (typeof params.name !== "string" || !isObject(args)) return invalid
      const output = await callTool(env, params.name, args)
      return output
        ? {
            result: {
              content: [{ type: "text", text: JSON.stringify(output) }],
              structuredContent: output,
            },
          }
        : invalid
    }
    case "events/list":
    case "events/subscribe":
    case "events/unsubscribe":
      return env.MCP_WEBHOOK_ORIGINS ? eventRequest(env, owner, method, params) : missing
    default:
      return missing
  }
}

function rpc(id: string | number | null, payload: object, status = 200) {
  return Response.json({ jsonrpc: "2.0", id, ...payload }, { status, headers })
}

// Stateless Streamable HTTP. Every request is authorized independently.
// Replies are single JSON documents. ChatGPT delivers events via webhooks.
export async function mcp(request: Request, env: Env) {
  if (!isMcpOrigin(request, env)) return new Response(null, { status: 404, headers })
  const origin = request.headers.get("Origin")
  if (origin !== null && origin !== env.MCP_ORIGIN && origin !== "https://chatgpt.com")
    return new Response(null, { status: 403, headers })
  const owner = await authenticateMcp(request, env)
  if (!owner) return challenge(env)
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { ...headers, Allow: "POST" } })
  const version = request.headers.get("MCP-Protocol-Version")
  if (version !== null && !versions.includes(version)) return rpc(null, invalid, 400)
  if (
    request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    return new Response(null, { status: 415, headers })
  const accept = request.headers.get("Accept")
  if (
    accept &&
    !accept
      .split(",")
      .some((item) =>
        ["application/json", "application/*", "*/*"].includes(
          item.split(";")[0]?.trim().toLowerCase() ?? "",
        ),
      )
  )
    return new Response(null, { status: 406, headers })
  const raw = await readText(request, 32768)
  if (raw === null) return new Response(null, { status: 413, headers })
  let message: unknown
  try {
    message = JSON.parse(raw)
  } catch {
    return rpc(null, { error: { code: -32700, message: "Parse error" } }, 400)
  }
  if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string")
    return rpc(null, { error: { code: -32600, message: "Invalid request" } }, 400)
  const { id, method } = message
  // Never execute a method with side effects when no response was requested.
  if (id === undefined) return new Response(null, { status: 202, headers })
  if (typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id)))
    return rpc(null, { error: { code: -32600, message: "Invalid request" } }, 400)
  const params = message.params === undefined ? {} : message.params
  if (!isObject(params)) return rpc(id, invalid)
  try {
    return rpc(id, await dispatch(await withDomains(env), owner, method, params))
  } catch {
    return rpc(id, { error: { code: -32603, message: "Internal error" } })
  }
}
