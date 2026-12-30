import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { parseEnv } from "node:util"
import { setupConfig } from "../scripts/init.mjs"
import { canIdentifyOwner, config as ownerConfig } from "../src/cloudflare-auth.ts"

const entry = fileURLToPath(new URL("../scripts/init.mjs", import.meta.url))
const domain = "Mail.Example.org"
const id = "11111111-aaaa-4bbb-8ccc-111111111111"
const origin = "https://my-worker.demo.workers.dev"
const valid = [domain, id, origin]
const config = "wrangler.jsonc"
const envFile = ".env.ownmx"

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "ownmx-init-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const path = (name) => join(cwd, name)
  const read = (name) => readFileSync(path(name), "utf8")
  const run = (args = valid) =>
    spawnSync(process.execPath, [entry, ...args], { cwd, env: {}, encoding: "utf8" })
  return { path, read, run, files: () => readdirSync(cwd).toSorted() }
}

function prompt(mode, answers) {
  const input = Readable.from(answers.map((answer) => answer + "\n"))
  const output = new PassThrough()
  input.isTTY = true
  output.isTTY = true
  return setupConfig([mode], input, output)
}

test("interactive setup produces the same settings as full positional arguments", async () => {
  assert.deepEqual(
    await prompt("--discover", [id, origin]),
    await setupConfig(["--discover", id, origin]),
  )
  assert.deepEqual(await prompt("--headless", valid), await setupConfig([...valid, "--headless"]))
})

test("interactive setup stops on interruption, EOF, empty input or invalid values", async () => {
  await assert.rejects(prompt("--discover", ["\x03"]), /cancelled/)
  await assert.rejects(prompt("--discover", [id]), /cancelled/)
  await assert.rejects(prompt("--headless", [""]), /cancelled/)
  await assert.rejects(prompt("--discover", ["invalid", origin]), /UUID/)
  await assert.rejects(prompt("--headless", [domain, id, origin + "/"]), /trailing slash/)
})

test("offline init creates a private pair with safe routes and no secret in output", (t) => {
  const { run, path, read, files } = setup(t)
  const result = run()
  assert.equal(result.status, 0)
  assert.deepEqual(files(), [envFile, config])
  if (process.platform !== "win32")
    for (const name of files()) assert.equal(statSync(path(name)).mode & 0o777, 0o600)
  const vars = parseEnv(read(envFile))
  assert.deepEqual(Object.keys(vars).toSorted(), ["OWNMX_ORIGIN", "SESSION_SECRET"])
  assert.equal(vars.OWNMX_ORIGIN, origin)
  assert.ok(result.stdout.includes(origin + "/api/cloudflare/callback"))
  assert.ok(result.stdout.includes(origin + "/api/cli"))
  assert.ok(result.stdout.includes("OWNMX_SESSION"))
  assert.match(vars.SESSION_SECRET, /^[a-f0-9]{64}$/)
  assert.ok(!(result.stdout + result.stderr + read(config)).includes(vars.SESSION_SECRET))
  assert.match(result.stdout, /wrangler secret put SESSION_SECRET --config wrangler\.jsonc/)
  assert.match(result.stdout, /wrangler d1 migrations apply DB --remote --config wrangler\.jsonc/)
  assert.match(result.stdout, /wrangler deploy --config wrangler\.jsonc/)
  assert.doesNotMatch(result.stdout, /--secrets-file/)
  const settings = JSON.parse(read(config))
  assert.equal(settings.name, "my-worker")
  assert.equal(settings.main, "src/index.ts")
  assert.deepEqual(settings.triggers.crons, ["*/5 * * * *"])
  assert.equal(settings.assets.directory, "./public")
  assert.ok(settings.assets.run_worker_first.includes("/mcp"))
  assert.deepEqual(settings.d1_databases, [
    { binding: "DB", database_name: "ownmx", database_id: id },
  ])
  assert.deepEqual(settings.vars, {
    DOMAINS: domain.toLowerCase(),
    CF_ACCOUNT_ID: "replace-with-cloudflare-account-id",
    CF_ADMIN_ID: "",
    CF_CLIENT_ID: "replace-with-cloudflare-client-id",
    CF_ADMIN_ORIGIN: origin,
    MCP_ORIGIN: origin,
    MCP_WEBHOOK_ORIGINS: "discover",
  })
  const second = run()
  assert.equal(second.status, 1)
  assert.equal(parseEnv(read(envFile)).SESSION_SECRET, vars.SESSION_SECRET)
})

