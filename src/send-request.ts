import { digest, type Env } from "./core.ts"
import { SuppressedAddress, type Provider } from "./delivery.ts"
import { error, json } from "./http.ts"
import type { Context } from "./journal.ts"
import { plainMail, submitMail } from "./mail.ts"

type Message = { address: string; to: string; subject: string; text: string }
type Outcome = "accepted" | "suppressed" | "unknown"

function result(outcome: Outcome, replay = false) {
  const headers: Record<string, string> = replay ? { "Idempotency-Replayed": "true" } : {}
  if (outcome === "accepted") return json({ accepted: true }, 202, headers)
  return json(
    {
      error:
        outcome === "suppressed"
          ? new SuppressedAddress().message
          : "Submission unconfirmed. Check the provider logs before retrying.",
      outcome,
    },
    502,
    headers,
  )
}

// Keep a stable slot across provider and signing key changes. Bind the payload
// separately so a rotated secret produces a conflict instead of a second send.
async function identify(env: Env, key: string, message: Message) {
  const encoder = new TextEncoder()
  const slot = await digest(JSON.stringify([message.address, key]))
  const signingKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const tag = await crypto.subtle.sign(
    "HMAC",
    signingKey,
    encoder.encode(JSON.stringify(["ownmx:send", slot, message.to, message.subject, message.text])),
  )
  return { slot, fingerprint: btoa(String.fromCharCode(...new Uint8Array(tag))) }
}

// Called only after authenticating and rechecking the alias's API access.
export async function sendOnce(
  request: Request,
  env: Env,
  ctx: Context | undefined,
  provider: Provider,
  message: Message,
) {
  const key = request.headers.get("Idempotency-Key")
  if (key !== null && !/^[a-zA-Z0-9._:-]{8,128}$/.test(key))
    return error("Use an Idempotency-Key of 8–128 letters, digits or . _ : - characters.")
  const id = key ? await identify(env, key, message) : null
  if (id) {
    const claim = await env.DB.prepare(
      `INSERT INTO send_requests(slot,fingerprint,outcome,expires_at)
       VALUES (?,?,'unknown',unixepoch()+86400)
       ON CONFLICT(slot) DO UPDATE SET fingerprint=excluded.fingerprint,
         outcome='unknown',expires_at=excluded.expires_at WHERE send_requests.expires_at<=unixepoch()`,
    )
      .bind(id.slot, id.fingerprint)
      .run()
    if (!claim.meta.changes) {
      const previous = await env.DB.prepare(
        "SELECT fingerprint,outcome FROM send_requests WHERE slot=?",
      )
        .bind(id.slot)
        .first<{ fingerprint: string; outcome: Outcome }>()
      if (!previous) return result("unknown", true)
      if (previous.fingerprint !== id.fingerprint)
        return error("That key was used with different content or settings.", 409)
      return result(previous.outcome, true)
    }
    // A pause, expiry or provider change can race the reservation. Leave the
    // key reserved so it cannot send later under different permissions.
    const allowed = await env.DB.prepare(
      "SELECT 1 FROM effective_aliases WHERE address=? AND enabled=1 AND send_api=1 AND provider=?",
    )
      .bind(message.address, provider)
      .first()
    if (!allowed) return error("Sending access changed. Check the alias before sending again.", 409)
  }
  let outcome: Outcome
  const { address, to, subject, text } = message
  try {
    await submitMail(env, ctx, provider, address, [to], plainMail(address, to, subject, text))
    outcome = "accepted"
  } catch (failure) {
    outcome = failure instanceof SuppressedAddress ? "suppressed" : "unknown"
  }
  if (id && outcome !== "unknown") {
    // Never turn an accepted send into a retry on a late bookkeeping failure.
    try {
      await env.DB.prepare("UPDATE send_requests SET outcome=? WHERE slot=? AND fingerprint=?")
        .bind(outcome, id.slot, id.fingerprint)
        .run()
    } catch {
      console.warn("Submission receipt could not be saved")
    }
  }
  return result(outcome)
}
