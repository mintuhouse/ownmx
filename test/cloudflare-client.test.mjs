import assert from "node:assert/strict"
import test from "node:test"
import { cloudflare } from "../src/cloudflare-client.ts"

const account = "a".repeat(32)
const dns = "zones/" + "b".repeat(32) + "/dns_records"
const api = () => cloudflare("delegated")

test("only sending inventories and exact zone queries can omit pagination", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, result: [] }))
  assert.deepEqual(await api().list("zones/id/email/sending/subdomains"), [])
  assert.equal(await api().findZone(account, "example.org"), null)
  await assert.rejects(api().zones(account, null), /Incomplete list/)
  await assert.rejects(api().verifiedInboxes(account), /Incomplete list/)
  await assert.rejects(api().list("zones/id/email/routing/rules"), /Incomplete list/)
})

test("DNS count drift restarts the inventory from page one and discards stale rows", async (t) => {
  const requested = []
  t.mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(init.method, "GET")
    const page = Number(new URL(input).searchParams.get("page"))
    requested.push(page)
    const total_count = requested.length === 1 ? 2 : 1
    return Response.json({
      success: true,
      result: [{ id: requested.length }],
      result_info: { page, total_count },
    })
  })
  assert.deepEqual(await api().list(dns), [{ id: 3 }])
  assert.deepEqual(requested, [1, 2, 1])
})

test("Cloudflare errors never replay writes or retry failed API responses", async (t) => {
  const methods = []
  t.mock.method(globalThis, "fetch", async (_input, init) => {
    methods.push(init.method)
    return Response.json({ success: false, errors: [{ message: "private" }] }, { status: 403 })
  })
  await assert.rejects(api().list(dns), /^Error: Cloudflare API$/)
  await assert.rejects(api().post(dns, {}), /^Error: Cloudflare API$/)
  await assert.rejects(api().remove(dns + "/id"), /^Error: Cloudflare API$/)
  assert.deepEqual(methods, ["GET", "POST", "DELETE"])
})
