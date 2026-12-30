import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { validAddress } from "./src/address.ts"
import { issueCli } from "./src/cloudflare-auth.ts"
import { disconnectDomain, withDomains } from "./src/cloudflare-domains.ts"
import { domains, lookup } from "./src/core.ts"
import worker from "./src/index.ts"
import { database } from "./test/support/sqlite.mjs"

const origin = new URL("http://127.0.0.1:8787")
const file = new URL("./.dev.sqlite", import.meta.url)
const discover = process.argv.includes("--discover")
const empty = discover || process.argv.includes("--empty")
const sample = !empty && process.argv.includes("--sample")
const firstRun = !empty && (sample || !existsSync(file))
const mailDomain = "pinepost.example"
const verifiedInbox = "maya.chen@example.com"
const env = {
  DB: empty || sample ? database() : database(file),
  WORKER_NAME: "ownmx",
  DOMAINS: discover ? "" : "northpine.example,mail.northpine.example",
  SESSION_SECRET: crypto.randomUUID(),
  CF_ADMIN_ORIGIN: "https://preview.invalid",
  CF_CLIENT_ID: "local-preview",
  CF_ACCOUNT_ID: "a".repeat(32),
  CF_ADMIN_ID: "b".repeat(32),
  AWS_REGION: "us-east-1",
}

if (firstRun) {
  const maya = verifiedInbox
  const sam = "sam.rivera@example.net"
  const jules = "jules.park@example.org"
  const arun = "arun.shah@example.com"
  const insert = env.DB.prepare(
    "INSERT INTO aliases (address, destinations, enabled, provider, send_api) VALUES (?, ?, ?, ?, ?)",
  )
  const seed = [
    ["billing", [sam], 1, "ses"],
    ["careers", [jules], 1, null],
    ["hello", [maya, sam], 1, "ses"],
    ["invoices", [sam], 1, null],
    ["press", [maya], 0, null],
    ["support", [arun, maya, jules], 1, "cloudflare"],
    ["taken", [sam], 1, null],
    ["team", [jules, arun], 1, null],
    ["alerts@mail.northpine.example", [arun], 1, "cloudflare"],
  ]
  await Promise.all(
    seed.map(([name, destinations, enabled, provider]) => {
      const address = name.includes("@") ? name : name + "@northpine.example"
      return insert
        .bind(address, JSON.stringify(destinations), enabled, provider, Number(Boolean(provider)))
        .run()
    }),
  )
}

// A disposable dashboard with history. Never populate an existing preview DB.
if (sample) {
  await env.DB.prepare(
    "INSERT INTO dmarc_collectors(domain,generation) VALUES ('northpine.example','sample')",
  ).run()
  const events = [
    ["hello", "forward", 2],
    ["billing", "submit", 1],
    ["support", "forward", 3],
    ["careers", "updated", 0],
    ["hello", "forward", 1, 1],
    ["team", "forward", 2],
  ]
  const insert = env.DB.prepare(
    "INSERT INTO route_events(event_id, created_at, payload) VALUES (?, ?, ?)",
  )
  const now = Math.floor(Date.now() / 1000)
  const pending = []
  for (let i = 23; i >= 0; i--) {
    const [local, action, succeeded, failed = 0] = events[i % events.length]
    const time = now - 300 - i * 4 * 3600
    const event = {
      eventId: "evt_" + crypto.randomUUID(),
      name: failed
        ? "mail.failed"
        : { forward: "mail.forwarded", submit: "mail.submitted", updated: "alias.changed" }[action],
      timestamp: new Date(time * 1000).toISOString(),
      data: { alias: local + "@northpine.example", action, succeeded, failed },
      cursor: null,
    }
    pending.push(insert.bind(event.eventId, time, JSON.stringify(event)).run())
  }
  await Promise.all(pending)
}

function sampleSetup() {
  return env.DB.prepare(
    "SELECT address,reports FROM mail_setups WHERE account_id=? AND domain=? AND worker=? AND status='active'",
  )
    .bind(env.CF_ACCOUNT_ID, mailDomain, env.WORKER_NAME)
    .first()
}

