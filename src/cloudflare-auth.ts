import { digest, equal, randomSecret, type Env } from "./core.ts"
import { accessPage } from "./access-page.ts"
import { isObject, readText } from "./json.ts"

const endpoint = "https://dash.cloudflare.com/oauth2/"
const callback = "/api/cloudflare/callback"
const flowCookie = "__Host-ownmx-flow"
export const sessionCookie = "__Host-ownmx"
const readScopes = [
  "user-details.read",
  "zone.read",
  "zone-settings.read",
  "email-routing-address.read",
  "email-routing-rule.read",
]
const routeScopes = [...readScopes, "email-routing-rule.write"]
const mailScopes = [
  ...routeScopes,
  "dns.read",
  "dns.write",
  "zone-settings.write",
  "email-sending.read",
  "email-sending.write",
]

export function mailSetupAccess(granted: string[]): boolean {
  return mailScopes.every((scope) => granted.includes(scope))
}

const noStore = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }
const utf8 = new TextEncoder()
const encode = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const decode = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0))

function clientConfig(url: URL, env: Env) {
  const { CF_ACCOUNT_ID: account, CF_ADMIN_ID: owner = "", CF_CLIENT_ID: client } = env
  if (
    !env.SESSION_SECRET ||
    env.SESSION_SECRET.length < 32 ||
    !account ||
    !client ||
    !/^[a-f0-9]{32}$/i.test(account) ||
    (owner !== "" && !/^[a-f0-9]{32}$/i.test(owner)) ||
    url.protocol !== "https:" ||
    url.origin !== env.CF_ADMIN_ORIGIN
  )
    return null
  return { account: account.toLowerCase(), owner: owner.toLowerCase(), client, origin: url.origin }
}

// Only the explicit ID lookup can run without a configured owner.
export function canIdentifyOwner(url: URL, env: Env) {
  return clientConfig(url, env)?.owner === ""
}

export function config(url: URL, env: Env) {
  const cfg = clientConfig(url, env)
  return cfg?.owner ? cfg : null
}

type Config = NonNullable<ReturnType<typeof config>>

function readCookie(request: Request, name: string) {
  return request.headers
    .get("cookie")
    ?.split(/;\s*/)
    .find((c) => c.startsWith(name + "="))
    ?.slice(name.length + 1)
}

// Changing the administrator, client or installation key invalidates old cookies.
// Distinct keys prevent a login transaction from being accepted as a session.
async function key(env: Env, cfg: Config, purpose: string) {
  const material = await crypto.subtle.importKey(
    "raw",
    utf8.encode(env.SESSION_SECRET),
    "HKDF",
    false,
    ["deriveKey"],
  )
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: utf8.encode(cfg.origin),
      info: utf8.encode(
        JSON.stringify(["ownmx/cloudflare/v1", cfg.account, cfg.client, cfg.owner, purpose]),
      ),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

async function seal(env: Env, cfg: Config, name: string, data: object, expires: number) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const body = utf8.encode(JSON.stringify({ ...data, expires }))
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await key(env, cfg, name),
    body,
  )
  const value = encode(iv.buffer) + encode(sealed)
  if (value.length > 3800) throw new Error("Session too large")
  return value
}

async function pack(env: Env, cfg: Config, name: string, data: object, age: number) {
  const value = await seal(env, cfg, name, data, Date.now() + age * 1000)
  return (
    name +
    "=" +
    value +
    "; Path=/; HttpOnly; Secure; SameSite=" +
    (name === flowCookie ? "Lax" : "Strict") +
    "; Max-Age=" +
    age
  )
}

async function unseal(value: string | undefined, env: Env, cfg: Config, name: string) {
  if (!value || value.length > 3800 || value.includes(".")) return null
  try {
    const bytes = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: decode(value.slice(0, 16)) },
      await key(env, cfg, name),
      decode(value.slice(16)),
    )
    const obj: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return isObject(obj) && typeof obj.expires === "number" && obj.expires > Date.now() ? obj : null
  } catch {
    return null
  }
}

