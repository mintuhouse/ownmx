import assert from "node:assert/strict"
import test from "node:test"
import { mailInventory } from "../src/mail-inventory.ts"

const domain = "example.org"
const empty = { routing: "", sending: "", dmarc: "", dmarcId: "" }
const date = "2026-12-20T18:15:22.309Z"
const comment = "OwnMX 25a8c2fd-773e-48aa-968e-c10424ed77c2"
function row(n, type, name, content) {
  return {
    id: n.toString(16).padStart(32, "0"),
    type,
    name: name ? name + "." + domain : domain,
    content,
    created_on: date,
    modified_on: date,
    meta: { managed_by_apps: false, auto_added: true },
  }
}
function group(sending = false) {
  const offset = sending ? 5 : 0
  const name = sending ? "cf-bounce" : ""
  const selector = sending ? "cf-bounce" : "cf2024-1"
  return [
    ...[1, 2, 3].map((n) =>
      Object.assign(row(n + offset, "MX", name, "route" + n + ".mx.cloudflare.net"), {
        priority: 20 + n,
      }),
    ),
    row(4 + offset, "TXT", name, '"v=spf1 include:_spf.mx.cloudflare.net ~all"'),
    row(5 + offset, "TXT", selector + "._domainkey", '"v=DKIM1; k=rsa; p=YWJj" "ZGVm"'),
  ]
}
const dmarc = { ...row(11, "TXT", "_dmarc", '"v=DMARC1; p=reject;"'), comment }
const check = (records) => mailInventory(domain, records)

test("unrelated website and verification records do not populate mail inventory", () => {
  assert.deepEqual(check([]), empty)
  assert.deepEqual(
    check([
      row(1, "A", "", "192.0.2.1"),
      row(2, "CNAME", "www", domain),
      row(3, "TXT", "", "site-verification=test"),
    ]),
    empty,
  )
})
test("snapshot boundaries are independent and stable across reordered responses", () => {
  const rows = [...group(), ...group(true), dmarc]
  const before = check(rows)
  assert.deepEqual(before, {
    ...check([dmarc]),
    routing: check(group()).routing,
    sending: check(group(true)).sending,
  })
  assert.equal(before.dmarcId, dmarc.id)
  assert.deepEqual(JSON.parse(before.dmarc), dmarc)
  assert.deepEqual(JSON.parse(before.routing).route1, rows[0])
  assert.deepEqual(JSON.parse(before.sending).dkim, rows[9])
  assert.deepEqual(
    check(
      rows.toReversed().map((r) =>
        Object.fromEntries(
          Object.entries({
            ...r,
            meta: { auto_added: true, managed_by_apps: false },
          }).toReversed(),
        ),
      ),
    ),
    before,
  )
  for (const delta of [
    { ttl: 5 },
    { priority: 1 },
    { id: "f".repeat(32) },
    { modified_on: "2026-12-21T12:12:11Z" },
    { meta: { auto_added: true } },
  ]) {
    assert.notEqual(check([{ ...rows[0], ...delta }, ...rows.slice(1)]).routing, before.routing)
  }
})
test("mail-related records anywhere in the zone prevent an empty verdict", () => {
  for (const [type, name, value] of [
    ["MX", "", "other.example.org"],
    ["MX", "legacy", "."],
    ["CNAME", "x._domainkey", "old.example.net"],
    ["NS", "_domainkey", "other.example.net"],
    ["CNAME", "_dmarc", "example.net"],
    ["TXT", "legacy", '"v=sp" "f1 -all"'],
    ["A", "cf-bounce", "192.0.2.10"],
    ["CNAME", "*", "example.net"],
    ["AAAA", "smtp", "2001:db8::1"],
    ["TXT", "_smtp._tls", "v=TLSRPTv1; rua=mailto:user@example.net"],
    ["TXT", "_bimi", "v=BIMI1"],
    ["TXT", "_dmarc", "v=DMARC1; p=reject;"],
    ["TXT", "_amazonses", "abc"],
  ])
    assert.throws(() => check([row(1, type, name, value)]), /DNS/)
})
test("partial groups, changed or duplicate records and incomplete responses fail closed", () => {
  const rows = group()
  for (const invalid of [
    [{}],
    rows.slice(0, -1),
    group(true).slice(1),
    [...rows, rows[0]],
    [...rows, { ...rows[0], id: "b".repeat(32) }],
    [{ ...dmarc, comment: "ownmx" }],
    [{ ...dmarc, content: "v=DMARC1; p=none" }],
    [dmarc, { ...dmarc, id: "a".repeat(32) }],
    [...rows.slice(0, -1), { ...rows[4], content: "v=DKIM1; p=" }],
    [
      ...rows.slice(0, 3),
      { ...rows[3], content: "v=spf1 include:_spf.mx.cloudflare.net include:other.example ~all" },
      rows[4],
    ],
  ])
    assert.throws(() => check(invalid), /DNS/)
  for (const delta of [
    { modified_on: null },
    { id: "abc" },
    { locked: false },
    { meta: { locked: false } },
    { tags: ["custom"] },
    { comment: "manual" },
    { priority: -1 },
    { name: "another.example" },
  ])
    assert.throws(() => check([{ ...rows[0], ...delta }, ...rows.slice(1)]), /DNS/)
})

test("only the same-domain report address is recognized in a tagged reporting policy", () => {
  const report = {
    ...dmarc,
    content: '"v=DMARC1; p=reject; rua=mailto:dmarc-reports@example.org;"',
  }
  assert.equal(check([report]).dmarcId, dmarc.id)
  for (const content of [
    report.content.replace("example.org", "another.example"),
    report.content.replace("dmarc-reports@", "hello@"),
    report.content.replace("example.org;", "example.org,mailto:also@example.org;"),
  ])
    assert.throws(() => check([{ ...report, content }]))
  assert.throws(() => check([{ ...report, comment: "" }]))
})
