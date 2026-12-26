import assert from "node:assert/strict"
import test from "node:test"
import { alignmentTotals } from "../public/flow.js"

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