function validReturn(path: string) {
  return (
    path === "/api/cli" ||
    /^\/#(aliases|rules|destinations|sending|activity|domains|setup|dmarc)$/.test(path) ||
    (path.startsWith("/oauth/authorize?") && path.length <= 2000 && !/[^!-~]|["<>#\\]/.test(path))
  )
}

function loginScopes(setup: unknown, returnTo: unknown) {
  if (setup === null) return readScopes
  if (setup === "route" && returnTo === "/#setup") return routeScopes
  if (setup === "mail" && returnTo === "/#domains") return mailScopes
  return null
}

async function start(env: Env, cfg: Config, params: URLSearchParams) {
  const returnTo = params.get("returnTo")
  const setup = params.get("setup")
  const requested = loginScopes(setup, returnTo)
  if (
    !requested ||
    (returnTo !== null && !validReturn(returnTo)) ||
    params.getAll("returnTo").length > 1 ||
    (setup !== null && params.size !== 2)
  )
    return Response.json({ error: "Invalid return path." }, { status: 400, headers: noStore })
  const verifier = randomSecret()
  const state = randomSecret()
  const challenge = (await digest(verifier))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
  const query = new URLSearchParams({
    client_id: cfg.client,
    redirect_uri: cfg.origin + callback,
    response_type: "code",
    scope: cfg.owner ? requested.join(" ") : "user-details.read",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  return new Response(null, {
    status: 302,
    headers: {
      ...noStore,
      Location: endpoint + "auth?" + query.toString(),
      "Set-Cookie": await pack(env, cfg, flowCookie, { verifier, state, returnTo, setup }, 600),
    },
  })
}

async function cloudflare(path: string, token: string) {
  const res = await fetch("https://api.cloudflare.com/client/v4/" + path, {
    headers: { Authorization: "Bearer " + token },
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) return null
  const body: unknown = await res.json()
  return isObject(body) && body.success === true ? body.result : null
}

async function exchange(
  request: Request,
  env: Env,
  cfg: Config,
  params: URLSearchParams,
  status: { step: string },
) {
  const flow = await unseal(readCookie(request, flowCookie), env, cfg, flowCookie)
  const code = params.get("code")
  status.step = !flow
    ? "browser"
    : params.has("error")
      ? "consent"
      : params.has("iss") && params.get("iss") !== "https://dash.cloudflare.com"
        ? "issuer"
        : "state"
  if (
    !flow ||
    typeof flow.verifier !== "string" ||
    typeof flow.state !== "string" ||
    !code ||
    code.length > 4096 ||
    params.has("error") ||
    params.size !== new Set(params.keys()).size ||
    !equal(flow.state, params.get("state") ?? "") ||
    (params.has("iss") && params.get("iss") !== "https://dash.cloudflare.com")
  )
    return null
  // Only the sealed transaction can request a write. Ignore setup parameters on the callback.
  const requested = loginScopes(flow.setup, flow.returnTo)
  if (!requested) return null
  status.step = "exchange"
  const res = await fetch(endpoint + "token", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      client_id: cfg.client,
      code,
      code_verifier: flow.verifier,
      grant_type: "authorization_code",
      redirect_uri: cfg.origin + callback,
    }).toString(),
  }).catch((reason: unknown) => {
    status.step =
      reason instanceof TypeError
        ? "exchange-type"
        : reason instanceof DOMException
          ? "exchange-timeout"
          : "exchange-network"
    return null
  })
  if (!res) return null
  if (!res.ok) {
    status.step = "exchange-" + String(res.status)
    return null
  }
  status.step = "response"
  const data: unknown = await res.json()
  if (
    !isObject(data) ||
    typeof data.access_token !== "string" ||
    !data.access_token ||
    typeof data.token_type !== "string" ||
    data.token_type.toLowerCase() !== "bearer" ||
    typeof data.expires_in !== "number" ||
    !Number.isInteger(data.expires_in) ||
    data.expires_in <= 10
  )
    return null
  const token = data.access_token
  status.step = "identity"
  if (!cfg.owner) {
    // Never store an identity or issue a session during setup. Changing the
    // owner in the dashboard invalidates this flow cookie as well.
    try {
      const user = await cloudflare("user", token)
      if (!isObject(user) || typeof user.id !== "string" || !/^[a-f0-9]{32}$/i.test(user.id))
        return null
      return { identity: user.id }
    } finally {
      await revoke({ client: cfg.client, token })
    }
  }
  const user = await cloudflare("user", token)
  if (isObject(user)) status.step = "owner"
  if (!isObject(user) || user.id !== cfg.owner) return null
  status.step = "account"
  const zones = await cloudflare("zones?account.id=" + cfg.account + "&per_page=1", token)
  if (
    !Array.isArray(zones) ||
    !zones.some((z: unknown) => isObject(z) && isObject(z.account) && z.account.id === cfg.account)
  )
    return null
  status.step = "session"
  const allowed = typeof data.scope === "string" ? data.scope.split(" ") : readScopes
  const cookie = await pack(
    env,
    cfg,
    sessionCookie,
    { token, scope: requested.filter((s) => allowed.includes(s)).join(" ") },
    Math.min(1800, data.expires_in - 10),
  )
  return {
    cookie,
    returnTo:
      typeof flow.returnTo === "string" && validReturn(flow.returnTo) ? flow.returnTo : "/#setup",
  }
}

export async function cloudflareLogin(request: Request, env: Env) {
  const url = new URL(request.url)
  const cfg = clientConfig(url, env)
  if (request.method !== "GET") return null
  if (url.pathname === "/api/cloudflare/status")
    return Response.json({ enabled: !!cfg?.owner }, { headers: noStore })
  if (!cfg) return null
  if (!cfg.owner && url.pathname === "/api/cloudflare/identify" && !url.search)
    return start(env, cfg, url.searchParams)
  if (cfg.owner && url.pathname === "/api/cloudflare/login")
    return start(env, cfg, url.searchParams)
  if (url.pathname !== callback) return null
  const status = { step: "browser" }
  const session = await exchange(request, env, cfg, url.searchParams, status).catch(() => null)
  const headers = new Headers({
    ...noStore,
  })
  headers.append("Set-Cookie", flowCookie + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0")
  if (session) {
    if (session.identity !== undefined)
      return accessPage(
        "Your Cloudflare user ID",
        `<p>Save this value as <code>CF_ADMIN_ID</code>. For a button install, open this Worker’s Settings → Variables and Secrets. For a manual install, edit your private <code>wrangler.jsonc</code>.</p>
        <textarea rows="1" aria-label="Cloudflare user ID" readonly>${session.identity}</textarea>
        <p>Save and deploy, then return to sign in. Looking up this ID does not grant access.</p>
        <a href="/">Return to OwnMX</a>`,
        headers,
      )
    headers.append("Set-Cookie", session.cookie)
    // A user-initiated same-site navigation sends the Strict session cookie
    // even after the cross-site Cloudflare callback. Never auto-approve.
    if (!session.returnTo.startsWith("/#")) {
      const href = session.returnTo.replaceAll("&", "&amp;")
      const title = href === "/api/cli" ? "Continue to CLI access" : "Review ChatGPT access"
      return accessPage("Signed in with Cloudflare", `<a href="${href}">${title}</a>`, headers)
    }
    headers.set("Location", session.returnTo)
  } else headers.set("Location", "/?signin=denied&step=" + status.step)
  return new Response(null, { status: 303, headers })
}

export async function cloudflareSession(request: Request, env: Env) {
  const cfg = config(new URL(request.url), env)
  if (!cfg || request.headers.has("Authorization")) return null
  const session = await unseal(readCookie(request, sessionCookie), env, cfg, sessionCookie)
  if (
    !session ||
    typeof session.expires !== "number" ||
    typeof session.token !== "string" ||
    typeof session.scope !== "string"
  )
    return null
  if (request.method !== "DELETE" || new URL(request.url).pathname !== "/api/session") {
    const owner = await cloudflare("user", session.token).catch(() => null)
    if (!isObject(owner) || owner.id !== cfg.owner) return null
  }
  return {
    expires: session.expires,
    token: session.token,
    scopes: session.scope.split(" "),
    client: cfg.client,
  }
}

export async function revoke(session: { client: string; token: string }) {
  await fetch(endpoint + "revoke", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(4000),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      client_id: session.client,
      token: session.token,
      token_type_hint: "access_token",
    }).toString(),
  }).catch(() => null)
}

