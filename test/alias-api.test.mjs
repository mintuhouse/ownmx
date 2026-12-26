import assert from "node:assert/strict"
import test from "node:test"
import { issueCli } from "../src/cloudflare-auth.ts"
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
