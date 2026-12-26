import assert from "node:assert/strict"
import test from "node:test"
import { gzipSync } from "node:zlib"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import worker from "../src/index.ts"
import { collector, ingest } from "../src/dmarc.ts"
import { database } from "./support/sqlite.mjs"
import { browserSession } from "./support/session.mjs"

const origin = "https://owner.example.org"
const domain = "example.org"
const address = "dmarc-reports@" + domain
const end = Math.floor(Date.now() / 1000) - 10
const sample = (name = domain, auth = "pass", id = "secret-report-id") => {
  const xml = `<feedback><report_metadata><org_name>Example</org_name><report_id>${id}</report_id><date_range><begin>${end - 86400}</begin><end>${end}</end></date_range></report_metadata>
  <policy_published><domain>${name}</domain><p>reject</p></policy_published>
  <record><row><source_ip>192.0.2.2</source_ip><count>56</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>fail</spf></policy_evaluated></row></record></feedback>`
  return new Response(
    "Authentication-Results: mx.cloudflare.net; dmarc=" +
      auth +
      "\r\nContent-Type: application/gzip\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
      gzipSync(xml).toString("base64"),
  ).body
}
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ownmx-reports-"))
  const path = join(dir, "db.sqlite")
  const env = {
    DB: database(path),
    DOMAINS: domain + ",second.example",
    SESSION_SECRET: crypto.randomUUID(),
  }
  t.after(() => {
    env.DB.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const cookie = await browserSession(t, env, origin)
  const request = (url, body, method = body ? "PUT" : "GET", auth = { cookie, origin }) =>
    worker.fetch(
      new Request(origin + "/api/" + url, {
        method,
        headers: { "Content-Type": "application/json", ...auth },
        body: JSON.stringify(body),
      }),
      env,
    )
  const get = async (name = domain) => (await request("dmarc?domain=" + name)).json()
  const toggle = (enabled) => request("dmarc", { domain, enabled })
  const receive = async (raw) => {
    let rejected = false
    await worker.email(
      {
        to: address,
        raw,
        setReject: () => {
          rejected = true
        },
        forward: () => assert.fail("collector forwarded mail"),
      },
      env,
    )
    return !rejected
  }
  return { env, request, get, toggle, receive, path }
}
test("DMARC is owner-only and opt-in, validates input and never replaces an alias", async (t) => {
  const { get, request, toggle } = await setup(t)
  assert.equal((await request("dmarc?domain=" + domain, undefined, "GET", {})).status, 401)
  assert.equal(
    (await request("dmarc", { domain, enabled: true }, "PUT", { origin: "https://other.example" }))
      .status,
    403,
  )
  assert.equal((await request("dmarc?domain=other.example")).status, 400)
  assert.equal((await toggle("true")).status, 400)
  assert.equal((await get()).enabled, false)
  const alias = { address, destinations: ["elsewhere@example.net"], enabled: true, provider: null }
  assert.equal((await request("aliases", alias, "POST")).status, 201)
  assert.equal((await toggle(true)).status, 409)
  assert.equal((await request("aliases", { address }, "DELETE")).status, 200)
  assert.equal((await toggle(true)).status, 200)
  assert.equal((await request("aliases", alias, "POST")).status, 409)
  assert.equal((await (await request("resolve?address=" + address)).json()).match, "dmarc")
})
test("raw inbound gzip to D1 to owner API survives reopen, isolates domains and purges on disable", async (t) => {
  const { env, path, get, toggle, receive } = await setup(t)
  await toggle(true)
  const old = await collector(env, address)
  assert.equal(await receive(sample("second.example")), false)
  assert.equal(await receive(sample(domain, "fail")), false)
  assert.equal(await receive(new Response("not a report").body), false)
  assert.deepEqual((await get()).reports, [])
  assert.equal(await receive(sample()), true)
  assert.equal(await receive(sample()), true)
  env.DB.close()
  env.DB = database(path)
  const view = await get()
  assert.equal(view.reports.length, 1)
  assert.deepEqual(view.reports[0].rows, [
    { ip: "192.0.2.2", count: 56, spf: false, dkim: true, disposition: "none" },
  ])
  assert.ok(!JSON.stringify(view).includes("secret-report-id"))
  assert.deepEqual((await get("second.example")).reports, [])
  assert.equal((await env.DB.prepare("SELECT count(*) n FROM route_events").first()).n, 0)
  await toggle(false)
  assert.equal((await env.DB.prepare("SELECT count(*) n FROM dmarc_reports").first()).n, 0)
  await toggle(true)
  assert.equal(await ingest(env, old, sample()), false)
  assert.equal(await receive(sample()), true)
  await env.DB.prepare("UPDATE dmarc_reports SET received=unixepoch()-2592000").run()
  assert.deepEqual((await get()).reports, [])
  await worker.scheduled({}, env)
  assert.equal((await env.DB.prepare("SELECT count(*) n FROM dmarc_reports").first()).n, 0)
})
