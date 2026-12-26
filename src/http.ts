import { readText } from "./json.ts"

export const json = (body: object, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } })
export const error = (message: string, status = 400) => json({ error: message }, status)

export async function readJson(request: Request, maxBytes: number) {
  const raw = await readText(request, maxBytes)
  if (raw === null) return { status: 413 }
  try {
    const value: unknown = JSON.parse(raw)
    return { value }
  } catch {
    return { status: 400 }
  }
}

// Endpoints with one validation error for all unreadable bodies still need
// to distinguish missing input (undefined) from the JSON value null.
export async function jsonValue(request: Request, maxBytes: number) {
  const result = await readJson(request, maxBytes).catch(() => null)
  return result?.value
}
