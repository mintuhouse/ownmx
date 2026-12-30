import { workerName } from "./cloudflare-client.ts"
import {
  cloudflareDomains,
  disconnectableDomains,
  dmarcDomains,
  withDomains,
} from "./cloudflare-domains.ts"
import { validAddress } from "./address.ts"
import { aliasesApi, smtpHost, stateAliases } from "./aliases.ts"
import { configured } from "./delivery.ts"
import { dmarcApi } from "./dmarc.ts"
import { grants, callbackWarning } from "./grants.ts"
import { listEvents, scheduled, type Context } from "./journal.ts"
import { error, json } from "./http.ts"
import { mcp } from "./mcp.ts"
import { oauth } from "./oauth.ts"
import { domains, readDestinations, type Env } from "./core.ts"
import { email, submission } from "./mail.ts"
import { smtp } from "./smtp.ts"
import { rulesApi } from "./rules.ts"
import {
  cloudflareLogin,
  mailSetupAccess,
  config,
  canIdentifyOwner,
  cliPage,
  cliAuthorized,
  cloudflareSession,
  revoke,
  sessionCookie as cookie,
} from "./cloudflare-auth.ts"
import { dnsOwnership, mailSetup, setupList } from "./mail-setup.ts"
import { publicDns } from "./dns-check.ts"
import { cloudflareCatchall, cloudflareInboxes, cloudflareRoute } from "./cloudflare-route.ts"

