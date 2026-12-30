import { issueCli } from "../../src/cloudflare-auth.ts"
import worker from "../../src/index.ts"
import { configureCloudflare } from "./session.mjs"
import { database } from "./sqlite.mjs"

// Only in-memory credentials. No external fetches or provider configuration.
export async function localMcp(origin) {
  const env = {
    DB: database(),
    DOMAINS: "example.org",
    MCP_ORIGIN: origin,
    SESSION_SECRET: crypto.randomUUID(),
  }
  try {
    configureCloudflare(env, origin)
    const authorization = "Bearer " + (await issueCli(env, Infinity)).token
    const response = await worker.fetch(
      new Request(origin + "/api/mcp/grants", {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: "{}",
      }),
      env,
    )
    if (response.status !== 201) throw new Error("Could not create the example grant.")
    return {
      env,
      grant: await response.json(),
      fetcher: (url, init) => worker.fetch(new Request(url, init), env),
    }
  } catch (error) {
    env.DB.close()
    throw error
  }
}
