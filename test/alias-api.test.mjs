import assert from "node:assert/strict"
import test from "node:test"
import { aliasesApi } from "../src/aliases.ts"
import { issueCli } from "../src/cloudflare-auth.ts"
import { withDomains } from "../src/cloudflare-domains.ts"
import { lookup, readDestinations } from "../src/core.ts"
import worker from "../src/index.ts"
import { configureCloudflare } from "./support/session.mjs"
import { database } from "./support/sqlite.mjs"

test("alias, password and submission handlers share the admin and body checks", async (t) => {
  const origin = "https://admin.example.org"
  const env = { DB: database(), SESSION_SECRET: crypto.randomUUID(), DOMAINS: "example.org" }
  t.after(() => env.DB.close())
  configureCloudflare(env, origin)
  const token = "Bearer " + (await issueCli(env, Infinity)).token
  await Promise.all(
    ["aliases", "password", "send"].map(async (path) => {
      const post = (body, authorization = token, type = "application/json") =>
        worker.fetch(
          new Request(origin + "/api/" + path, {
            method: "POST",
            headers: { authorization, "Content-Type": type },
            body,
          }),
          env,
        )
      const unauthorized = await post("{", "Bearer invalid")
      assert.equal(unauthorized.status, 401)
      assert.equal(unauthorized.headers.get("Cache-Control"), "no-store")
      assert.equal((await post("{}", token, "text/plain")).status, 415)
      assert.equal((await post(" ".repeat(65537))).status, 413)
      assert.equal((await post("{")).status, 400)
      assert.equal((await post('{"address":"owner@outside.example"}')).status, 400)
    }),
  )
})

test("stale alias writes recheck mixed-case destination domains for the current account", async (t) => {
  const env = { DB: database(), DOMAINS: "example.org", CF_ACCOUNT_ID: "a".repeat(32) }
  t.after(() => env.DB.close())
  // Another request connects a domain after this request resolved its domain list.
  const stale = await withDomains(env)
  await env.DB.prepare(
    "INSERT INTO connected_domains(account_id, domain) VALUES (?, 'example.net'), (?, 'other.example')",
  )
    .bind(env.CF_ACCOUNT_ID, "b".repeat(32))
    .run()
  const save = (method, address, destinations) =>
    aliasesApi(
      new Request("https://admin.example.org/api/aliases", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address, destinations, enabled: true, provider: null }),
      }),
      "/api/aliases",
      stale,
    )

  const address = "hello@example.org"
  const external = ["Owner@Mail.Example.Net", "Backup@Other.Example"]
  assert.equal((await save("POST", address, external)).status, 201)
  const conflict = [...external, "Owner@EXAMPLE.Net"]
  assert.equal((await save("POST", "new@example.org", conflict)).status, 409)
  assert.equal(await lookup(env, "new@example.org"), null)
  assert.equal((await save("PUT", address, conflict)).status, 409)
  assert.deepEqual(readDestinations(await lookup(env, address)), external)
})
