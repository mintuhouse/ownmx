import type { EmailMessage as NativeMessage } from "cloudflare:email"
import { isObject, isStringList, readText } from "./json.ts"

export type Provider = "cloudflare" | "ses"

export class SuppressedAddress extends Error {
  constructor() {
    super(
      "Cloudflare blocked this submission. Check the sender and recipient in Email Sending → Suppressions before retrying.",
    )
  }
}

export interface DeliveryEnv {
  CF_ACCOUNT_ID?: string
  CF_EMAIL_TOKEN?: string
  EMAIL?: { send(message: NativeMessage): Promise<unknown> }
  AWS_REGION?: string
  AWS_ACCESS_KEY_ID?: string
  AWS_SECRET_ACCESS_KEY?: string
  AWS_SESSION_TOKEN?: string
}

export function configured(env: DeliveryEnv, provider: Provider): boolean {
  switch (provider) {
    case "cloudflare":
      return (
        !!env.EMAIL || (/^[a-f0-9]{32}$/i.test(env.CF_ACCOUNT_ID ?? "") && !!env.CF_EMAIL_TOKEN)
      )
    case "ses":
      return (
        /^[a-z]{2}-[a-z]+-\d+$/.test(env.AWS_REGION ?? "") &&
        !!env.AWS_ACCESS_KEY_ID &&
        !!env.AWS_SECRET_ACCESS_KEY
      )
    default:
      return false
  }
}

const utf8 = new TextEncoder()

function base64(text: string): string {
  const bytes = utf8.encode(text)
  // Use blocks divisible by three so only the final block needs padding.
  const size = 3 * 8192
  let result = ""
  for (let i = 0; i < bytes.length; i += size) {
    result += btoa(String.fromCharCode(...bytes.subarray(i, i + size)))
  }
  return result
}

function hex(data: ArrayBuffer): string {
  return Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join("")
}

async function hash(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", utf8.encode(text)))
}

async function hmac(key: ArrayBuffer, text: string): Promise<ArrayBuffer> {
  const algorithm = { name: "HMAC", hash: "SHA-256" }
  const secret = await crypto.subtle.importKey("raw", key, algorithm, false, ["sign"])
  return crypto.subtle.sign("HMAC", secret, utf8.encode(text))
}

// AWS Signature Version 4 for the SESv2 fixed path and empty query string.
async function sesRequest(env: DeliveryEnv, body: string): Promise<Request> {
  const region = env.AWS_REGION
  if (!region) throw new Error("Missing SES region")
  const host = `email.${region}.amazonaws.com`
  const path = "/v2/email/outbound-emails"
  const timestamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "")
  const scope = [timestamp.slice(0, 8), region, "ses", "aws4_request"]
  const headers: Record<string, string> = {
    "content-type": "application/json",
    host,
    "x-amz-date": timestamp,
  }
  if (env.AWS_SESSION_TOKEN) headers["x-amz-security-token"] = env.AWS_SESSION_TOKEN
  const names = Object.keys(headers).toSorted()
  const signed = names.join(";")
  const canonical = names.map((name) => `${name}:${headers[name]}\n`).join("")
  const request = ["POST", path, "", canonical, signed, await hash(body)].join("\n")
  const algorithm = "AWS4-HMAC-SHA256"
  const toSign = [algorithm, timestamp, scope.join("/"), await hash(request)].join("\n")

  let key = utf8.encode("AWS4" + env.AWS_SECRET_ACCESS_KEY).buffer
  for (const part of scope) {
    // oxlint-disable-next-line no-await-in-loop -- Each SigV4 derivation uses the preceding key.
    key = await hmac(key, part)
  }
  const signature = hex(await hmac(key, toSign))
  headers.authorization = `${algorithm} Credential=${env.AWS_ACCESS_KEY_ID}/${scope.join("/")}, SignedHeaders=${signed}, Signature=${signature}`
  return new Request(`https://${host}${path}`, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
  })
}

export async function deliver(
  env: DeliveryEnv,
  provider: Provider,
  from: string,
  recipients: string[],
  raw: string,
): Promise<number> {
  if (!configured(env, provider)) throw new Error("Delivery provider not configured")
  try {
    if (provider === "ses") {
      const request = await sesRequest(
        env,
        JSON.stringify({
          FromEmailAddress: from,
          Destination: { ToAddresses: recipients },
          Content: { Raw: { Data: base64(raw) } },
        }),
      )
      const response = await fetch(request)
      if (response.ok) {
        const result: unknown = await response.json()
        if (isObject(result) && typeof result.MessageId === "string" && result.MessageId)
          return recipients.length
      }
    } else if (env.EMAIL) {
      // A raw binding accepts one envelope recipient. Never retry a partial send
      // or fall back to the account token after a binding restriction.
      const { EmailMessage } = await import("cloudflare:email")
      const binding = env.EMAIL
      const results = await Promise.allSettled(
        recipients.map(async (to) => binding.send(new EmailMessage(from, to, raw))),
      )
      const accepted = results.filter((result) => result.status === "fulfilled").length
      if (accepted) return accepted
      if (
        results.some(
          (result) =>
            result.status === "rejected" &&
            isObject(result.reason) &&
            result.reason.code === "E_RECIPIENT_SUPPRESSED",
        )
      )
        throw new SuppressedAddress()
    } else {
      const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/email/sending/send_raw`
      const response = await fetch(
        new Request(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.CF_EMAIL_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ from, recipients, mime_message: raw }),
          redirect: "manual",
        }),
      )
      if (response.status === 400) {
        const body = await readText(response, 16384)
        const data: unknown = body && JSON.parse(body)
        if (
          isObject(data) &&
          data.success === false &&
          Array.isArray(data.errors) &&
          data.errors.some((item: unknown) => isObject(item) && item.code === 10205)
        )
          throw new SuppressedAddress()
      }
      if (response.ok) {
        const data: unknown = await response.json()
        if (!isObject(data) || data.success !== true || !isObject(data.result)) throw new Error()
        const { message_id, delivered, queued } = data.result
        // A retry after partial acceptance would duplicate mail for successful recipients.
        const accepted = new Set([
          ...(isStringList(delivered) ? delivered : []),
          ...(isStringList(queued) ? queued : []),
        ])
        if (typeof message_id === "string" && message_id && accepted.size)
          return Math.min(accepted.size, recipients.length)
      }
    }
  } catch (failure) {
    if (failure instanceof SuppressedAddress) throw failure
    // Never expose provider responses, credentials or message data in errors.
  }
  throw new Error("Delivery failed")
}
