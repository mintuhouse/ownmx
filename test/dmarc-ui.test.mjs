import assert from "node:assert/strict"
import test from "node:test"
import { alignmentTotals, dailyAlignment } from "../public/flow.js"

test("chart groups by receipt day in UTC, oldest first, without inventing missing days", () => {
  const first = Date.parse("2025-12-31T23:59:59Z") / 1000
  assert.deepEqual(dailyAlignment([]), [])
  assert.deepEqual(
    dailyAlignment([
      { received: first + 1, rows: [{ count: 11, spf: true }] },
      { received: first + 3 * 86400, rows: [{ count: 1 }] },
      { received: first, rows: [{ count: 2, dkim: true }] },
      { received: first + 60, rows: [{ count: 4 }] },
    ]),
    [
      { date: "2025-12-31", total: 2, passed: 2, failed: 0 },
      { date: "2026-01-01", total: 15, passed: 11, failed: 4 },
      { date: "2026-01-03", total: 1, passed: 0, failed: 1 },
    ],
  )
  assert.throws(() => dailyAlignment([{ received: first, rows: [{ count: -1 }] }]), /Invalid DMARC/)
})

test("DMARC totals weight messages and count either aligned check once", () => {
  assert.deepEqual(alignmentTotals([]), { total: 0, passed: 0, failed: 0 })
  assert.throws(() => alignmentTotals([{ count: "<img>" }]), /Invalid DMARC/)
  assert.deepEqual(
    alignmentTotals([
      { count: 25, spf: true, dkim: true, disposition: "none" },
      { count: 5, spf: false, dkim: true, disposition: "none" },
      { count: 2, spf: true, dkim: false, disposition: "none" },
      { count: 3, spf: false, dkim: false, disposition: "none" },
      { count: 4, spf: false, dkim: false, disposition: "reject" },
    ]),
    { total: 39, passed: 32, failed: 7 },
  )
})
