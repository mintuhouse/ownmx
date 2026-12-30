import { validAddress, validDomain } from "./address.ts"
import type { DeliveryEnv, Provider } from "./delivery.ts"
import { isStringList } from "./json.ts"

export interface Alias {
  address: string
  destinations: string
  enabled: number
  provider: Provider | null
  send_api: number
  send_smtp: number
  secret: string | null
  expires_at: number | null
}

interface Statement {
  bind(...args: (string | number | null)[]): Statement
  first<T = Alias>(): Promise<T | null>
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Mirrors D1's per-query row type.
  all<T = Alias>(): Promise<{ results: T[] }>
  run(): Promise<{ meta: { changes: number } }>
}

export interface Env extends DeliveryEnv {
  DB: { prepare(sql: string): Statement }
  DOMAINS?: string
  // Request-local, populated by withDomains. Static names are never removable.
  importedDomains?: string[]
  CF_ADMIN_ORIGIN?: string
  CF_ADMIN_ID?: string
  CF_CLIENT_ID?: string
  SESSION_SECRET: string
  MCP_ORIGIN?: string
  MCP_WEBHOOK_ORIGINS?: string
  SMTP_TLS_HOST?: string
}

export function domains(env: Env) {
  return [
    ...new Set(
      (env.DOMAINS ?? "")
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(validDomain),
    ),
  ]
}

export function managed(env: Env, address: string) {
  return (
    validAddress(address) &&
    domains(env).includes(address.slice(address.indexOf("@") + 1).toLowerCase())
  )
}

export async function lookup(env: Env, address: string) {
  if (!managed(env, address)) return null
  return env.DB.prepare("SELECT * FROM effective_aliases WHERE address = ?")
    .bind(address.toLowerCase())
    .first()
}

export function readDestinations(row: Pick<Alias, "destinations">) {
  const parsed: unknown = JSON.parse(row.destinations)
  if (!isStringList(parsed) || !parsed.length || !parsed.every(validAddress))
    throw new Error("Invalid destinations")
  return parsed
}

export async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}

export function equal(a: string, b: string) {
  if (a.length !== b.length) return false
  let difference = 0
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return difference === 0
}

export function randomSecret() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}
