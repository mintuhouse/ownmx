import assert from "node:assert/strict"
import test from "node:test"
import { aliasesApi } from "../src/aliases.ts"
import { cloudflareDomains } from "../src/cloudflare-domains.ts"
import { dmarcApi } from "../src/dmarc.ts"
import { grants } from "../src/grants.ts"
import { rulesApi } from "../src/rules.ts"

const origin = "https://ownmx.demo.workers.dev"
const env = { CF_ACCOUNT_ID: "a".repeat(32), DOMAINS: "example.org" }
const handlers = {
  aliases: (request) => aliasesApi(request, "/api/aliases", env),
  rules: rulesApi,
  "cloudflare/domains": (request) => cloudflareDomains(request, env, "test", ["zone.read"]),
  "mcp/grants": grants,
  dmarc: dmarcApi,
}
const dmarcError = "Select one managed domain and a valid processor setting."

async function check(path, body, status, error, type = "application/json; charset=utf-8") {
  const request = new Request(origin + "/api/" + path, {
    method: path === "dmarc" ? "PUT" : "POST",
    headers: { Origin: origin, Authorization: "Bearer test", "Content-Type": type },
    body,
  })
  const response = await handlers[path](request, env)
  assert.equal(response.status, status)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  assert.deepEqual(await response.json(), { error })
}

for (const [path, limit, noun, invalid] of [
  ["aliases", 65536, "body", "Enter an alias."],
  ["rules", 4096, "request", "Select a domain."],
  ["cloudflare/domains", 1024, "request", "Supply one domain."],
]) {
  test(path + " limits bytes and distinguishes malformed JSON from null", async () => {
    const oversized = "Invalid or oversized " + noun + "."
    await Promise.all([
      check(path, "null".padEnd(limit), 400, invalid),
      check(path, "{", 400, "Invalid JSON."),
      check(path, '"é"'.padEnd(limit), 413, oversized),
      check(path, new Uint8Array([255]), 413, oversized),
    ])
  })
}

test("media type matching and validation errors stay specific to each API", async () => {
  const type = "Application/JSON ; charset=utf-8"
  await Promise.all([
    check("aliases", "null", 415, "JSON required.", type),
    check("rules", "null", 400, "Select a domain.", type),
    check("cloudflare/domains", "null", 400, "Supply one domain.", type),
    check("mcp/grants", "null", 400, "Invalid request."),
    check("mcp/grants", "{", 400, "Invalid JSON."),
    check("mcp/grants", "null".padEnd(1025), 400, "Invalid JSON."),
    check("dmarc", "{", 400, dmarcError),
    check("dmarc", '{"domain":"example.org","enabled":true}'.padEnd(2049), 400, dmarcError),
  ])
})
