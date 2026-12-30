import { validDomain } from "./address.ts"
import { configured, type Provider } from "./delivery.ts"
import { eventNames } from "./event-types.ts"
import { listEvents, pageSize } from "./journal.ts"
import { domains, managed, type Env } from "./core.ts"
import { mcpScope } from "./oauth.ts"
import { previewRecipient } from "./rules.ts"

function schema(properties: object, required = Object.keys(properties)) {
  return { type: "object", properties, required, additionalProperties: false }
}
const string = { type: "string" }
const boolean = { type: "boolean" }
const count = { type: "integer", minimum: 0 }
const itemPage = {
  limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
  cursor: {
    ...string,
    description: "Pass nextCursor from the previous page with the same filters.",
  },
}
const nextCursor = { type: ["string", "null"] }
const aliasItem = schema({
  address: string,
  enabled: boolean,
  destinationCount: count,
  sendApi: boolean,
  sendSmtp: boolean,
  provider: { enum: ["cloudflare", "ses", null] },
})
const eventItem = schema({
  eventId: string,
  name: { enum: eventNames },
  timestamp: string,
  data: schema({ alias: string, action: string, succeeded: count, failed: count }),
  cursor: { type: "null" },
})
const securitySchemes = [{ type: "oauth2", scopes: [mcpScope] }]
const readOnly = {
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  securitySchemes,
  _meta: { securitySchemes },
}

export const tools = [
  {
    name: "get_status",
    title: "Get routing status",
    description:
      "Check managed domains, alias counts and configured Worker sending providers. Direct SMTP and inbox delivery are not observable here.",
    inputSchema: schema({}),
    outputSchema: schema({
      domains: { type: "array", items: string },
      aliases: count,
      enabled: count,
      providers: schema({ cloudflare: boolean, ses: boolean }),
      smtp: boolean,
    }),
    ...readOnly,
  },
  {
    name: "list_aliases",
    title: "List routing aliases",
    description:
      "List managed addresses, configured enable switches, destination counts, providers and Worker sending permissions. A switch cannot confirm routing or delivery. Excludes destination addresses and credentials.",
    inputSchema: schema(itemPage, []),
    outputSchema: schema({ aliases: { type: "array", items: aliasItem }, nextCursor }),
    ...readOnly,
  },
  {
    name: "preview_route",
    title: "Preview inbound routing",
    description:
      "Check which alias would handle a recipient if mail reaches OwnMX. A match needs an enabled target and no loop block. Sends no mail and cannot confirm provider routing or delivery.",
    inputSchema: schema({
      address: { ...string, maxLength: 254, description: "Full recipient on a managed domain" },
    }),
    outputSchema: schema({
      match: { enum: ["exact", "wildcard", "regex", "catchall", "none"] },
      target: { type: ["string", "null"], description: "Managed alias or null for no match" },
      enabled: boolean,
      blocked: { enum: ["loop", null] },
    }),
    ...readOnly,
  },
  {
    name: "list_events",
    title: "List recent routing events",
    description:
      "Browse the last seven days (up to 1,000 events), newest first. Partial failures are mail.failed. Counts describe forwarding or provider acceptance, not delivery to inboxes.",
    inputSchema: schema(
      {
        ...itemPage,
        alias: { ...string, description: "Exact managed address" },
        name: { type: "string", enum: eventNames },
      },
      [],
    ),
    outputSchema: schema({ events: { type: "array", items: eventItem }, nextCursor }),
    ...readOnly,
  },
]

interface AliasSummary {
  address: string
  enabled: number
  destinationCount: number
  provider: Provider | null
  sendApi: number
  sendSmtp: number
}

// Select only the fields the client can read. Do not load destination lists or SMTP digests.
async function listAliases(env: Env, args: Record<string, unknown>) {
  const limit = pageSize(args.limit)
  const cursor = args.cursor === undefined ? "" : args.cursor
  if (!limit || typeof cursor !== "string" || (args.cursor !== undefined && !managed(env, cursor)))
    return null
  const { results } = await env.DB.prepare(
    `SELECT address, enabled, json_array_length(destinations) AS destinationCount, provider, send_api AS sendApi, send_smtp AS sendSmtp
     FROM effective_aliases WHERE address > ? AND substr(address,instr(address,'@')+1)
     IN (SELECT value FROM json_each(?)) ORDER BY address LIMIT ?`,
  )
    .bind(cursor, JSON.stringify(domains(env)), limit + 1)
    .all<AliasSummary>()
  const aliases = results
    .slice(0, limit)
    .map(({ address, enabled, destinationCount, provider, sendApi, sendSmtp }) => ({
      address,
      enabled: !!enabled,
      destinationCount,
      provider,
      sendApi: sendApi === 1,
      sendSmtp: sendSmtp === 1,
    }))
  return { aliases, nextCursor: results.length > limit ? (aliases.at(-1)?.address ?? null) : null }
}

async function status(env: Env) {
  const names = domains(env)
  const counts = await env.DB.prepare(
    `SELECT COUNT(*) AS aliases, COALESCE(SUM(enabled),0) AS enabled FROM effective_aliases
    WHERE substr(address,instr(address,'@')+1) IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(names))
    .first<{ aliases: number; enabled: number }>()
  return {
    domains: names,
    aliases: counts?.aliases ?? 0,
    enabled: counts?.enabled ?? 0,
    providers: { cloudflare: configured(env, "cloudflare"), ses: configured(env, "ses") },
    smtp: !!env.SMTP_TLS_HOST && validDomain(env.SMTP_TLS_HOST),
  }
}

export async function callTool(env: Env, name: string, args: Record<string, unknown>) {
  const tool = tools.find((entry) => entry.name === name)
  if (!tool || Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key)))
    return null
  switch (name) {
    case "get_status":
      return status(env)
    case "list_aliases":
      return listAliases(env, args)
    case "preview_route": {
      if (typeof args.address !== "string" || !managed(env, args.address)) return null
      const { match, target, enabled, blocked } = await previewRecipient(env, args.address)
      return { match, target, enabled, blocked: blocked ?? null }
    }
    case "list_events": {
      const page = await listEvents(env, args)
      return page && { events: page.events, nextCursor: page.nextCursor }
    }
    default:
      return null
  }
}
