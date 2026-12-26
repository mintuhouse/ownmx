import { readText } from "./json.ts"

const limit = 1024 * 1024

function invalid(): never {
  throw new Error("Invalid or oversized aggregate report")
}

// Cloudflare MX prepends its own Authentication-Results. Headers.get() would
// merge later fields supplied by the sender. Parse only the first raw field.
function authenticated(message: string) {
  const end = message.indexOf("\n\n")
  if (end < 0 || end > 32768) return false
  const line = message
    .slice(0, end)
    .replace(/\n[ \t]+/g, " ")
    .split("\n")
    .find((item) => /^authentication-results[ \t]*:/i.test(item))
  if (!line || !/^authentication-results:/i.test(line)) return false
  const raw = line.slice(line.indexOf(":") + 1)
  // Only top-level semicolons separate RFC 8601 method results.
  let depth = 0
  let quoted = false
  let clean = ""
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === "\\" && (depth || quoted)) {
      i++
      continue
    }
    if (ch === '"' && !depth) {
      quoted = !quoted
      clean += '"'
    } else if (ch === "(" && !quoted) {
      depth++
      clean += " "
    } else if (ch === ")" && !quoted) {
      if (--depth < 0) return false
    } else if (!depth && !quoted) clean += ch
  }
  if (depth || quoted) return false
  const [server, ...methods] = clean.split(";").map((item) => item.trim().toLowerCase())
  const dmarc = methods.filter((item) => /^dmarc\b/.test(item))
  return (
    server === "mx.cloudflare.net" &&
    dmarc.length === 1 &&
    /^dmarc[ \t]*=[ \t]*pass(?:[ \t]|$)/.test(dmarc[0] ?? "")
  )
}

// Accept one XML part only. Bound the traversal before decoding any attachment.
function attachment(message: string) {
  let count = 0
  const parts: { body: string; encoding: string }[] = []
  function visit(part: string, depth: number) {
    if (++count > 16 || depth > 3) invalid()
    const end = part.indexOf("\n\n")
    if (end < 1 || end > 32768) invalid()
    const headers = new Map<string, string>()
    for (const line of part
      .slice(0, end)
      .replace(/\n[ \t]+/g, " ")
      .split("\n")) {
      const colon = line.indexOf(":")
      const key = line.slice(0, colon).toLowerCase()
      if (!key.startsWith("content-")) continue
      if (colon < 1 || headers.has(key)) invalid()
      headers.set(key, line.slice(colon + 1).trim())
    }
    const type = headers.get("content-type") ?? ""
    const body = part.slice(end + 2)
    const encoding = headers.get("content-transfer-encoding")?.toLowerCase() ?? "7bit"
    if (/^multipart\//i.test(type)) {
      const match = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(type)
      const boundary = match?.[1] ?? match?.[2]
      if (!boundary || !/^[\x20-\x7e]{1,70}$/.test(boundary)) invalid()
      const sections = ("\n" + body).split("\n--" + boundary, 19)
      for (const section of sections.slice(1)) {
        if (/^--[ \t]*(?:\n|$)/.test(section)) return
        if (!/^[ \t]*\n/.test(section)) invalid()
        visit(section.slice(section.indexOf("\n") + 1), depth + 1)
      }
      invalid()
    }
    const disposition = headers.get("content-disposition") ?? ""
    if (
      /^(?:application\/(?:xml|(?:x-)?gzip|(?:x-)?zip(?:-compressed)?|octet-stream)|text\/xml)\s*(?:;|$)/i.test(
        type,
      ) ||
      /;\s*(?:file)?name\s*=\s*"?[^\s";][^";]*\.(?:xml|gz|zip)"?\s*(?:;|$)/i.test(
        type + ";" + disposition,
      )
    )
      parts.push({ body, encoding })
  }
  visit(message, 0)
  if (parts.length !== 1 || !parts[0]) invalid()
  const { body, encoding } = parts[0]
  if (encoding === "base64") {
    const decoded = atob(body)
    const bytes = new Uint8Array(decoded.length)
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
    return bytes
  }
  if (!["7bit", "8bit", "binary"].includes(encoding)) invalid()
  return new TextEncoder().encode(body)
}

