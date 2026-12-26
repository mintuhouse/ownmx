import { validAddress } from "./address.ts"

type Socket = { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }
type Service = {
  authenticate(address: string, password: string): Promise<boolean>
  submit(address: string, password: string, recipients: string[], raw: string): Promise<boolean>
}

const maxBytes = 2 * 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

class ProtocolError extends Error {}

// Parse framing before decoding. Never treat bare LF as a command or DATA boundary.
function lineReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let chunk: Uint8Array = new Uint8Array()
  const buffer = new Uint8Array(1001)
  return async function readLine() {
    let length = 0
    for (;;) {
      if (!chunk.length) {
        const { value, done } = await reader.read()
        if (done) throw new ProtocolError("421 Connection closed")
        chunk = value
      }
      const lf = chunk.indexOf(10)
      const count = lf < 0 ? chunk.length : lf + 1
      if (length + count > buffer.length) throw new ProtocolError("500 Line too long")
      buffer.set(chunk.subarray(0, count), length)
      length += count
      chunk = chunk.subarray(count)
      if (lf < 0) continue
      const line = buffer.subarray(0, Math.max(0, length - 2))
      if (buffer[length - 2] !== 13 || line.includes(13) || line.includes(0)) {
        throw new ProtocolError("500 Invalid line framing")
      }
      return line
    }
  }
}

function unbase64(value: string) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new ProtocolError("501 Invalid AUTH")
  try {
    return atob(value)
  } catch {
    throw new ProtocolError("501 Invalid AUTH")
  }
}

async function readData(readLine: ReturnType<typeof lineReader>) {
  const body = new Uint8Array(maxBytes)
  let size = 0
  for (;;) {
    const line = await readLine()
    if (line[0] === 46 && line.length === 1) break
    const content = line[0] === 46 ? line.subarray(1) : line
    if (content.length > 998 || size + content.length + 2 > maxBytes) {
      throw new ProtocolError("552 Message or line too large")
    }
    body.set(content, size)
    size += content.length
    body[size++] = 13
    body[size++] = 10
  }
  try {
    return decoder.decode(body.subarray(0, size))
  } catch {
    throw new ProtocolError("554 UTF-8 required")
  }
}

// Accept only sockets that arrive over implicit TLS terminated by Spectrum.
export async function smtp(
  socket: Socket,
  service: Service,
  host = "submission.invalid",
): Promise<void> {
  const reader = socket.readable.getReader()
  const writer = socket.writable.getWriter()
  const readLine = lineReader(reader)
  const reply = (text: string) => writer.write(encoder.encode(text + "\r\n"))
  const command = async () => {
    const bytes = await readLine()
    if (bytes.some((b) => b < 32 || b > 126)) throw new ProtocolError("500 Invalid command")
    return decoder.decode(bytes)
  }
  const challenge = async (prompt: string) => {
    await reply("334 " + btoa(prompt))
    return command()
  }
  const timer = setTimeout(() => {
    void reader.cancel().catch(() => {})
    void writer.abort().catch(() => {})
  }, 120_000)
  let greeted = false
  let address = ""
  let password = ""
  let recipients: string[] | undefined // Defined between MAIL and DATA or RSET.
  try {
    await reply("220 " + host + " ESMTP")
    for (let count = 0; count < 80; count++) {
      const line = await command()
      if (/^QUIT$/i.test(line)) {
        await reply("221 Bye")
        return
      }
      if (/^NOOP$/i.test(line)) {
        await reply("250 OK")
      } else if (/^(?:EHLO|HELO) \S+$/i.test(line)) {
        greeted = true
        recipients = undefined
        await reply(
          /^HELO /i.test(line)
            ? "250 " + host
            : "250-" +
                host +
                "\r\n" +
                (address ? "" : "250-AUTH PLAIN LOGIN\r\n") +
                "250 SIZE " +
                maxBytes,
        )
      } else if (!greeted) {
        await reply("503 EHLO required")
      } else if (/^RSET$/i.test(line)) {
        recipients = undefined
        await reply("250 Reset")
      } else if (/^AUTH /i.test(line)) {
        if (address) {
          await reply("503 Already authenticated")
          continue
        }
        const match = /^AUTH (PLAIN|LOGIN)(?: (\S+))?$/i.exec(line)
        if (!match) {
          await reply("504 Unsupported authentication")
          continue
        }
        if (match[1]?.toUpperCase() === "PLAIN") {
          const fields = unbase64(match[2] ?? (await challenge(""))).split("\0")
          if (fields.length !== 3 || (fields[0] && fields[0] !== fields[1]))
            throw new ProtocolError("501 Invalid AUTH")
          address = fields[1] ?? ""
          password = fields[2] ?? ""
        } else {
          address = unbase64(match[2] ?? (await challenge("Username:")))
          password = unbase64(await challenge("Password:"))
        }
        address = address.toLowerCase()
        if (
          !validAddress(address) ||
          !password ||
          !(await service.authenticate(address, password))
        ) {
          throw new ProtocolError("535 Authentication failed")
        }
        await reply("235 Authenticated")
      } else if (!address) {
        await reply("530 Authentication required")
      } else if (/^MAIL /i.test(line)) {
        const from = /^MAIL FROM:\s*<([^<>]+)>(?: SIZE=(\d+))?$/i.exec(line)
        if (recipients) await reply("503 RSET required")
        else if (!from || from[1]?.toLowerCase() !== address) await reply("553 Invalid sender")
        else if (Number(from[2]) > maxBytes) await reply("552 Message too large")
        else {
          recipients = []
          await reply("250 Sender OK")
        }
      } else if (/^RCPT /i.test(line)) {
        const to = /^RCPT TO:\s*<([^<>]+)>$/i.exec(line)?.[1]
        if (!recipients) await reply("503 MAIL required")
        else if (!to || !validAddress(to)) await reply("553 Invalid recipient")
        else if (recipients.length >= 10) await reply("452 Too many recipients")
        else {
          if (!recipients.includes(to)) recipients.push(to)
          await reply("250 Recipient OK")
        }
      } else if (/^DATA$/i.test(line) && recipients?.length) {
        await reply("354 End with <CRLF>.<CRLF>")
        const raw = await readData(readLine)
        const accepted = await service.submit(address, password, recipients, raw)
        recipients = undefined
        await reply(accepted ? "250 Accepted" : "554 Message rejected")
      } else {
        await reply(/^DATA$/i.test(line) ? "503 RCPT required" : "502 Unsupported command")
      }
    }
    await reply("421 Command limit")
  } catch (error) {
    await reply(error instanceof ProtocolError ? error.message : "451 Temporary failure").catch(
      () => {},
    )
  } finally {
    await writer.close().catch(() => {})
    await reader.cancel().catch(() => {})
    clearTimeout(timer)
  }
}
