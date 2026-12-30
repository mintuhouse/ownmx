import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  aliasAddress,
  expiryChange,
  expiryLabel,
  expiresSoon,
  randomAliasName,
  ruleUsageLabel,
} from "../public/flow.js"
import { issueCli } from "../src/cloudflare-auth.ts"
import { lookup } from "../src/core.ts"
import worker from "../src/index.ts"
import { submission } from "../src/mail.ts"
import { callTool } from "../src/tools.ts"
import { configureCloudflare } from "./support/session.mjs"
import { database } from "./support/sqlite.mjs"

const origin = "https://admin.example.org"
const domain = "example.org"
const address = "box@example.org"
const alias = {
  address,
  enabled: true,
  provider: "cloudflare",
  destinations: ["inbox@example.net"],
  sendApi: true,
  sendSmtp: true,
}

async function setup(t, path) {
  const env = {
    DB: database(path),
    DOMAINS: domain,
    SESSION_SECRET: crypto.randomUUID(),
    CF_EMAIL_TOKEN: "test",
    SMTP_TLS_HOST: "smtp.example.org",
  }
  t.after(() => env.DB.close())
  const outbound = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected delivery"))
  configureCloudflare(env, origin)
  const authorization = "Bearer " + (await issueCli(env, Infinity)).token
  function api(route, method = "GET", data) {
    return worker.fetch(
      new Request(origin + "/api/" + route, {
        method,
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(data),
      }),
      env,
    )
  }
  const state = async () =>
    (await (await api("state")).json()).aliases.find((a) => a.address === address)
  const expire = () =>
    env.DB.prepare("UPDATE aliases SET expires_at=unixepoch() WHERE address=?").bind(address).run()
  return { env, api, state, expire, outbound }
}

test("the editor generates a valid name and distinguishes keeping a deadline from clearing it", () => {
  const local = randomAliasName()
  assert.match(local, /^mx-[a-f0-9]{16}$/)
  assert.equal(aliasAddress(local, domain), local + "@" + domain)
  assert.deepEqual(expiryChange(""), {})
  assert.deepEqual(expiryChange(null), {})
  assert.deepEqual(expiryChange("never"), { expiresAt: null })
  assert.deepEqual(expiryChange("7", 1999), { expiresAt: 604801 })
})

test("expiry warnings include the next seven days and identify catch-all targets", () => {
  const now = 1800000000000
  const due = { ...alias, ...expiryChange("7", now), ruleUsage: { count: 2, catchAll: true } }
  assert.equal(expiresSoon(due, now), true)
  assert.equal(expiresSoon(due, now - 1), false)
  assert.equal(expiresSoon(due, due.expiresAt * 1000), false)
  assert.equal(expiresSoon({ ...due, enabled: false }, now), false)
  assert.equal(expiresSoon(alias, now), false)
  assert.match(expiryLabel(due, now), /^Expires /)
  assert.match(expiryLabel(due, due.expiresAt * 1000), /^Expired /)
  assert.equal(expiryLabel(alias), "")
  assert.match(ruleUsageLabel(due), /2 enabled rules, including the catch-all/)
  assert.equal(ruleUsageLabel({ ruleUsage: { count: 1, catchAll: true } }), "Used by the catch-all")
  assert.equal(
    ruleUsageLabel({ ruleUsage: { count: 1, catchAll: false } }),
    "Used by 1 enabled rule",
  )
  assert.equal(ruleUsageLabel(alias), "")
})

test("invalid deadlines fail closed and unrelated edits preserve deadlines", async (t) => {
  const { api, state } = await setup(t)
  const now = Math.floor(Date.now() / 1000)
  const expiresAt = now + 3600
  await Promise.all(
    [0, now, "later", true, expiresAt + 0.5, 1000 * expiresAt].map(async (value) => {
      assert.equal((await api("aliases", "POST", { ...alias, expiresAt: value })).status, 400)
    }),
  )
  assert.equal((await api("aliases", "POST", { ...alias, expiresAt })).status, 201)
  assert.equal((await api("aliases", "PUT", alias)).status, 200)
  assert.equal((await api("aliases", "PATCH", { address, enabled: false })).status, 200)
  assert.equal((await api("aliases", "PATCH", { address, enabled: true })).status, 200)
  assert.equal((await state()).expiresAt, expiresAt)
  assert.equal((await api("aliases", "PUT", { ...alias, expiresAt: null })).status, 200)
  assert.equal((await state()).expiresAt, undefined)
})