// ZIP is never extracted to disk. Require exactly one local file and a matching
// central directory. Reject encryption, ZIP64, split volumes and nested archives.
function unzip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const u16 = (i: number) => view.getUint16(i, true)
  const u32 = (i: number) => view.getUint32(i, true)
  const end = bytes.length - 22
  if (
    end < 76 ||
    u32(end) !== 0x06054b50 ||
    u32(end + 4) ||
    u32(end + 8) !== 0x00010001 ||
    u16(end + 20)
  )
    invalid()
  const dir = u32(end + 16)
  const method = u16(8)
  const flags = u16(6)
  const start = 30 + u16(26) + u16(28)
  const length = u32(dir + 20)
  const size = u32(dir + 24)
  const crc = u32(dir + 16)
  const descriptor = dir - start - length
  if (
    u32(0) !== 0x04034b50 ||
    u32(dir) !== 0x02014b50 ||
    dir + u32(end + 12) !== end ||
    dir + 46 + u16(dir + 28) + u16(dir + 30) + u16(dir + 32) !== end ||
    u32(dir + 42) ||
    u16(dir + 34) ||
    u16(dir + 8) !== flags ||
    flags & ~0x80e ||
    u16(dir + 10) !== method ||
    !size ||
    size > limit ||
    u16(26) !== u16(dir + 28) ||
    !bytes.subarray(30, 30 + u16(26)).every((b, i) => b === bytes[dir + 46 + i]) ||
    !/\.xml$/i.test(new TextDecoder().decode(bytes.subarray(30, 30 + u16(26))))
  )
    invalid()
  if (flags & 8) {
    if (descriptor !== 12 && !(descriptor === 16 && u32(dir - 16) === 0x08074b50)) invalid()
  } else if (descriptor !== 0) invalid()
  const info = flags & 8 ? dir - 12 : 14
  if (u32(info) !== crc || u32(info + 4) !== length || u32(info + 8) !== size) invalid()
  const data = bytes.subarray(start, start + length)
  if (method === 0 && length === size) {
    let check = -1
    for (const byte of data) {
      check ^= byte
      for (let i = 0; i < 8; i++) check = (check >>> 1) ^ (check & 1 ? 0xedb88320 : 0)
    }
    if (~check >>> 0 !== crc) invalid()
    return { data, gzip: false }
  }
  if (method !== 8) invalid()
  // Gzip uses the same deflate payload. Let the platform check CRC and size.
  const gzip = new Uint8Array(length + 18)
  gzip.set([31, 139, 8])
  gzip.set(data, 10)
  gzip.set(bytes.subarray(dir + 16, dir + 20), length + 10)
  gzip.set(bytes.subarray(dir + 24, dir + 28), length + 14)
  return { data: gzip, gzip: true }
}

export async function reportXml(raw: ReadableStream<Uint8Array>): Promise<string> {
  const message = (await readText(new Response(raw), limit))?.replaceAll("\r\n", "\n")
  if (!message || !authenticated(message)) invalid()
  const bytes = attachment(message)
  const { data, gzip } =
    bytes[0] === 80 && bytes[1] === 75
      ? unzip(bytes)
      : { data: bytes, gzip: bytes[0] === 31 && bytes[1] === 139 }
  if (!gzip) return new TextDecoder("utf-8", { fatal: true }).decode(data)
  // Limit each compressed chunk as well as the total expanded output.
  let offset = 0
  const compressed = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= data.length) controller.close()
      else {
        controller.enqueue(data.slice(offset, offset + 1024))
        offset += 1024
      }
    },
  })
  const output = compressed.pipeThrough(new DecompressionStream("gzip"))
  return (await readText(new Response(output), limit)) ?? invalid()
}
