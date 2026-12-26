// Narrow untrusted API and database JSON before using its fields.
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

// Limit bytes as they arrive. A Content-Length header can be absent on streamed requests.
export async function readText(
  message: Request | Response,
  maxBytes: number,
): Promise<string | null> {
  if (!message.body) return ""
  if (Number(message.headers.get("content-length")) > maxBytes) {
    void message.body.cancel().catch(() => {})
    return null
  }
  const reader = message.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let size = 0
  let text = ""
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- Consume byte chunks in stream order.
      const chunk = await reader.read()
      if (chunk.done) return text + decoder.decode()
      size += chunk.value.byteLength
      if (size > maxBytes) break
      text += decoder.decode(chunk.value, { stream: true })
    }
  } catch {
    // Invalid UTF-8 or an interrupted stream.
  } finally {
    reader.releaseLock()
  }
  void message.body.cancel().catch(() => {})
  return null
}
