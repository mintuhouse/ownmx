import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8")
const template = read("wrangler.toml")
const placeholder = "00000000-0000-0000-0000-000000000000"
const withDatabase = (line) => '[[d1_databases]]\nbinding = "DB"\n' + line + "\n"
const { scripts } = JSON.parse(read("package.json"))

// Assertion failures must never print a populated button copy.
function matchesSetting(key, value) {
  const line = template.split("\n").find((item) => item.split("=")[0].trim() === key)
  if (!line) return false
  try {
    const raw = line.slice(line.indexOf("=") + 1).replaceAll("'", '"')
    return isDeepStrictEqual(JSON.parse(raw), value)
  } catch {
    return false
  }
}

// Check the documented layout only. Wrangler validates TOML on deployment.
function restrictedBinding(config) {
  const tables = config.split(/(?=^\[)/m).filter((block) => block.includes("send_email"))
  const [binding] = tables
  return (
    tables.length === 1 &&
    /^\[\[send_email\]\]$/m.test(binding) &&
    /^\s*name\s*=\s*["']EMAIL["']\s*$/m.test(binding) &&
    /^\s*allowed_sender_addresses\s*=\s*\[\s*["'][^"'\s]+@/m.test(binding) &&
    /^\s*allowed_destination_addresses\s*=\s*\[\s*["'][^"'\s]+@/m.test(binding)
  )
}

test("the private button example restricts both senders and destinations", () => {
  const sample = read("docs/deploy.md").split("```toml\n")[1].split("```")[0]
  assert.ok(restrictedBinding(sample))
  for (const key of ["allowed_sender_addresses", "allowed_destination_addresses"])
    assert.ok(!restrictedBinding(sample.replace(key, "missing")))
})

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
    assert.ok(matchesSetting(key, value), key)
  }
  assert.ok(/^\[\[d1_databases\]\]$/m.test(template))
  assert.ok(!/\[vars\]|SESSION_SECRET|CF_ADMIN_/.test(template))
  assert.ok(read(".dev.vars.example").trim() === "SESSION_SECRET=")
  const unprovisioned = matchesSetting("database_id", placeholder)
  if (process.env.GITHUB_REPOSITORY === "mintuhouse/ownmx" || unprovisioned) {
    assert.ok(unprovisioned)
    assert.ok(!template.includes("send_email"))
  } else if (template.includes("send_email")) {
    assert.ok(restrictedBinding(template), "Check EMAIL restrictions in docs/deploy.md")
  }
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
  const runCheck = (root) =>
    spawnSync(process.execPath, [script], { cwd: root, env: {}, encoding: "utf8" })
  const checkDatabase = (config) => {
    writeFileSync(join(cwd, "wrangler.toml"), config)
    return runCheck(cwd)
  }
  assert.equal(
    runCheck(new URL("../", import.meta.url)).status,
    matchesSetting("database_id", placeholder) ? 1 : 0,
  )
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