test("the first alias of an automatic mail setup cannot be scheduled to expire", async (t) => {
  const { env, api, state } = await setup(t)
  await env.DB.prepare(`INSERT INTO mail_setups(account_id,domain,worker,zone_id,address,destination,operation,status)
  VALUES (?,'example.org','ownmx','z',?,'inbox@example.net','op','active')`)
    .bind(env.CF_ACCOUNT_ID, address)
    .run()
  assert.equal((await api("aliases", "PUT", { ...alias, ...expiryChange("1") })).status, 409)
  assert.equal((await state()).expiresAt, undefined)
  assert.equal(
    (await api("aliases", "POST", { ...alias, address: "other@example.org", ...expiryChange("1") }))
      .status,
    201,
  )
})

test("expiry takes effect before cron, even after SMTP AUTH, and never releases mail to a catch-all", async (t) => {
  const { env, api, state, expire, outbound } = await setup(t)
  const target = "fallback@example.org"
  assert.equal((await api("aliases", "POST", { ...alias, ...expiryChange("1") })).status, 201)
  assert.equal((await api("aliases", "POST", { ...alias, address: target })).status, 201)
  const rule = { domain, kind: "catchall", target, pattern: "*", priority: 1, enabled: true }
  assert.equal((await api("rules", "POST", rule)).status, 201)
  assert.equal(
    (await api("rules", "POST", { ...rule, kind: "wildcard", pattern: "shop-*", target: address }))
      .status,
    201,
  )
  const { password } = await (await api("password", "POST", { address })).json()
  const smtp = submission(env)
  assert.equal(await smtp.authenticate(address, password), true)
  await expire()
  assert.equal(
    await smtp.submit(address, password, alias.destinations, "From: " + address + "\r\n\r\nhello"),
    false,
  )
  assert.equal(await smtp.authenticate(address, password), false)
  assert.equal((await api("password", "POST", { address })).status, 409)
  assert.equal(
    (
      await api("send", "POST", {
        address,
        to: alias.destinations[0],
        subject: "Test",
        text: "Hello",
      })
    ).status,
    409,
  )
  assert.equal(outbound.mock.callCount(), 0)
  const paused = await state()
  assert.equal(paused.enabled, false)
  assert.equal(paused.hasPassword, false)
  assert.ok(paused.expiresAt <= Date.now() / 1000)
  assert.equal((await callTool(env, "get_status", {})).enabled, 1)
  assert.equal((await callTool(env, "list_aliases", {})).aliases[0].enabled, false)
  await Promise.all(
    [address, "shop-code@example.org"].map(async (to) => {
      let rejection
      await worker.email(
        {
          to,
          setReject(reason) {
            rejection = reason
          },
          forward: () => assert.fail("Unexpected forward"),
        },
        env,
      )
      assert.equal(rejection, "Recipient unavailable")
    }),
  )
  assert.equal((await api("aliases", "POST", alias)).status, 409)
  assert.equal((await api("aliases", "PUT", alias)).status, 409)
  assert.equal((await api("aliases", "PATCH", { address, enabled: true })).status, 200)
  assert.equal((await state()).enabled, true)
  assert.equal((await state()).expiresAt, undefined)
  assert.equal(await smtp.authenticate(address, password), false)
})

test("expiry survives database reopen and scheduled cleanup removes the password digest", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ownmx-expiry-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, "aliases.sqlite")
  const { env, api, expire } = await setup(t, path)
  assert.equal((await api("aliases", "POST", { ...alias, ...expiryChange("1") })).status, 201)
  assert.equal((await api("password", "POST", { address })).status, 200)
  await expire()
  env.DB.close()
  env.DB = database(path)
  const expired = await lookup(env, address)
  assert.equal(expired.enabled, 0)
  assert.equal(expired.secret, null)
  await worker.scheduled({}, env)
  const row = await env.DB.prepare("SELECT * FROM aliases WHERE address=?").bind(address).first()
  assert.equal(row.secret, null)
  assert.equal(row.enabled, 0)
  assert.equal(row.expires_at, expired.expires_at)
  assert.equal((await api("aliases", "PUT", { ...alias, ...expiryChange("7") })).status, 200)
  assert.equal((await lookup(env, address)).enabled, 1)
})

test("extending an active alias keeps its password but a late renewal cannot revive one", async (t) => {
  const { env, api, expire } = await setup(t)
  assert.equal((await api("aliases", "POST", alias)).status, 201)
  const { password } = await (await api("password", "POST", { address })).json()
  const smtp = submission(env)
  assert.equal((await api("aliases", "PUT", { ...alias, ...expiryChange("1") })).status, 200)
  assert.equal(await smtp.authenticate(address, password), true)
  await expire()
  assert.equal((await api("aliases", "PUT", { ...alias, ...expiryChange("7") })).status, 200)
  assert.equal((await lookup(env, address)).enabled, 1)
  assert.equal(await smtp.authenticate(address, password), false)
})