// Exercise the same domain and alias triggers as production, without provider calls.
async function previewMail(input, method, reply) {
  const { domain, address, destination } = input
  const fields = Object.keys(input).length
  const reports = input.reports === true
  if (domain !== mailDomain || (method === "DELETE" && fields !== (reports ? 2 : 1)))
    return reply({ error: "Choose the empty sample domain." }, 400)
  if (method === "DELETE") {
    const removed = await env.DB.prepare(
      `DELETE FROM mail_setups WHERE account_id=? AND domain=? AND worker=? AND status='active'
       AND EXISTS (SELECT 1 FROM aliases WHERE address=mail_setups.address AND enabled=1
         AND destinations=json_array(mail_setups.destination) AND provider='cloudflare'
         AND send_api=0 AND send_smtp=0 AND secret IS NULL)
       AND NOT EXISTS (SELECT 1 FROM aliases WHERE address<>mail_setups.address
         AND substr(address,instr(address,'@')+1)=mail_setups.domain)
       AND NOT EXISTS (SELECT 1 FROM inbound_rules WHERE domain=mail_setups.domain)
       AND reports=? AND NOT EXISTS (SELECT 1 FROM dmarc_collectors WHERE domain=mail_setups.domain AND (mail_setups.reports=0 OR generation<>mail_setups.operation))`,
    )
      .bind(env.CF_ACCOUNT_ID, domain, env.WORKER_NAME, Number(reports))
      .run()
    return removed.meta.changes
      ? reply({ domain, status: "disconnected" })
      : reply({ error: "Check DMARC collection, alias changes and extra routes." }, 409)
  }
  if (fields === 1) {
    const setup = await sampleSetup()
    return setup
      ? reply({ domain, address: setup.address, status: "active" })
      : reply({ error: "No setup to resume." }, 409)
  }
  if (
    fields !== (reports ? 4 : 3) ||
    typeof address !== "string" ||
    !validAddress(address) ||
    (reports && address.toLowerCase() === "dmarc-reports@" + mailDomain) ||
    !address.endsWith("@" + mailDomain) ||
    destination !== verifiedInbox
  )
    return reply({ error: "Choose a valid alias and the verified inbox." }, 400)
  const created = await env.DB.prepare(
    `INSERT INTO mail_setups(account_id,domain,worker,zone_id,address,destination,operation,status,reports)
     SELECT ?,?,?,?,?,?,?,'active',?
     WHERE NOT EXISTS (SELECT 1 FROM connected_domains WHERE account_id=? AND domain=?)
       AND NOT EXISTS (SELECT 1 FROM aliases JOIN json_each(destinations) AS dest
         WHERE substr(address,instr(address,'@')+1)=? OR lower(substr(dest.value,instr(dest.value,'@')+1))=?)`,
  )
    .bind(
      env.CF_ACCOUNT_ID,
      domain,
      env.WORKER_NAME,
      "c".repeat(32),
      address.toLowerCase(),
      destination,
      crypto.randomUUID(),
      Number(reports),
      env.CF_ACCOUNT_ID,
      domain,
      domain,
      domain,
    )
    .run()
  return created.meta.changes
    ? reply({ domain, address: address.toLowerCase(), status: "active" }, 201)
    : reply({ error: "This domain is already in use." }, 409)
}

