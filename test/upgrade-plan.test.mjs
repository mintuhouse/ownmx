import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { upgradePlan } from "../scripts/upgrade-plan.mjs"

const initial = "migrations/0001.sql"
const second = "migrations/0002_rules.sql"
const third = "migrations/0003_reports.sql"
const tree = (files) => new Map(Object.entries({ [initial]: "one", ...files }))

test("upgrade plans separate local edits from upstream changes and preserve deployment settings", () => {
  const base = tree({
    "src/mail.ts": "old",
    "public/ui.js": "old",
    "public/retired.js": "old",
    "wrangler.toml": "template",
    ".github/workflows/checks.yml": "old",
    "package.json": "old",
  })
  const target = tree({
    "src/mail.ts": "new",
    "public/ui.js": "new",
    "public/help.js": "new",
    "wrangler.toml": "new",
    ".github/workflows/checks.yml": "new",
    "package.json": "new",
    [second]: "two",
    [third]: "three",
  })
  const installed = new Map(base)
  installed.set("src/mail.ts", "custom")
  installed.set("public/ui.js", "new")
  installed.set("wrangler.toml", "private")
  installed.set("private-notes.txt", "private")
  installed.delete(".github/workflows/checks.yml")
  installed.set(second, "two")
  assert.deepEqual(upgradePlan(base, target, installed), {
    migrationConflict: false,
    newMigrations: [third],
    alreadyUpdated: 1,
    review: [".github/workflows/checks.yml", "wrangler.toml"],
    conflicts: ["src/mail.ts"],
    add: ["public/help.js"],
    change: ["package.json"],
    remove: ["public/retired.js"],
  })
})

test("an upgrade cannot skip, replace or remove a migration in either copy", () => {
  const older = tree({ [second]: "two" })
  const newer = tree({ [second]: "two", [third]: "three" })
  for (const [base, target, installed] of [
    [older, tree({}), older],
    [older, tree({ [second]: "changed" }), older],
    [older, newer, tree({ [second]: "changed" })],
    [older, newer, tree({})],
    [tree({}), tree({ [third]: "three" }), tree({})],
    [older, newer, tree({ [second]: "two", "migrations/0003_other.sql": "three" })],
    [older, newer, tree({ [second]: "two", "migrations/0002_more.sql": "private" })],
  ]) {
    const plan = upgradePlan(base, target, installed)
    assert.equal(plan.migrationConflict, true)
    assert.deepEqual(plan.newMigrations, [])
    assert.doesNotMatch(JSON.stringify(plan), /private|other|more/)
  }
})

test("local deletions, new file collisions and changed deletions require review", () => {
  const result = upgradePlan(
    tree({ "src/send.ts": "old", "src/removed.ts": "old" }),
    tree({
      "src/send.ts": "new",
      "public/app.js": "new",
      "src/new.ts": "new",
      "docs/guide": "new",
      "test/helpers/a": "new",
    }),
    tree({
      "src/removed.ts": "custom",
      "public/App.js": "local",
      "src/new.ts": "local",
      "docs/guide/notes": "local",
      "test/helpers": "local",
    }),
  )
  assert.deepEqual(result.conflicts, [
    "docs/guide",
    "public/app.js",
    "src/new.ts",
    "src/removed.ts",
    "src/send.ts",
    "test/helpers/a",
  ])
  assert.deepEqual(result.remove, [])
  assert.deepEqual(result.add, [])
})

test("an invalid upgrade reference or unavailable checkout never prints a private path", () => {
  for (const ref of ["--help", "main", "f".repeat(40)]) {
    const result = spawnSync(
      process.execPath,
      ["scripts/upgrade-plan.mjs", ref, "missing-private-directory"],
      { encoding: "utf8" },
    )
    assert.equal(result.status, 2)
    assert.equal(result.stdout, "")
    assert.doesNotMatch(result.stderr, /missing-private-directory/)
  }
})
