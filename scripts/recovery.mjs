import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { readDestinations } from "../src/core.ts"
import { DatabaseSync } from "node:sqlite"

const folder = new URL("../migrations/", import.meta.url)

// Build an empty reference schema from the checked-out migrations. Never run
// SQL from a backup, or a migration, against the operator's database.
function schema(db) {
  const names = db
    .prepare(`
    SELECT type || ':' || name AS item FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'
    UNION ALL SELECT 'column:' || s.name || ':' || c.name
    FROM sqlite_schema s JOIN pragma_table_info(s.name) c WHERE s.type='table'
  `)
    .all()
  return new Set(names.map(({ item }) => item))
}

function history(db) {
  const files = readdirSync(folder)
    .filter((name) => name.endsWith(".sql"))
    .toSorted()
  const applied = db.prepare("SELECT name FROM d1_migrations ORDER BY id").all()
  if (!applied.length || applied.some(({ name }, i) => name !== files[i])) return null
  const expected = new DatabaseSync(":memory:")
  try {
    const apply = (name) => expected.exec(readFileSync(new URL(name, folder), "utf8"))
    for (const name of files.slice(0, applied.length)) apply(name)
    const actual = schema(db)
    const required = schema(expected)
    if (![...required].every((item) => actual.has(item))) return null
    // A truncated ledger can otherwise make existing tables look safe to create.
    const pending = files.slice(applied.length)
    if (pending.length) {
      for (const name of pending) apply(name)
      for (const item of schema(expected)) {
        if (!required.has(item) && actual.has(item)) return null
      }
    }
    return { applied: applied.length, pending: pending.length, required }
  } finally {
    expected.close()
  }
}

function inspect(db) {
  if (
    db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  ) {
    return { status: "failed", reason: "Integrity or foreign key check failed." }
  }
  const migrations = history(db)
  if (!migrations)
    return { status: "failed", reason: "Migration history or schema does not match this checkout." }
  const { applied, pending, required } = migrations
  const has = (table) => required.has("table:" + table)
  const count = (source) => db.prepare("SELECT count(*) AS n FROM " + source).get().n
  const totals = {}
  for (const item of required) {
    if (!item.startsWith("table:")) continue
    const table = item.slice(6)
    totals[table] = count(table)
  }
  const review = []
  if (
    has("route_ownership") &&
    count(`route_ownership WHERE rule_id IS NULL OR
      coalesce(json_extract(snapshot,'$.id'), json_extract(snapshot,'$.tag')) IS NOT rule_id
      OR lower(json_extract(snapshot,'$.matchers[0].value')) IS NOT address
      OR json_extract(snapshot,'$.actions[0].value[0]') IS NOT worker`)
  ) {
    review.push("An exact route has incomplete or inconsistent ownership evidence.")
  }
  if (has("mail_setups")) {
    if (count("mail_setups WHERE status <> 'active'"))
      review.push("An email setup or disconnect was interrupted.")
    if (
      count(`mail_setups s
      LEFT JOIN aliases a ON s.address=a.address
      LEFT JOIN connected_domains c ON s.domain=c.domain AND s.account_id=c.account_id
      LEFT JOIN route_ownership r ON s.address=r.address AND s.account_id=r.account_id
        AND s.zone_id=r.zone_id AND s.worker=r.worker
      WHERE s.status='active' AND (a.address IS NULL OR c.domain IS NULL OR r.rule_id IS NULL
        OR NOT json_valid(s.dmarc) OR NOT json_valid(s.sending) OR NOT json_valid(s.routing)
        OR NOT json_valid(s.sender) OR NOT json_valid(s.settings) OR NOT json_valid(s.catchall))`)
    ) {
      review.push("An active setup is missing a local link or provider snapshot.")
    }
  }
  if (
    required.has("column:mail_setups:reports") &&
    count(`mail_setups s
    LEFT JOIN dmarc_collectors c ON c.domain=s.domain AND c.generation=s.operation
    WHERE s.status='active' AND s.reports=1 AND (c.domain IS NULL OR s.report_route='' OR
      lower(json_extract(s.report_route,'$.matchers[0].value')) IS NOT ('dmarc-reports@' || s.domain)
      OR json_extract(s.report_route,'$.actions[0].value[0]') IS NOT s.worker)`)
  ) {
    review.push("Check the managed DMARC collector and its route.")
  }
  return { status: review.length ? "review" : "checked", applied, pending, totals, review }
}

// A portable, private inventory with no provider authority. Only read the
// columns needed to rebuild forwarding. Preserve order for equal priorities.
function exportRoutes(db, path, applied) {
  const source = applied >= 12 ? "effective_aliases" : "aliases"
  const deadline = applied >= 12 ? "expires_at" : "NULL"
  const aliases = db
    .prepare(
      "SELECT address,destinations,enabled," +
        deadline +
        " AS expiresAt FROM " +
        source +
        " ORDER BY address",
    )
    .all()
  for (const row of aliases) {
    row.destinations = readDestinations(row)
    row.enabled = Boolean(row.enabled)
  }
  const rules =
    applied >= 5
      ? db
          .prepare(
            "SELECT domain,kind,pattern,target,priority,enabled FROM inbound_rules ORDER BY domain,kind='catchall',priority,id",
          )
          .all()
      : []
  for (const rule of rules) rule.enabled = Boolean(rule.enabled)
  writeFileSync(path, JSON.stringify({ version: 1, aliases, rules }, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  })
}

export function checkBackup(file, routes) {
  try {
    if (!lstatSync(file).isFile()) throw new Error()
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN")
      const report = inspect(db)
      if (routes && report.status === "checked") {
        try {
          exportRoutes(db, routes, report.applied)
        } catch {
          return {
            status: "failed",
            reason:
              "Cannot export routes. Check the alias data and use a new output file in a private folder.",
          }
        }
      }
      return report
    } finally {
      db.close()
    }
  } catch {
    // SQLite diagnostics can include a private filename or record.
    return {
      status: "failed",
      reason: "Cannot check this copy. Use a restored SQLite file with D1 migration history.",
    }
  }
}

if (import.meta.main) {
  const [file, ...extra] = process.argv.slice(2)
  if (
    !file ||
    (extra.length && (extra.length !== 2 || extra[0] !== "--routes" || !extra[1])) ||
    file.startsWith("-")
  ) {
    console.error(
      "Usage: node scripts/recovery.mjs /private/restored.sqlite [--routes /private/routes.json]",
    )
    process.exitCode = file === "--help" ? 0 : 1
  } else {
    const result = checkBackup(file, extra[1])
    console.log(JSON.stringify(result, null, 2))
    process.exitCode = result.status === "checked" ? 0 : result.status === "review" ? 2 : 1
  }
}