test("headless runs omit assets and provision fresh encryption keys", (t) => {
  const results = [setup(t), setup(t)].map(({ run, read }) => {
    assert.equal(run([...valid, "--headless"]).status, 0)
    assert.equal(Object.hasOwn(JSON.parse(read(config)), "assets"), false)
    return parseEnv(read(envFile)).SESSION_SECRET
  })
  assert.notEqual(results[0], results[1])
})

test("both installation modes allow only ID lookup until the owner is configured", (t) => {
  for (const args of [
    ["--discover", id, origin],
    [...valid, "--headless"],
  ]) {
    const { run, read } = setup(t)
    const result = run(args)
    assert.equal(result.status, 0)
    assert.ok(result.stdout.includes(origin + "/api/cloudflare/identify"))
    const env = {
      ...JSON.parse(read(config)).vars,
      ...parseEnv(read(envFile)),
      CF_ACCOUNT_ID: "a".repeat(32),
      CF_CLIENT_ID: "example-client",
    }
    const url = new URL(origin)
    assert.ok(canIdentifyOwner(url, env))
    assert.equal(ownerConfig(url, env), null)
    env.CF_ADMIN_ID = "b".repeat(32)
    assert.equal(canIdentifyOwner(url, env), false)
    assert.equal(ownerConfig(url, env).owner, env.CF_ADMIN_ID)
  }
})

test("invalid inputs never write files or echo supplied credentials", (t) => {
  const { run, files } = setup(t)
  for (const args of [
    [],
    ["--discover"],
    ["--headless"],
    ["a@example.org", id, origin],
    ["*.example.org", id, origin],
    ["127.0.0.1", id, origin],
    [domain, "not-a-uuid", origin],
    [...valid, "--other"],
    [...valid, "--headless", "extra"],
    ...[
      "http://worker.demo.workers.dev",
      "https://demo.workers.dev",
      origin + "/",
      origin + "/mcp",
      origin + ".example.org",
      "https://worker.-account.workers.dev",
      "https://me:secret@worker.demo.workers.dev",
      origin + "?q=secret",
    ].map((url) => [domain, id, url]),
  ]) {
    const result = run(args)
    assert.equal(result.status, 1)
    assert.doesNotMatch(result.stdout + result.stderr, /secret/)
    assert.deepEqual(files(), [])
  }
})

test("either existing path stops setup without modifying data or following a symlink", (t) => {
  for (const name of [config, envFile]) {
    const { run, read, path, files } = setup(t)
    writeFileSync(path(name), "existing")
    assert.equal(run().status, 1)
    assert.match(run(["--discover"]).stderr, /Keep your existing/)
    assert.equal(read(name), "existing")
    assert.deepEqual(files(), [name])
  }
  if (process.platform !== "win32") {
    const { run, path, files } = setup(t)
    symlinkSync(path("nonexistent"), path(envFile))
    assert.equal(run().status, 1)
    assert.deepEqual(files(), [envFile])
  }
})

test("discovery lets the portal start without domain configuration", (t) => {
  const { run, read } = setup(t)
  assert.equal(run(["--discover", id, origin, "--headless"]).status, 1)
  const result = run(["--discover", id, origin])
  assert.equal(result.status, 0)
  assert.equal(JSON.parse(read(config)).vars.DOMAINS, "")
  assert.ok(result.stdout.includes(origin + "/#domains"))
})