// Only preview-created rows can be removed. The two existing rules stay read-only.
async function previewRoute(url, method, reply) {
  if (method === "GET" && url.searchParams.size === 1 && url.searchParams.has("domain")) {
    const domain = url.searchParams.get("domain")
    const selected = await withDomains(env)
    if (!domains(selected).includes(domain)) return reply({ error: "Choose a domain." }, 400)
    const { results } = await env.DB.prepare(
      "SELECT address,enabled FROM effective_aliases WHERE substr(address,instr(address,'@')+1)=?",
    )
      .bind(domain)
      .all()
    const checks = await Promise.all(
      results.map(({ address, enabled }) => {
        const single = new URL(url)
        single.search = new URLSearchParams({ address })
        return previewRoute(single, method, ({ route, ownership, verified }) => ({
          address,
          enabled: !!enabled,
          route,
          ownership,
          verified,
          loop: false,
        }))
      }),
    )
    const routing =
      domain === "northpine.example" || (domain === mailDomain && !!(await sampleSetup()))
    return reply({ domain, routing, checks })
  }
  const address = url.searchParams.get("address")?.toLowerCase() ?? ""
  if (url.searchParams.size !== 1) return reply({ error: "Choose one alias." }, 400)
  const alias = await lookup(await withDomains(env), address)
  if (!alias) return reply({ error: "Alias not found." }, 404)
  const setup = address.endsWith("@" + mailDomain) && (await sampleSetup())
  if (setup && setup.address === address)
    return method === "GET"
      ? reply({
          routing: true,
          verified: true,
          route: "connected",
          ownership: "managed",
          mailSetup: true,
          canCreate: false,
          canDisconnect: false,
          canForget: false,
        })
      : reply({ error: "Disconnect the managed setup under Domains." }, 409)
  const routing = !!setup || address.endsWith("@northpine.example")
  const external = address === "hello@northpine.example"
  const conflict = address === "taken@northpine.example"
  const ready = routing && !external && !conflict
  const blocked = () => reply({ error: "Refresh and check route ownership." }, 409)
  if (method === "POST" && ready && alias.enabled) {
    const added = await env.DB.prepare(
      `INSERT OR IGNORE INTO route_ownership
       (address,account_id,zone_id,worker,operation,rule_id,snapshot)
       VALUES (?,?,'preview',?,'preview',?,'{}')`,
    )
      .bind(address, env.CF_ACCOUNT_ID, env.WORKER_NAME, crypto.randomUUID())
      .run()
    if (!added.meta.changes) return blocked()
  } else if (method === "DELETE" && ready) {
    const removed = await env.DB.prepare(
      "DELETE FROM route_ownership WHERE address=? AND zone_id='preview' AND operation='preview'",
    )
      .bind(address)
      .run()
    if (!removed.meta.changes) return blocked()
  } else if (method !== "GET") return blocked()
  const managed =
    ready &&
    !!(await env.DB.prepare(
      "SELECT 1 FROM route_ownership WHERE address=? AND zone_id='preview' AND operation='preview'",
    )
      .bind(address)
      .first())
  return reply(
    {
      routing,
      verified: true,
      route: conflict ? "conflict" : external || managed ? "connected" : "missing",
      ownership: conflict ? "conflict" : external ? "external" : managed ? "managed" : "empty",
      canCreate: ready && !!alias.enabled && !managed,
      canDisconnect: managed,
      canForget: false,
    },
    method === "POST" ? 201 : 200,
  )
}

