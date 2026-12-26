import assert from "node:assert/strict"
import { cloudflareLogin } from "../../src/cloudflare-auth.ts"

export function configureCloudflare(env, origin) {
  env.CF_ADMIN_ORIGIN = origin
  env.CF_CLIENT_ID = "test-client"
  env.CF_ACCOUNT_ID = "a".repeat(32)
  env.CF_ADMIN_ID = "b".repeat(32)
}

export async function browserSession(t, env, origin) {
  configureCloudflare(env, origin)
  const access = crypto.randomUUID()
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "https://dash.cloudflare.com/oauth2/token")
      return Response.json({ access_token: access, token_type: "bearer", expires_in: 3600 })
    assert.equal(init.headers.Authorization, "Bearer " + access)
    if (url === "https://api.cloudflare.com/client/v4/user")
      return Response.json({ success: true, result: { id: env.CF_ADMIN_ID } })
    assert.equal(
      url,
      "https://api.cloudflare.com/client/v4/zones?account.id=" + env.CF_ACCOUNT_ID + "&per_page=1",
    )
    return Response.json({ success: true, result: [{ account: { id: env.CF_ACCOUNT_ID } }] })
  })
  const base = origin + "/api/cloudflare/"
  const start = await cloudflareLogin(new Request(base + "login"), env)
  const state = new URL(start.headers.get("location")).searchParams.get("state")
  const cookie = start.headers.get("set-cookie").split(";")[0]
  const response = await cloudflareLogin(
    new Request(base + "callback?code=test&state=" + state, { headers: { cookie } }),
    env,
  )
  const header = response.headers.getSetCookie().find((row) => row.startsWith("__Host-ownmx="))
  assert.ok(header)
  return header.split(";")[0]
}