async function api(request: Request, url: URL, env: Env, ctx?: Context) {
  const { pathname, origin, searchParams } = url
  const method = request.method
  if (request.headers.has("Origin") && request.headers.get("Origin") !== origin)
    return error("Invalid origin.", 403)
  if (
    method !== "GET" &&
    !request.headers.has("Authorization") &&
    request.headers.get("Origin") !== origin
  ) {
    return error("Origin required.", 403)
  }
  if (pathname.startsWith("/api/cloudflare/")) {
    const login = await cloudflareLogin(request, env)
    if (login) return login
  }
  if (!config(url, env)) {
    if (method === "GET" && pathname === "/api/state")
      return json(
        {
          error: "Finish Cloudflare sign-in configuration.",
          setup: canIdentifyOwner(url, env) ? "owner" : "client",
        },
        503,
      )
    return error("Finish Cloudflare sign-in configuration.", 503)
  }
  const session = await cloudflareSession(request, env)
  if (pathname === "/api/cli") return cliPage(request, env, session)
  if (!session && !(await cliAuthorized(request, env)))
    return error("Sign in with Cloudflare.", 401)
  if (pathname === "/api/session") {
    if (method !== "DELETE") return error("Use Cloudflare sign-in.", 405)
    if (!session) return error("Browser session required.", 403)
    await revoke(session)
    return json({}, 200, {
      "Set-Cookie": cookie + "=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
    })
  }

  env = await withDomains(env)
  if (pathname === "/api/dmarc") return dmarcApi(request, env)
  if (pathname === "/api/cloudflare/mail") {
    if (!session) return error("Cloudflare browser session required.", 403)
    return mailSetup(request, env, session.token, session.scopes, ctx)
  }
  if (pathname === "/api/cloudflare/domains") {
    if (!session) return error("Sign in with Cloudflare to discover domains.", 403)
    return cloudflareDomains(request, env, session.token, session.scopes)
  }
  if (pathname === "/api/cloudflare/inboxes") {
    if (!session) return error("Sign in with Cloudflare to list verified inboxes.", 403)
    return cloudflareInboxes(request, env, session.token, session.scopes)
  }
  if (
    [
      "/api/rules",
      "/api/rules/preview",
      "/api/routes",
      "/api/resolve",
      "/api/dmarc/preview",
    ].includes(pathname)
  )
    return rulesApi(request, env)
  if (pathname === "/api/dns") {
    if (method !== "GET") return error("Use GET.", 405)
    const domain = searchParams.get("domain")?.toLowerCase()
    if (searchParams.size !== 1 || !domain || !domains(env).includes(domain))
      return error("Select one managed domain.")
    const [report, ownership] = await Promise.all([
      publicDns(domain),
      session && mailSetupAccess(session.scopes)
        ? dnsOwnership(env, domain, session.token)
        : undefined,
    ])
    return json({ ...report, ownership })
  }
  if (pathname === "/api/cloudflare/catchall") {
    if (!session) return error("Sign in with Cloudflare to check catch-all routing.", 403)
    return cloudflareCatchall(request, env, session.token, session.scopes)
  }
  if (pathname === "/api/cloudflare/route") {
    if (!session) return error("Sign in with Cloudflare to manage routing.", 403)
    return cloudflareRoute(request, env, session.token, session.scopes)
  }

  if (pathname === "/api/mcp/grants") return grants(request, env)
  if (pathname === "/api/events" && method === "GET") {
    const params: Record<string, unknown> = Object.fromEntries(searchParams)
    if (
      Object.keys(params).length !== [...searchParams.keys()].length ||
      Object.keys(params).some(
        (key) => !["alias", "domain", "name", "limit", "after", "cursor"].includes(key),
      )
    )
      return error("Invalid event query.")
    if (params.limit !== undefined) params.limit = Number(params.limit)
    const page = await listEvents(env, params)
    return page ? json(page) : error("Invalid event query.")
  }

  if (pathname === "/api/state" && method === "GET") {
    const names = domains(env)
    const [aliases, collectors, mailSetups, callbacks] = await Promise.all([
      stateAliases(env, names),
      dmarcDomains(env, names),
      names.length ? setupList(env) : [],
      callbackWarning(env),
    ])
    return json({
      domains: names,
      importedDomains: env.importedDomains ?? [],
      mailSetups,
      dmarcDomains: collectors,
      disconnectableDomains: disconnectableDomains(env, aliases, collectors),
      setup: {
        release: "2026.12.31",
        ...(session ? { cloudflare: true, mailAccess: mailSetupAccess(session.scopes) } : {}),
        ...(callbacks ? { callbacks } : {}),
        workerName: workerName(url.hostname) ?? null,
        mcpUrl:
          env.MCP_ORIGIN &&
          URL.canParse(env.MCP_ORIGIN) &&
          new URL(env.MCP_ORIGIN).protocol === "https:" &&
          new URL(env.MCP_ORIGIN).origin === env.MCP_ORIGIN
            ? env.MCP_ORIGIN + "/mcp"
            : null,
        webhooks:
          !env.MCP_ORIGIN || !env.MCP_WEBHOOK_ORIGINS
            ? "off"
            : env.MCP_WEBHOOK_ORIGINS === "discover"
              ? "discover"
              : "restricted",
      },
      smtpHost: smtpHost(env),
      region: env.AWS_REGION || null,
      providers: { cloudflare: configured(env, "cloudflare"), ses: configured(env, "ses") },
      aliases: aliases
        .filter((row) => validAddress(row.address))
        .map((row) => ({
          address: row.address,
          destinations: readDestinations(row),
          enabled: !!row.enabled,
          provider: row.provider,
          sendApi: row.send_api === 1,
          sendSmtp: row.send_smtp === 1,
          hasPassword: !!row.hasPassword,
          expiresAt: row.expires_at ?? undefined,
          ruleUsage: row.ruleCount ? { count: row.ruleCount, catchAll: !!row.catchAll } : undefined,
        })),
    })
  }

  return aliasesApi(request, pathname, env, ctx)
}

export default {
  async fetch(request: Request, env: Env, ctx?: Context) {
    try {
      const url = new URL(request.url)
      const { pathname } = url
      if (pathname === "/mcp") return await mcp(request, env)
      if (pathname.startsWith("/api/")) return await api(request, url, env, ctx)
      return (await oauth(request, env)) ?? error("Not found.", 404)
    } catch {
      return error("Request failed. Check the database and Worker configuration.", 500)
    }
  },
  async email(message: Parameters<typeof email>[0], env: Env, ctx?: Context) {
    return email(message, await withDomains(env), ctx)
  },
  async scheduled(controller: unknown, env: Env) {
    return scheduled(controller, await withDomains(env))
  },
  async connect(
    socket: Parameters<typeof smtp>[0] & { protocol: string },
    env: Env,
    ctx?: Context,
  ) {
    const host = smtpHost(env)
    if (socket.protocol !== "tcp" || !host) return
    await smtp(socket, submission(await withDomains(env), ctx), host)
  },
}
