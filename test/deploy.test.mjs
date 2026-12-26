import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8")
const template = read("wrangler.toml")
const withDatabase = (line) => template.replace(/^database_id\s*=.*$/m, line)
const { scripts } = JSON.parse(read("package.json"))

test("button and manual installs use the same Worker, schedule, dashboard and D1 binding", () => {
  const manual = JSON.parse(read("wrangler.example.jsonc").replace(/^\s*\/\/.*$/gm, ""))
  for (const [key, value] of Object.entries({
    main: manual.main,
    compatibility_date: manual.compatibility_date,
    ...manual.assets,
    ...manual.triggers,
    binding: manual.d1_databases[0].binding,
    keep_vars: true,
  })) {
    const line = template.split("\n").find((item) => item.startsWith(key + " = "))
    assert.ok(line, key)
    assert.deepEqual(JSON.parse(line.slice(key.length + 3)), value)
  }
  assert.match(template, /^\[\[d1_databases\]\]$/m)
  assert.doesNotMatch(template, /\[vars\]|SESSION_SECRET|CF_ADMIN_|send_email/)
  assert.equal(read(".dev.vars.example").trim(), "SESSION_SECRET=")
})

test("button deploy stops before remote migrations on an unprovisioned copy", (t) => {
  const [check, migrate, publish] = scripts.deploy.split(" && ")
  assert.equal(check, "npm run deploy:check")
  assert.equal(scripts["deploy:check"], "node scripts/deploy-check.mjs")
  assert.equal(
    migrate,
    "npx --yes wrangler@4.169.0 d1 migrations apply DB --remote --config wrangler.toml",
  )
  assert.equal(publish, migrate.replace("d1 migrations apply DB --remote", "deploy"))
  const cwd = mkdtempSync(join(tmpdir(), "ownmx-button-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const script = fileURLToPath(new URL("../scripts/deploy-check.mjs", import.meta.url))
  const checkDatabase = (config) => {
    writeFileSync(join(cwd, "wrangler.toml"), config)
    return spawnSync(process.execPath, [script], { cwd, env: {}, encoding: "utf8" })
  }
  const valid = 'database_id = "11111111-aaaa-4bbb-8ccc-111111111111"'
  for (const line of [
    "",
    'database_id = ""',
    'database_id = "00000000-0000-0000-0000-000000000000"',
    'database_id = "not-a-uuid"',
    "# " + valid,
    '[[d1_databases]]\nbinding = "OTHER"\n' + valid,
  ]) {
    const result = checkDatabase(withDatabase(line))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Missing or invalid D1 ID/)
  }
  assert.equal(checkDatabase(withDatabase(valid)).status, 0)
  assert.equal(checkDatabase(withDatabase(valid.replaceAll('"', "'") + " # provisioned")).status, 0)
})