// CLI access lives for at most 15 minutes. The credential contains only an
// expiry, never the delegated Cloudflare token. Its key is distinct from cookies.
const cliPurpose = "ownmx-cli-v1"

export async function issueCli(env: Env, sessionExpiry: number) {
  const cfg = config(new URL(env.CF_ADMIN_ORIGIN ?? ""), env)
  if (!cfg) throw new Error("Cloudflare configuration required")
  const expires = Math.min(Date.now() + 900000, sessionExpiry)
  return { token: "ownmx_cli_" + (await seal(env, cfg, cliPurpose, {}, expires)), expires }
}

export async function cliAuthorized(request: Request, env: Env) {
  const value = /^Bearer ownmx_cli_([a-zA-Z0-9+/=]{32,3800})$/.exec(
    request.headers.get("Authorization") ?? "",
  )?.[1]
  if (!value) return false
  const cfg = config(new URL(request.url), env)
  return !!cfg && !!(await unseal(value, env, cfg, cliPurpose))
}

export async function cliPage(
  request: Request,
  env: Env,
  session: Awaited<ReturnType<typeof cloudflareSession>>,
) {
  if (request.headers.has("Authorization")) return new Response(null, { status: 403 })
  if (request.method === "GET") {
    if (!session)
      return accessPage(
        "CLI access",
        '<p>Sign in as the administrator to start a short-lived command-line session.</p><a href="/api/cloudflare/login?returnTo=%2Fapi%2Fcli">Sign in with Cloudflare</a>',
      )
    return accessPage(
      "Start a CLI session?",
      `<p>This gives your terminal admin access to OwnMX for up to 15 minutes, including alias changes, sending and managing MCP grants. Only continue for your own terminal.</p>
      <p>Signing out of the browser does not cancel an issued CLI session. It expires automatically.</p>
      <form method="post"><button name="decision" value="issue">Create CLI session</button></form>`,
    )
  }
  if (request.method !== "POST") return new Response(null, { status: 405 })
  if (
    !session ||
    request.headers.get("Origin") !== env.CF_ADMIN_ORIGIN ||
    request.headers.get("Content-Type")?.split(";")[0] !== "application/x-www-form-urlencoded" ||
    (await readText(request, 128)) !== "decision=issue"
  )
    return new Response(null, { status: 403 })
  const { token, expires } = await issueCli(env, session.expires)
  return accessPage(
    "CLI session ready",
    `<p>Set <code>OWNMX_SESSION</code> privately in your terminal. This session expires at ${new Date(expires).toUTCString()}.</p>
    <label>Session credential<textarea rows="4" readonly spellcheck="false" autocomplete="off">${token}</textarea></label>
    <p>Keep this credential out of chat, command history and files. Close this tab after copying.</p>`,
  )
}