const assetHeaders = Object.fromEntries(
  (await readFile(new URL("./public/_headers", import.meta.url), "utf8"))
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(": ")),
)
const assets = new Map([
  ["/index.html", "text/html"],
  ["/start.js", "text/javascript"],
  ["/app.js", "text/javascript"],
  ["/ui.js", "text/javascript"],
  ["/aliases.js", "text/javascript"],
  ["/domains.js", "text/javascript"],
  ["/providers.js", "text/javascript"],
  ["/forwarding.js", "text/javascript"],
  ["/activity.js", "text/javascript"],
  ["/rules.js", "text/javascript"],
  ["/dmarc.js", "text/javascript"],
  ["/flow.js", "text/javascript"],
  ["/setup.js", "text/javascript"],
  ["/migration.js", "text/javascript"],
  ["/answers.js", "text/javascript"],
  ["/assistant.js", "text/javascript"],
  ["/vendor/chart.umd.min.js", "text/javascript"],
  ["/vendor/ai-ui.js", "text/javascript"],
  ["/Geist.woff2", "font/woff2"],
  ["/metrics.js", "text/javascript"],
  ["/metrics.css", "text/css"],
  ["/fonts.css", "text/css"],
  ["/style.css", "text/css"],
  ["/scene.svg", "image/svg+xml"],
  ["/mark.svg", "image/svg+xml"],
])

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin)
    if (req.headers.host !== origin.host || url.origin !== origin.origin) {
      return res.writeHead(403).end()
    }
    if (url.pathname.startsWith("/api/")) {
      // Only the local preview signs requests, never load deployment secrets here.
      const read = req.method === "GET" || req.method === "HEAD"
      if (
        ((!read || req.headers.origin) && req.headers.origin !== origin.origin) ||
        (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")
      ) {
        return res.writeHead(403).end()
      }
      // Isolated sample zones. Never contact a provider from the preview.
      const zones = ["northpine.example", mailDomain, "lakeview.example", "spruce.example"]
      const discovery = url.pathname === "/api/cloudflare/domains"
      const mail = url.pathname === "/api/cloudflare/mail"
      const route = url.pathname === "/api/cloudflare/route"
      const inboxes = url.pathname === "/api/cloudflare/inboxes"
      if (discovery || mail || route || inboxes || url.pathname === "/api/dns") {
        const reply = (data, status = 200) => {
          res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          res.end(JSON.stringify(data))
        }
        if (inboxes)
          return read ? reply({ inboxes: [verifiedInbox] }) : reply({ error: "Use GET." }, 405)
        if (route) return await previewRoute(url, req.method, reply)
        const domain = url.searchParams.get("domain")
        if ((discovery || mail) && (req.method === "POST" || req.method === "DELETE")) {
          let body = ""
          for await (const chunk of req) {
            body += chunk
            if (body.length > 1024) return reply({ error: "Invalid selection." }, 400)
          }
          let input
          try {
            input = JSON.parse(body)
          } catch {
            return reply({ error: "Invalid JSON." }, 400)
          }
          if (url.search || typeof input?.domain !== "string")
            return reply({ error: "Choose one domain." }, 400)
          if (mail) return await previewMail(input, req.method, reply)
          if (Object.keys(input).length !== 1) return reply({ error: "Choose one domain." }, 400)
          const name = input.domain.toLowerCase()
          if (req.method === "DELETE") {
            const response = await disconnectDomain(await withDomains(env), name)
            return reply(await response.json(), response.status)
          }
          if (!zones.slice(0, 3).includes(name))
            return reply({ error: "Choose an active domain." }, 400)
          await env.DB.prepare(
            "INSERT OR IGNORE INTO connected_domains(account_id,domain) VALUES (?,?)",
          )
            .bind(env.CF_ACCOUNT_ID, name)
            .run()
          return reply({ domain: name }, 201)
        }
        if (mail) return reply({ error: "Use POST or DELETE." }, 405)
        if (!read) return reply({ error: "Use GET." }, 405)
        if (discovery && !domain)
          return reply({
            zones: zones.map((name) => ({
              domain: name,
              status: name === "spruce.example" ? "pending" : "active",
            })),
          })
        const active = domain === mailDomain && (await sampleSetup())
        const mx =
          domain === mailDomain && !active
            ? "missing"
            : domain === "lakeview.example"
              ? "other"
              : "cloudflare"
        return reply({
          domain,
          mx,
          spf: mx,
          dmarc: active || mx === "other" ? "reject" : mx === "missing" ? "missing" : "none",
          bounceMx: active ? "cloudflare" : "missing",
          bounceSpf: active ? "cloudflare" : "missing",
          ownership: active ? "Managed by OwnMX" : undefined,
          dkim: active ? "published" : "missing",
        })
      }
      const headers = new Headers(req.headers)
      if (url.pathname.startsWith("/api/cloudflare/") || url.pathname === "/api/cli")
        return res.writeHead(404).end()
      headers.set("Authorization", "Bearer " + (await issueCli(env, Date.now() + 60000)).token)
      if (headers.has("Origin")) headers.set("Origin", env.CF_ADMIN_ORIGIN)
      const request = new Request(env.CF_ADMIN_ORIGIN + url.pathname + url.search, {
        method: req.method,
        headers,
        body: read ? undefined : req,
        duplex: "half",
      })
      const response = await worker.fetch(request, env)
      if (url.pathname === "/api/dmarc" && response.ok) {
        const view = await response.json()
        if (view.enabled && view.domain === "northpine.example" && !view.reports.length) {
          const counts = sample ? [36, 42, 28, 49, 30, 27, 16, 23, 39, 32, 28, 18, 19, 25] : [36]
          const today = Math.floor(Date.now() / 86400000) * 86400
          view.reports = counts.map((count, i) => {
            const end = today - i * 86400
            const rows = [
              { ip: "192.0.2.1", count, disposition: "none", spf: true, dkim: true },
              { ip: "2001:db8::1", count: 5, disposition: "none", spf: false, dkim: true },
            ]
            if (i % 3 === 0)
              rows.push({
                ip: "203.0.113.4",
                count: 2,
                disposition: "none",
                spf: false,
                dkim: false,
              })
            return {
              reporter: "Sample receiver",
              policy: "none",
              received: end,
              begin: end - 86400,
              end,
              rows,
            }
          })
        }
        res.writeHead(response.status, Object.fromEntries(response.headers))
        return res.end(JSON.stringify(view))
      }
      res.writeHead(response.status, Object.fromEntries(response.headers))
      return res.end(Buffer.from(await response.arrayBuffer()))
    }
    const path = url.pathname === "/" ? "/index.html" : url.pathname
    if ((req.method !== "GET" && req.method !== "HEAD") || !assets.has(path)) {
      return res.writeHead(404).end()
    }
    const asset = await readFile(new URL("./public" + path, import.meta.url))
    res.writeHead(200, {
      ...assetHeaders,
      "Content-Type": assets.get(path),
      "Cache-Control": "no-store",
    })
    return res.end(asset)
  } catch {
    return res.writeHead(500).end("Preview request failed")
  }
}).listen(Number(origin.port), origin.hostname, () => console.log("Local preview", origin.href))
