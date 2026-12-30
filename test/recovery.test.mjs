import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { checkBackup } from "../scripts/recovery.mjs"

const folder = new URL("../migrations/", import.meta.url)
const migrations = readdirSync(folder)
  .filter((name) => name.endsWith(".sql"))
  .toSorted()

function migrate(db, names) {
  db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)")
  for (const name of names) {
    db.exec(readFileSync(new URL(name, folder), "utf8"))
    db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").run(name)
  }
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ownmx-recovery-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, "private-copy.sqlite")
}

test("restore and upgrade on a disposable copy preserve existing setup evidence and never print personal fields", (t) => {
  const file = fixture(t)
  const source = new DatabaseSync(":memory:")
  const previous = migrations.slice(0, 10)
  migrate(source, previous)
  source.exec(`
    INSERT INTO mail_setups(domain,account_id,worker,zone_id,address,destination,operation,status,
      dmarc,sending,routing,sender,settings,catchall)
    VALUES ('example.org','account','ownmx','zone','hello@example.org','owner@example.net','operation','active',
      '{"id":"dns"}','{"spf":true}','{"mx":true}','{"sender":true}','{"status":"ready"}','{"enabled":false}');
    INSERT INTO route_ownership(address,account_id,zone_id,worker,operation,rule_id,snapshot)
    VALUES('hello@example.org','account','zone','ownmx','route','route-id',
      '{"id":"route-id","matchers":[{"value":"hello@example.org"}],"actions":[{"value":["ownmx"]}]}');
    INSERT INTO aliases(address,destinations,enabled) VALUES ('external@example.org','["owner@example.net"]',1);
    INSERT INTO mcp_grants(id,resource,expires_at,access_hash)
      VALUES('grant','https://admin.example.org/mcp',9999999999,'private-token');
  `)
  source.prepare("VACUUM INTO ?").run(file)
  source.close()
  const prior = checkBackup(file)
  assert.equal(prior.status, "checked")
  assert.equal(prior.pending, migrations.length - previous.length)
  assert.equal(prior.totals.aliases, 2)
  assert.equal(prior.totals.mcp_grants, 1)
  assert.equal(prior.totals.route_ownership, 1)
  const copy = new DatabaseSync(file)
  migrate(copy, migrations.slice(previous.length))
  assert.equal(checkBackup(file).status, "checked")
  copy.exec(`
    INSERT INTO dmarc_collectors(domain,generation) VALUES('example.org','operation');
    UPDATE mail_setups SET reports=1,
      report_route='{"id":"report-id","matchers":[{"value":"dmarc-reports@example.org"}],"actions":[{"value":["ownmx"]}]}';
    UPDATE route_ownership SET worker='replacement';
  `)
  assert.equal(checkBackup(file).status, "review")
  copy.exec("UPDATE route_ownership SET worker='ownmx'")
  copy.close()
  const bytes = readFileSync(file)
  const command = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../scripts/recovery.mjs", import.meta.url)), file],
    { encoding: "utf8" },
  )
  assert.equal(command.status, 0)
  const checked = JSON.parse(command.stdout)
  assert.equal(checked.pending, 0)
  assert.equal(checked.totals.aliases, 2)
  assert.equal(checked.totals.route_ownership, 1)
  assert.equal(checked.totals.dmarc_collectors, 1)
  assert.doesNotMatch(
    command.stdout + command.stderr,
    /example\.|private-copy|private-token|route-id|report-id/,
  )
  assert.deepEqual(readFileSync(file), bytes)
})

test("recovery flags interrupted operations and missing provenance without adopting routes", (t) => {
  const file = fixture(t)
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  migrate(db, migrations)
  db.exec(`
    INSERT INTO mail_setups(domain,account_id,worker,zone_id,address,destination,operation,status)
    VALUES ('example.org','account','ownmx','zone','hello@example.org','owner@example.net','operation','pending');
    INSERT INTO route_ownership(address,account_id,zone_id,worker,operation)
    VALUES('hello@example.org','account','zone','ownmx','route');
  `)
  const result = checkBackup(file)
  assert.equal(result.status, "review")
  assert.equal(result.review.length, 2)
  db.exec("DELETE FROM route_ownership; UPDATE mail_setups SET status='active'")
  const active = checkBackup(file)
  assert.equal(active.status, "review")
  assert.equal(active.totals.route_ownership, 0)
  db.exec("UPDATE mail_setups SET reports=1")
  assert.ok(checkBackup(file).review.some((message) => message.includes("DMARC")))
  db.exec("DROP TRIGGER mail_setup_create")
  assert.equal(checkBackup(file).status, "failed")
})

test("missing, unknown and broken backups fail closed with no path or provider data", (t) => {
  const file = fixture(t)
  assert.equal(checkBackup(file).status, "failed")
  assert.equal(existsSync(file), false)
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  migrate(db, migrations)
  assert.equal(checkBackup(file).status, "checked")
  db.exec("DELETE FROM d1_migrations WHERE id > 10")
  assert.equal(checkBackup(file).status, "failed")
  for (const name of migrations.slice(10))
    db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").run(name)
  db.exec("INSERT INTO d1_migrations(name) VALUES ('private-file.sql')")
  const report = checkBackup(file)
  assert.equal(report.status, "failed")
  assert.doesNotMatch(JSON.stringify(report), /private/)
  db.exec(`DELETE FROM d1_migrations WHERE name='private-file.sql';
    PRAGMA foreign_keys=OFF;
    INSERT INTO inbound_rules(domain,kind,pattern,target,priority,enabled)
    VALUES('example.org','catchall','*','gone@example.org',100,1)`)
  assert.equal(checkBackup(file).status, "failed")
})

test("private routing export retains effective status and omits credentials and provider ownership", (t) => {
  const file = fixture(t)
  const db = new DatabaseSync(file)
  migrate(db, migrations)
  db.exec(`
 INSERT INTO aliases(address,destinations,enabled,provider,send_api,secret,expires_at)
 VALUES ('test@example.org','["inbox@example.net"]',1,'cloudflare',1,'private-digest',1);
 INSERT INTO inbound_rules(domain,kind,pattern,target,priority,enabled)
 VALUES('example.org','catchall','*','test@example.org',10,1);
 `)
  db.close()
  const target = file + ".json"
  assert.equal(checkBackup(file, target).status, "checked")
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), {
    version: 1,
    aliases: [
      {
        address: "test@example.org",
        destinations: ["inbox@example.net"],
        enabled: false,
        expiresAt: 1,
      },
    ],
    rules: [
      {
        domain: "example.org",
        kind: "catchall",
        pattern: "*",
        target: "test@example.org",
        priority: 10,
        enabled: true,
      },
    ],
  })
  assert.equal(checkBackup(file, target).status, "failed")
})
