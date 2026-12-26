import { validDomain } from "./address.ts"
import { isObject, readText } from "./json.ts"
import { equal, type Env } from "./core.ts"

const utf8 = new TextEncoder()
const encode = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const decode = (str: string) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0))

export function validSecret(value: unknown): value is string {
  if (typeof value !== "string" || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(value)) return false
  try {
    const key = decode(value.slice(6))
    return key.length >= 24 && key.length <= 64
  } catch {
    return false
  }
}

// Trust only individually configured OpenAI HTTPS origins. Workers' global fetch
// blocks private DNS targets at connection time. Never follow redirects.
export function callbackOrigin(url: string) {
  if (
    !/^https:\/\/[A-Za-z0-9.-]+\//.test(url) ||
    /[^!-~]|[#\\]/.test(url) ||
    url.length > 2048 ||
    !URL.canParse(url)
  )
    return null
  const { origin, hostname } = new URL(url)
  return validDomain(hostname) && /(?:^|\.)(?:openai|chatgpt)\.com$/.test(hostname) ? origin : null
}

export function trusted(env: Env, url: string) {
  const origin = callbackOrigin(url)
  return env.MCP_WEBHOOK_ORIGINS?.split(",").some((allowed) => allowed.trim() === origin) === true
}

interface Credentials {
  url: string
  secret: string
}

// Domain-separated key for an installation. Bind each encrypted callback to
// its subscription, so moving ciphertext across grants cannot redirect events.
async function wrappingKey(env: Env) {
  if (env.SESSION_SECRET.length < 32 || !env.MCP_ORIGIN) throw new Error("MCP unavailable")
  const key = await crypto.subtle.importKey("raw", utf8.encode(env.SESSION_SECRET), "HKDF", false, [
    "deriveKey",
  ])
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: utf8.encode(env.MCP_ORIGIN),
      info: utf8.encode("ownmx/mcp/webhook/v1"),
    },
    key,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

export async function seal(env: Env, id: string, credentials: Credentials) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8.encode(id) },
    await wrappingKey(env),
    utf8.encode(JSON.stringify(credentials)),
  )
  return encode(iv.buffer) + encode(ciphertext)
}

export async function unseal(env: Env, id: string, value: string): Promise<Credentials> {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decode(value.slice(0, 16)), additionalData: utf8.encode(id) },
    await wrappingKey(env),
    decode(value.slice(16)),
  )
  const data: unknown = JSON.parse(new TextDecoder().decode(plaintext))
  if (!isObject(data) || typeof data.url !== "string" || !validSecret(data.secret))
    throw new Error("Invalid credentials")
  return { url: data.url, secret: data.secret }
}

export async function post(
  env: Env,
  id: string,
  url: string,
  secrets: string[],
  messageId: string,
  body: string,
) {
  if (!trusted(env, url) || utf8.encode(body).length > 262144) throw new Error("Invalid webhook")
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const bytes = utf8.encode(messageId + "." + timestamp + "." + body)
  const signatures = await Promise.all(
    secrets.map(async (secret) => {
      const key = await crypto.subtle.importKey(
        "raw",
        decode(secret.slice(6)),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      )
      return "v1," + encode(await crypto.subtle.sign("HMAC", key, bytes))
    }),
  )
  return fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
    body,
    headers: {
      "Content-Type": "application/json",
      "webhook-id": messageId,
      "webhook-timestamp": timestamp,
      "webhook-signature": signatures.join(" "),
      "X-MCP-Subscription-Id": id,
    },
  })
}

export async function verifyCallback(env: Env, id: string, url: string, secret: string) {
  const challenge = crypto.randomUUID()
  try {
    const response = await post(
      env,
      id,
      url,
      [secret],
      "msg_" + crypto.randomUUID(),
      JSON.stringify({ type: "verification", challenge }),
    )
    if (!response.ok) {
      await response.body?.cancel()
      return "challenge_failed"
    }
    const body: unknown = JSON.parse((await readText(response, 2048)) ?? "null")
    if (isObject(body) && typeof body.challenge === "string" && equal(body.challenge, challenge))
      return null
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") return "timeout"
  }
  return "challenge_failed"
}
