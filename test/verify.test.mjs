import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { verifyDeployment } from "../scripts/verify.mjs"
import { issueCli } from "../src/cloudflare-auth.ts"
import worker from "../src/index.ts"
import { mcpScope } from "../src/oauth.ts"
import { configureCloudflare } from "./support/session.mjs"
import { database } from "./support/sqlite.mjs"

const origin = "https://ownmx.example.workers.dev"
async function setup(t, intercept) {
  const env = {
    DB: database(),
    SESSION_SECRET: crypto.randomUUID(),
    MCP_ORIGIN: origin,
    MCP_WEBHOOK_ORIGINS: "discover",
  }
  configureCloudflare(env, origin)
  t.after(() => env.DB.close())
  const calls = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const request = new Request(url, init)
    assert.equal(new URL(url).origin, origin)
    assert.equal(init.redirect, "manual")
    calls.push(request)
    return intercept?.(new URL(url).pathname) ?? worker.fetch(request, env)
  })
  const session = (await issueCli(env, Infinity)).token
  return { env, calls, cli: { OWNMX_ORIGIN: origin, OWNMX_SESSION: session } }
}

test("the public check sends no credentials and creates no grants with or without MCP", async (t) => {
  const { env, calls, cli } = await setup(t)
  await verifyDeployment(["--public", origin], cli)
  delete env.MCP_ORIGIN
  await verifyDeployment(["--public"], cli)
  assert.ok(
    calls.every(
      (r) => r.method === "GET" && !r.headers.has("authorization") && !r.headers.has("cookie"),
    ),
  )
  assert.equal(await env.DB.prepare("SELECT id FROM mcp_grants").first(), null)
})

test("a mismatched sign-in callback stops verification before any grant request", async (t) => {
  const { cli, calls } = await setup(t, (path) =>
    path === "/api/cloudflare/login"
      ? Response.redirect(
          "https://dash.cloudflare.com/oauth2/auth?redirect_uri=https://other.example/",
        )
      : null,
  )
  await assert.rejects(verifyDeployment([], cli), /sign-in redirect/)
  assert.equal(calls.length, 1)
  assert.ok(!calls[0].headers.has("authorization"))
})

test("authenticated verification cleans up its grant on an empty installation", async (t) => {
  const { env, cli, calls } = await setup(t)
  await verifyDeployment([], cli)
  assert.equal(calls.filter((r) => r.method === "DELETE").length, 1)
  assert.equal(await env.DB.prepare("SELECT id FROM mcp_grants").first(), null)
})

test("the private plugin template matches the Worker registration", () => {
  const template = JSON.parse(
    readFileSync(new URL("../examples/plugin/.mcp.json", import.meta.url), "utf8"),
  )
  const auth = template.mcpServers.ownmx.extensions["com.openai"].auth
  assert.equal(auth.client.clientId, "ownmx-chatgpt")
  assert.deepEqual(auth.baseScopes, [mcpScope])
  const portal = readFileSync(new URL("../public/activity.js", import.meta.url), "utf8")
  assert.ok(portal.includes(auth.client.clientId) && portal.includes(mcpScope))
})
