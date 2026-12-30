import assert from "node:assert/strict"
import test from "node:test"
import { issueCli } from "../src/cloudflare-auth.ts"
import worker from "../src/index.ts"
import { browserSession, configureCloudflare } from "./support/session.mjs"
import { database } from "./support/sqlite.mjs"

const origin = "https://admin.example.org"
const domain = "example.org"
const query = "?domain=" + domain

async function setup(t) {
  const env = {
    DB: database(),
    SESSION_SECRET: crypto.randomUUID(),
    DOMAINS: "example.org,mail.example.org",
  }
  t.after(() => env.DB.close())
  configureCloudflare(env, origin)
  const cli = { authorization: "Bearer " + (await issueCli(env, Infinity)).token }
  function request(search, headers = cli, method = "GET") {
    return worker.fetch(new Request(origin + "/api/routes" + search, { method, headers }), env)
  }
  return { env, request }
}

test("route exports contain only the selected domain's forwarding data in matching order", async (t) => {
  const { env, request } = await setup(t)
  const expiresAt = Math.floor(Date.now() / 1000) + 3600
  // The expired alias is still enabled in storage until scheduled cleanup runs.
  await env.DB.prepare(
    `INSERT INTO aliases(address,destinations,enabled,expires_at,provider,secret,send_api,send_smtp)
     VALUES
       ('shop-old@example.org','["retired@example.net"]',1,1,'ses','old-digest',1,1),
       ('paused@example.org','["paused@example.net"]',0,NULL,NULL,NULL,0,0),
       ('hello@mail.example.org','["other@example.net"]',1,NULL,NULL,NULL,0,0),
       ('hello@example.org','["Owner@example.net","backup@example.net"]',1,?,'cloudflare','digest',1,1)`,
  )
    .bind(expiresAt)
    .run()
  await env.DB.prepare(
    `INSERT INTO inbound_rules(domain,kind,pattern,target,priority,enabled)
     VALUES
       ('example.org','catchall','*','hello@example.org',1,1),
       ('example.org','wildcard','shop-*','hello@example.org',20,1),
       ('mail.example.org','catchall','*','hello@mail.example.org',1,1),
       ('example.org','regex','^shop-[0-9]+$','paused@example.org',20,1),
       ('example.org','wildcard','shop-a*','hello@example.org',5,0)`,
  ).run()

  const response = await request(query)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  assert.equal(response.headers.get("Content-Type"), "application/json")
  assert.equal(response.headers.get("Content-Disposition"), 'attachment; filename="routes.json"')
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff")
  const target = "hello@example.org"
  assert.deepEqual(await response.json(), {
    version: 1,
    aliases: [
      {
        address: target,
        destinations: ["Owner@example.net", "backup@example.net"],
        enabled: true,
        expiresAt,
      },
      {
        address: "paused@example.org",
        destinations: ["paused@example.net"],
        enabled: false,
        expiresAt: null,
      },
      {
        address: "shop-old@example.org",
        destinations: ["retired@example.net"],
        enabled: false,
        expiresAt: 1,
      },
    ],
    rules: [
      { domain, kind: "wildcard", pattern: "shop-a*", target, priority: 5, enabled: false },
      { domain, kind: "wildcard", pattern: "shop-*", target, priority: 20, enabled: true },
      {
        domain,
        kind: "regex",
        pattern: "^shop-[0-9]+$",
        target: "paused@example.org",
        priority: 20,
        enabled: true,
      },
      { domain, kind: "catchall", pattern: "*", target, priority: 1, enabled: true },
    ],
  })
})

test("route exports require authentication and one managed domain", async (t) => {
  const { env, request } = await setup(t)
  await env.DB.prepare("INSERT INTO connected_domains(account_id,domain) VALUES (?,?)")
    .bind("c".repeat(32), "unmanaged.example.org")
    .run()
  assert.equal((await request(query, {})).status, 401)
  assert.equal((await request(query, { authorization: "Bearer invalid" })).status, 401)
  assert.equal((await request(query, undefined, "POST")).status, 405)
  const invalid = [
    "",
    "?domain=",
    "?domain=example..org",
    "?domain=unmanaged.example.org",
    query + "&domain=mail.example.org",
    query + "&include=secrets",
  ]
  await Promise.all(
    invalid.map(async (search) => {
      assert.equal((await request(search)).status, 400, search)
    }),
  )
})

test("the owner can export a connected domain before creating its first alias", async (t) => {
  const { env, request } = await setup(t)
  const cookie = await browserSession(t, env, origin)
  assert.equal((await request(query, { cookie, origin: "https://other.example" })).status, 403)
  await env.DB.prepare("INSERT INTO connected_domains(account_id,domain) VALUES (?,?)")
    .bind(env.CF_ACCOUNT_ID, "new.example.org")
    .run()
  const response = await request("?domain=new.example.org", { cookie })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { version: 1, aliases: [], rules: [] })
})

test("oversized exports fail without returning a partial routing plan", async (t) => {
  const { env, request } = await setup(t)
  await env.DB.prepare(
    `WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM sequence WHERE n<1001)
     INSERT INTO aliases(address,destinations,enabled)
     SELECT 'alias-' || n || '@example.org','["owner@example.net"]',1 FROM sequence`,
  ).run()
  const response = await request(query)
  assert.equal(response.status, 413)
  assert.doesNotMatch(await response.text(), /@|destinations/)
})

test("a cross-domain loop cannot appear deliverable in a single-domain file", async (t) => {
  const { env, request } = await setup(t)
  await env.DB.prepare(`INSERT INTO aliases(address,destinations,enabled)
   VALUES ('sales@example.org','["team@mail.example.org"]',1)`).run()
  const result = await request(query)
  assert.equal(result.status, 409)
  assert.doesNotMatch(await result.text(), /@/)
})
