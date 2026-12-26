import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { sendingPermissions } from "../src/permissions.ts"
import { database } from "./support/sqlite.mjs"

test("upgrading preserves existing senders and never re-grants a revoked channel on restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ownmx-permissions-"))
  const path = join(directory, "aliases.sqlite")
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const legacy = new DatabaseSync(path)
  legacy.exec(readFileSync(new URL("../migrations/0001.sql", import.meta.url), "utf8"))
  legacy.exec(`INSERT INTO aliases(address, destinations, enabled, provider, secret) VALUES
    ('a@example.org','["dest@example.com"]',1,'cloudflare','hash'),
    ('b@example.org','["dest@example.com"]',0,'ses',NULL),
    ('c@example.org','["dest@example.com"]',1,NULL,NULL)`)
  legacy.close()
  let db = database(path)
  t.after(() => db.close())
  const permissions = async () => {
    const { results } = await db.prepare("SELECT * FROM aliases ORDER BY address").all()
    return results.map((row) => [row.send_api, row.send_smtp, row.secret])
  }
  assert.deepEqual(await permissions(), [
    [1, 1, "hash"],
    [1, 1, null],
    [0, 0, null],
  ])
  await db.prepare("UPDATE aliases SET send_api = 0").run()
  db.close()
  db = database(path)
  assert.deepEqual(await permissions(), [
    [0, 1, "hash"],
    [0, 1, null],
    [0, 0, null],
  ])
  await assert.rejects(db.prepare("UPDATE aliases SET send_api = 1 WHERE provider IS NULL").run())
  await assert.rejects(db.prepare("UPDATE aliases SET send_smtp = 2").run())
})

test("omitted channels preserve old PUT settings and default off on single-channel creation", () => {
  const provider = "ses"
  assert.deepEqual(sendingPermissions({}, provider, true), { api: 1, smtp: 1 })
  assert.deepEqual(sendingPermissions({ sendApi: true }, provider, true), { api: 1, smtp: 0 })
  assert.deepEqual(sendingPermissions({ sendSmtp: false }, provider, true), { api: 0, smtp: 0 })
  assert.deepEqual(sendingPermissions({}, provider, false), { api: null, smtp: null })
  assert.deepEqual(sendingPermissions({ sendSmtp: true }, provider, false), { api: null, smtp: 1 })
  assert.deepEqual(sendingPermissions({}, null, false), { api: 0, smtp: 0 })
})
