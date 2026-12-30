import { lstatSync, readFileSync } from "node:fs"
import { validAddress } from "../src/address.ts"
import { aliasesApi } from "../src/aliases.ts"
import { managed, lookup, readDestinations } from "../src/core.ts"
import { isObject, isStringList } from "../src/json.ts"
import { previewRecipient, rulesApi } from "../src/rules.ts"
import { database } from "../test/support/sqlite.mjs"

const usage =
  "Usage: node scripts/check-routes.mjs routes.json cases.json [--at=UNIX_SECONDS] [--json]"
const lastSecond = 253402300799
class Invalid extends Error {}
function requireInput(ok, message) {
  if (!ok) throw new Invalid(message)
}
function read(path, label) {
  try {
    const file = lstatSync(path)
    if (!file.isFile() || file.size > 2097152) throw new Error()
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)))
  } catch {
    throw new Invalid("Provide a regular UTF-8 JSON file up to 2 MiB for " + label + ".")
  }
}
function fields(row, allowed) {
  return isObject(row) && Object.keys(row).every((key) => allowed.includes(key))
}
function address(value) {
  return typeof value === "string" && validAddress(value)
}
function post(resource, input) {
  return new Request("https://offline.example/api/" + resource, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}
async function loadAlias(env, row, index, now) {
  const { expiresAt = null, enabled } = row
  const label = "Alias " + (index + 1)
  requireInput(
    typeof enabled === "boolean" &&
      (expiresAt === null ||
        (Number.isSafeInteger(expiresAt) && expiresAt > 0 && expiresAt <= lastSecond)),
    label + " needs an enabled flag and a valid optional Unix deadline.",
  )
  // Freeze every deadline at the same instant. Preserve expired aliases so
  // exact addresses still take precedence over broader patterns.
  const expired = expiresAt !== null && expiresAt <= now
  const req = post("aliases", {
    address: row.address,
    destinations: row.destinations,
    provider: null,
    enabled: enabled && !expired,
  })
  const res = await aliasesApi(req, "/api/aliases", env)
  requireInput(res.ok, label + " is duplicated or has invalid, repeated or internal destinations.")
  return expired
}
async function load(env, plan, now) {
  requireInput(
    fields(plan, ["version", "aliases", "rules"]) &&
      plan.version === 1 &&
      Array.isArray(plan.aliases) &&
      plan.aliases.length > 0 &&
      plan.aliases.length <= 1000 &&
      Array.isArray(plan.rules) &&
      plan.rules.length <= 1000,
    "Use a v1 routing export with 1–1000 aliases and up to 1000 rules.",
  )
  const domains = new Set()
  for (const [i, row] of plan.aliases.entries()) {
    requireInput(
      fields(row, ["address", "enabled", "destinations", "expiresAt"]) && address(row.address),
      "Check the address and fields of alias " + (i + 1) + ".",
    )
    domains.add(row.address.split("@")[1].toLowerCase())
  }
  env.DOMAINS = Array.from(domains).join(",")
  const expired = new Set()
  for (const [i, row] of plan.aliases.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- Report the first invalid row and stop before the next write.
    if (await loadAlias(env, row, i, now)) expired.add(row.address.toLowerCase())
  }
  for (const [i, rule] of plan.rules.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- Insertion order breaks ties of equal priority.
    const res = await rulesApi(post("rules", rule), env)
    requireInput(
      res.ok,
      "Check rule " +
        (i + 1) +
        ". Verify its fields, pattern, target, uniqueness and the 50-rule limit per domain.",
    )
  }
  return expired
}

function rejection(result, expired) {
  if (result.blocked) return "loop"
  if (!result.target) return "unmatched"
  return expired.has(result.target) ? "expired" : "paused"
}

async function check(env, row, index, expired) {
  const number = index + 1
  requireInput(
    fields(row, ["address", "target", "match", "destinations"]) &&
      address(row.address) &&
      managed(env, row.address) &&
      (row.target === null || address(row.target)) &&
      (row.match === undefined ||
        ["exact", "wildcard", "regex", "catchall", "none"].includes(row.match)) &&
      (row.destinations === undefined ||
        (isStringList(row.destinations) && row.destinations.every(address))),
    "Check case " +
      number +
      ". Use a recipient on a listed alias domain and an expected target alias or null.",
  )
  requireInput(
    !row.address.toLowerCase().startsWith("dmarc-reports@"),
    "Case " + number + " needs live DMARC collector state. Use the authenticated resolve command.",
  )
  const result = await previewRecipient(env, row.address)
  const target = result.enabled && !result.blocked ? result.target : null
  const mismatches = []
  if (target !== (row.target?.toLowerCase() ?? null)) mismatches.push("target")
  if (row.match !== undefined && row.match !== result.match) mismatches.push("match")
  if (row.destinations) {
    const destinations = target ? readDestinations(await lookup(env, target)) : []
    // Only ordering is irrelevant. Mailbox names are passed to the provider verbatim.
    if (JSON.stringify(row.destinations.toSorted()) !== JSON.stringify(destinations.toSorted()))
      mismatches.push("destinations")
  }
  return {
    case: number,
    ok: !mismatches.length,
    match: result.match,
    action: target ? "forward" : "reject",
    reason: target ? undefined : rejection(result, expired),
    mismatches,
  }
}

async function run(args) {
  const [routes, cases, ...options] = args
  requireInput(routes && cases, usage)
  let at
  let json = false
  for (const option of options) {
    if (!json && option === "--json") json = true
    else if (at === undefined && option.startsWith("--at=")) {
      const value = option.slice(5)
      requireInput(
        /^\d{1,12}$/.test(value) && Number(value) <= lastSecond,
        "Use whole Unix seconds from 0 through 253402300799 for --at.",
      )
      at = Number(value)
    } else throw new Invalid(usage)
  }
  const plan = read(routes, "routes")
  const checks = read(cases, "cases")
  requireInput(
    Array.isArray(checks) && checks.length > 0 && checks.length <= 500,
    "Use an array of 1–500 cases.",
  )
  const env = { DB: database() }
  try {
    const expired = await load(env, plan, at ?? Math.floor(Date.now() / 1000))
    const results = []
    for (const [i, row] of checks.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- Bound memory and keep errors in file order.
      results.push(await check(env, row, i, expired))
    }
    const failed = results.filter((row) => !row.ok).length
    const passed = results.length - failed
    if (json) console.log(JSON.stringify({ at, passed, failed, results }))
    else {
      if (at !== undefined)
        console.log("Checking deadlines at " + new Date(at * 1000).toISOString())
      for (const row of results) {
        const label = row.ok ? "PASS" : "FAIL"
        const detail = row.ok ? "" : " · check " + row.mismatches.join(", ")
        const reason = row.reason ? " (" + row.reason + ")" : ""
        console.log(
          label + " " + row.case + " · " + row.match + " → " + row.action + reason + detail,
        )
      }
      console.log(passed + " passed · " + failed + " failed · offline only")
    }
    if (failed) process.exitCode = 1
  } finally {
    env.DB.close()
  }
}

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === "--help") console.log(usage)
else
  try {
    await run(args)
  } catch (error) {
    // Never echo a private path, pattern, recipient or provider configuration.
    const message = error instanceof Invalid ? error.message : "Unable to check this routing plan."
    if (args.includes("--json")) console.log(JSON.stringify({ error: message }))
    else console.error(message)
    process.exitCode = 2
  }
