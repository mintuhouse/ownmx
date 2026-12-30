import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { adminTarget } from "../scripts/admin.mjs"

test("admin help separates previews from writes without needing a session", () => {
  const result = spawnSync(process.execPath, ["scripts/admin.mjs", "--help"], {
    encoding: "utf8",
    env: {},
  })
  assert.equal(result.status, 0, result.stderr)
  const [read, write] = result.stdout.split("Make changes or send mail")
  assert.match(read, /preview-rule < request.json +POST \/api\/rules\/preview/)
  assert.match(read, /export-routes example.org NEW_FILE/)
  assert.match(read, /watch-forward hello@example.org/)
  assert.doesNotMatch(read, /DELETE|PATCH|PUT/)
  assert.match(write, /send < request.json +POST \/api\/send/)
  assert.match(write, /delete-rule < request.json +DELETE \/api\/rules/)
  const reference = readFileSync("docs/headless.md", "utf8").split("| Command")[1].split("\n\n")[0]
  for (const [, name] of result.stdout.matchAll(/^  ([a-z-]+) /gm))
    assert.ok(reference.includes("`" + name + "`") || reference.includes("`" + name + " "), name)
})

test("headless preview and DMARC reads use a single encoded argument and never delete", () => {
  const address = "box+tags@example.org"
  assert.deepEqual(adminTarget("preview-rule", []), { method: "POST", path: "rules/preview" })
  assert.deepEqual(adminTarget("preview-dmarc", ["example.org"]), {
    method: "GET",
    path: "dmarc/preview?domain=example.org",
  })
  assert.equal(adminTarget("preview-rule", [address]), null)
  assert.deepEqual(adminTarget("preview-delete", [address]), {
    method: "GET",
    path: "resolve?preview=delete&address=box%2Btags%40example.org",
  })
  assert.deepEqual(adminTarget("resolve", [address]), {
    method: "GET",
    path: "resolve?address=box%2Btags%40example.org",
  })
  for (const command of ["dmarc", "rules", "dns"]) {
    assert.deepEqual(adminTarget(command, ["example.org"]), {
      method: "GET",
      path: command + "?domain=example.org",
    })
  }
  for (const command of ["preview-delete", "preview-dmarc", "dmarc", "resolve", "rules", "dns"]) {
    assert.equal(adminTarget(command, []), null)
    assert.equal(adminTarget(command, [""]), null)
    assert.equal(adminTarget(command, [address, "extra"]), null)
  }
  assert.equal(adminTarget("delete", [address]), null)
  assert.deepEqual(adminTarget("delete", []), { method: "DELETE", path: "aliases" })
  assert.deepEqual(adminTarget("events", ["limit=10"]), { method: "GET", path: "events" })
})

const domain = "example.org"
const alias = {
  address: "private@example.org",
  destinations: ["owner@inbox.example"],
  enabled: true,
  expiresAt: null,
}
const rule = {
  domain,
  kind: "catchall",
  pattern: "*",
  target: alias.address,
  priority: 1,
  enabled: true,
}
const routes = { version: 1, aliases: [alias], rules: [rule] }

// Replace fetch before loading the CLI. Fail the subprocess on unexpected requests.
function exporter(t) {
  const cwd = mkdtempSync(join(tmpdir(), "ownmx-private-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const script = fileURLToPath(new URL("../scripts/admin.mjs", import.meta.url))
  const file = join(cwd, "sensitive-path.json")
  const mock = `import { readFileSync } from "node:fs"
    globalThis.fetch = async (url, options) => {
      if (process.env.STATUS === "0" || String(url) !== "https://worker.example/api/routes?domain=example.org"
        || options.method !== "GET" || options.redirect !== "error"
        || options.headers.Authorization !== "Bearer " + process.env.OWNMX_SESSION) process.exit(97)
      return new Response(readFileSync("fixture"), { status: Number(process.env.STATUS) })
    }`
  function run(data, status = 200, args = [domain, file]) {
    writeFileSync(join(cwd, "fixture"), JSON.stringify(data))
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(mock),
        script,
        "export-routes",
        ...args,
      ],
      {
        cwd,
        encoding: "utf8",
        env: {
          OWNMX_ORIGIN: "https://worker.example",
          OWNMX_SESSION: "ownmx_cli_" + "a".repeat(32),
          STATUS: String(status),
        },
      },
    )
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /private@|inbox\.example|sensitive-path|ownmx_cli_|provider-detail/,
    )
    return result
  }
  return { file, run }
}

test("export-routes saves just forwarding fields to a new private file and prints counts", (t) => {
  const { run, file } = exporter(t)
  const result = run({
    ...routes,
    aliases: [{ ...alias, secret: "provider-detail" }],
    rules: [{ ...rule, id: 42 }],
    extra: true,
  })
  assert.equal(result.status, 0)
  assert.deepEqual(JSON.parse(result.stdout), { aliases: 1, rules: 1 })
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), routes)
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(run({}, 0).status, 1)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), routes)
})

test("export-routes checks arguments before fetch and keeps failure details private", (t) => {
  const { run, file } = exporter(t)
  for (const args of [[domain], [domain, "-"], [alias.address, file], [domain, file, "extra"]])
    assert.equal(run({}, 0, args).status, 1)
  const empty = run({ version: 1, aliases: [], rules: [] })
  assert.equal(empty.status, 1)
  assert.match(empty.stderr, /No aliases/)
  assert.equal(run({ error: "provider-detail" }, 403).status, 1)
  assert.match(run({ error: "provider-detail" }, 409).stderr, /Check forwarding destinations/)
  assert.equal(
    run({ ...routes, aliases: [{ ...alias, address: "hello@other.example" }] }).status,
    1,
  )
  assert.equal(run({ ...routes, rules: [{ ...rule, domain: "other.example" }] }).status, 1)
  assert.equal(
    run({ ...routes, aliases: [{ ...alias, destinations: [{ secret: "provider-detail" }] }] })
      .status,
    1,
  )
  assert.equal(run({ ...routes, rules: [{ ...rule, priority: null }] }).status, 1)
  assert.equal(run({ ...routes, rules: Array.from({ length: 51 }, () => rule) }).status, 1)
  assert.equal(run({ ...routes, aliases: Array.from({ length: 1001 }, () => alias) }).status, 1)
  const full = { ...alias, destinations: Array(10).fill("a".repeat(195)) }
  const large = { ...routes, aliases: Array.from({ length: 1000 }, () => full) }
  assert.ok(JSON.stringify(large).length < 2 * 1024 * 1024)
  assert.ok(JSON.stringify(large, null, 2).length > 2 * 1024 * 1024)
  assert.equal(run(large).status, 1)
  assert.equal(existsSync(file), false)
})
