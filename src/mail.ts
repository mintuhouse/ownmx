import { configured, deliver, type Provider } from "./delivery.ts"
import { record, type Context } from "./journal.ts"
import { digest, equal, managed, lookup, readDestinations, type Env } from "./core.ts"
import { resolveRecipient } from "./rules.ts"
import { collector, ingest } from "./dmarc.ts"

interface Message {
  to: string
  raw?: ReadableStream<Uint8Array>
  canBeForwarded?: boolean
  setReject(reason: string): void
  forward(to: string): Promise<unknown>
}

export async function email(message: Message, env: Env, ctx?: Context) {
  const target = await collector(env, message.to)
  if (target) {
    if (!(await ingest(env, target, message.raw)))
      message.setReject("DMARC report unavailable or invalid")
    return
  }
  const { alias, match } = await resolveRecipient(env, message.to)
  if (match === "none" || !alias?.enabled || message.canBeForwarded === false) {
    message.setReject("Recipient unavailable")
    return
  }
  const recipients = readDestinations(alias)
  // Also guard against a destination becoming a managed domain after a config change.
  if (recipients.some((to) => managed(env, to))) {
    message.setReject("Forwarding loop")
    await record(env, ctx, alias.address, "blocked_loop", 0, recipients.length, match)
    return
  }
  const results = await Promise.allSettled(recipients.map(async (to) => message.forward(to)))
  const failed = results.filter((result) => result.status === "rejected").length
  await record(env, ctx, alias.address, "forward", recipients.length - failed, failed, match)
  if (failed === results.length) throw new Error("All forwards failed")
  // Do not re-submit a successful forward on a partial failure.
  if (failed) console.warn("Partial forward", { failed, total: results.length })
}

function messageId(from: string) {
  return "Message-ID: <" + crypto.randomUUID() + "@" + from.split("@")[1] + ">"
}

// Accept one simple From mailbox. Rebuild it so provider and recipient agree on
// the sender. Reject ambiguous identities and never put blind recipients on wire.
function authorizedMime(address: string, raw: string) {
  const end = raw.indexOf("\r\n\r\n")
  if (end < 1 || end > 65536) return null
  let found = false
  const kept: string[] = []
  for (const field of raw.slice(0, end).split(/\r\n(?![ \t])/)) {
    const colon = field.indexOf(":")
    const name = field.slice(0, colon).toLowerCase()
    if (colon < 1 || !/^[!-9;-~]+$/.test(name)) return null
    if (name === "from") {
      const value = field
        .slice(colon + 1)
        .replace(/\r\n[ \t]+/g, " ")
        .trim()
      const mailbox = /^(?:(?:"[^"\\]*"\s*|[^"<>@,;:()\\]*)<([^<>]+)>|([^<>]+))$/.exec(value)
      if (found || (mailbox?.[1] ?? mailbox?.[2])?.toLowerCase() !== address) return null
      found = true
    } else if (/^(?:sender|return-path|bcc|dkim-signature|resent-.*|x-ses-.*)$/.test(name)) {
      continue
    } else {
      kept.push(field)
    }
  }
  if (!found) return null
  if (!kept.some((field) => /^message-id:/i.test(field))) kept.push(messageId(address))
  if (!kept.some((field) => /^date:/i.test(field))) kept.push("Date: " + new Date().toUTCString())
  return ["From: " + address, ...kept].join("\r\n") + raw.slice(end)
}

export async function submitMail(
  env: Env,
  ctx: Context | undefined,
  provider: Provider,
  address: string,
  recipients: string[],
  mime: string,
) {
  let accepted = 0
  try {
    accepted = await deliver(env, provider, address, recipients, mime)
  } finally {
    await record(env, ctx, address, "submit", accepted, recipients.length - accepted)
  }
}

export function submission(env: Env, ctx?: Context) {
  async function allowed(address: string, password: string) {
    const alias = await lookup(env, address)
    if (
      !alias?.enabled ||
      alias.send_smtp !== 1 ||
      !alias.provider ||
      !alias.secret ||
      !configured(env, alias.provider)
    )
      return null
    return equal(alias.secret, await digest(password)) ? alias.provider : null
  }
  return {
    async authenticate(address: string, password: string) {
      return !!(await allowed(address, password))
    },
    async submit(address: string, password: string, recipients: string[], raw: string) {
      // Re-check credentials and access in case either was revoked after AUTH.
      const provider = await allowed(address, password)
      const mime = authorizedMime(address, raw)
      if (!provider || !mime) return false
      await submitMail(env, ctx, provider, address, recipients, mime)
      return true
    },
  }
}

function encode(value: string) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)))
}

export function plainMail(from: string, to: string, subject: string, text: string) {
  return [
    "From: " + from,
    "To: " + to,
    "Date: " + new Date().toUTCString(),
    messageId(from),
    "Subject: =?UTF-8?B?" + encode(subject) + "?=",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    encode(text.replace(/\r?\n/g, "\r\n"))
      .match(/.{1,76}/g)
      ?.join("\r\n"),
    "",
  ].join("\r\n")
}
