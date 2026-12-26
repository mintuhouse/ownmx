import { readFileSync, readdirSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

const directory = new URL("../../migrations/", import.meta.url)
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith(".sql"))
  .toSorted()
  .map((name) => ({ name, sql: readFileSync(new URL(name, directory), "utf8") }))

// Keep the same SQL and bound parameters as the Worker, using Node's built-in SQLite.
export function database(path = ":memory:") {
  const db = new DatabaseSync(path)
  db.exec("PRAGMA foreign_keys = ON")
  // Match D1's apply-once behavior when dev and restart tests reopen a file.
  db.exec("CREATE TABLE IF NOT EXISTS local_migrations (name TEXT PRIMARY KEY)")
  const applied = db.prepare("SELECT 1 FROM local_migrations WHERE name=?")
  const mark = db.prepare("INSERT INTO local_migrations(name) VALUES (?)")
  try {
    db.exec("BEGIN IMMEDIATE")
    for (const { name, sql } of migrations) {
      if (applied.get(name)) continue
      db.exec(sql)
      mark.run(name)
    }
    db.exec("COMMIT")
  } catch (error) {
    db.close()
    throw error
  }
  return {
    prepare(sql) {
      const statement = db.prepare(sql)
      function bind(...values) {
        return {
          async first() {
            return statement.get(...values) ?? null
          },
          async all() {
            return { results: statement.all(...values) }
          },
          async run() {
            return { meta: { changes: statement.run(...values).changes } }
          },
        }
      }
      return { bind, ...bind() }
    },
    close() {
      db.close()
    },
  }
}
