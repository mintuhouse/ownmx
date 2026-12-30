// Run from a reviewed upstream checkout. Compare committed file identities,
// without reading file contents or executing code from the installed copy.
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const upstream = fileURLToPath(new URL("../", import.meta.url))
const usage = "node scripts/upgrade-plan.mjs PREVIOUS_UPSTREAM_COMMIT PATH_TO_PRIVATE_COPY"
const sha = /^[0-9a-f]{40}$/

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "protocol.allow=never", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  })
}

function snapshot(root, revision) {
  if (!existsSync(join(root, ".git"))) throw new Error()
  const tree = new Map()
  for (const line of git(root, "ls-tree", "-rz", "--full-tree", revision).split("\0")) {
    if (!line) continue
    const tab = line.indexOf("\t")
    tree.set(line.slice(tab + 1), line.slice(0, tab))
  }
  for (const path of ["package.json", "src/index.ts", "migrations/0001.sql"])
    if (!tree.has(path)) throw new Error()
  return tree
}

function migrations(tree) {
  return [...tree.keys()]
    .filter((path) => path.startsWith("migrations/") && path.endsWith(".sql"))
    .toSorted((a, b) => a.localeCompare(b, "en"))
}

function prefix(older, newer) {
  const files = migrations(newer)
  return migrations(older).every(
    (path, i) => path === files[i] && older.get(path) === newer.get(path),
  )
}

// Only report paths present in public history. A private-only file can block
// an addition (e.g. a directory now occupies the name of a new asset).
export function upgradePlan(base, target, installed) {
  const next = migrations(target)
  const migrationConflict =
    !prefix(base, installed) ||
    !prefix(installed, target) ||
    next.some((path, i) => Number(/^migrations\/(\d{4})(?:_|\.)/.exec(path)?.[1]) !== i + 1)
  const plan = {
    migrationConflict,
    newMigrations: migrationConflict ? [] : next.slice(migrations(installed).length),
    review: [],
    conflicts: [],
    add: [],
    change: [],
    remove: [],
    alreadyUpdated: 0,
  }
  const paths = new Set([...base.keys(), ...target.keys()])
  const localPaths = [...installed.keys()].map((path) => path.toLowerCase())
  for (const path of [...paths].toSorted((a, b) => a.localeCompare(b, "en"))) {
    const before = base.get(path)
    const after = target.get(path)
    const local = installed.get(path)
    if (before === after || (path.startsWith("migrations/") && path.endsWith(".sql"))) continue
    if (local === after) {
      plan.alreadyUpdated++
      continue
    }
    if (/^(wrangler\.|\.dev\.vars|\.git)/.test(path)) {
      plan.review.push(path)
      continue
    }
    const key = path.toLowerCase()
    const blocked =
      !before &&
      localPaths.some(
        (name) => name === key || name.startsWith(key + "/") || key.startsWith(name + "/"),
      )
    if (local !== before || blocked) plan.conflicts.push(path)
    else if (!before) plan.add.push(path)
    else if (!after) plan.remove.push(path)
    else plan.change.push(path)
  }
  return plan
}

function main([previous, path, ...extra]) {
  if (previous === "--help" && !path) {
    console.log(usage)
    return
  }
  if (!sha.test(previous) || !path || extra.length) {
    console.error(usage)
    process.exitCode = 2
    return
  }
  try {
    const target = git(upstream, "rev-parse", "HEAD").trim()
    if (!sha.test(target)) throw new Error()
    git(upstream, "merge-base", "--is-ancestor", previous, target)
    const plan = upgradePlan(
      snapshot(upstream, previous),
      snapshot(upstream, target),
      snapshot(path, "HEAD"),
    )
    console.log(JSON.stringify({ previous, target, ...plan }, null, 2))
    if (plan.migrationConflict || plan.conflicts.length) process.exitCode = 1
  } catch {
    console.error(
      "Check both Git roots and the previous upstream commit. Use a full checkout with the target revision checked out.",
    )
    process.exitCode = 2
  }
}

if (import.meta.main) main(process.argv.slice(2))
