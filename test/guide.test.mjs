import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { dnsHosts, guide, sendServices } from "../public/setup.js"

const domain = "mail.example.org"
const offline =
  "data:text/javascript," + encodeURIComponent("globalThis.fetch = () => process.exit(97)")
function run(args, valid = true) {
  const result = spawnSync(process.execPath, ["--import", offline, "scripts/guide.mjs", ...args], {
    encoding: "utf8",
    env: {
      OWNMX_ORIGIN: "https://private-worker.example",
      OWNMX_SESSION: "ownmx_cli_" + "sensitive".repeat(5),
    },
  })
  assert.notEqual(result.status, 97, "Guide attempted a network request")
  assert.doesNotMatch(result.stdout + result.stderr, /private-worker|sensitive/i)
  if (valid) assert.equal(result.status, 0, result.stderr)
  else {
    assert.ok(result.status > 0)
    assert.doesNotMatch(result.stderr, /mail\.example\.org/i)
  }
  return result.stdout
}

test("the offline CLI defaults to Cloudflare forwarding without sending instructions", () => {
  const { dns, receive } = guide(domain)
  assert.deepEqual(JSON.parse(run([domain.toUpperCase(), "--json"])), { dns, receive })
  const text = run([domain, "cloudflare", "none"])
  assert.ok(text.includes(dns[0]) && text.includes(receive[0]))
  assert.doesNotMatch(text, /SMTP|Gmail|Email Sending/)
})

test("a sender adds the same setup steps and links as the dashboard", () => {
  const args = ["route53", "ses", "ap-south-1"]
  assert.deepEqual(
    JSON.parse(run([domain.toUpperCase(), ...args, "--json"])),
    guide(domain, ...args),
  )
  const help = run(["--help"])
  for (const { id } of [...dnsHosts, ...sendServices, { id: "none" }])
    assert.ok(help.includes(id), id)
})

test("invalid guide options fail without printing the submitted input", () => {
  for (const args of [
    [],
    ["sensitive@" + domain],
    [domain, "sensitive-host"],
    [domain, "route53", "sensitive-sender"],
    [domain, "route53", "ses", "sensitive-region"],
    [domain, "route53", "smtp", "us-east-1"],
    [domain, "route53", "ses", "us-east-1", "sensitive-extra"],
    [domain, "--sensitive"],
    [domain, "--json", "--json"],
  ])
    assert.equal(run(args, false), "")
})
