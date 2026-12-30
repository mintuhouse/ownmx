import assert from "node:assert/strict"
import test from "node:test"
import { adminTarget } from "../scripts/admin.mjs"

test("headless preview and DMARC reads use a single encoded argument and never delete", () => {
  const address = "box+tags@example.org"
  assert.deepEqual(adminTarget("preview-delete", [address]), {
    method: "GET",
    path: "resolve?preview=delete&address=box%2Btags%40example.org",
  })
  assert.deepEqual(adminTarget("resolve", [address]), {
    method: "GET",
    path: "resolve?address=box%2Btags%40example.org",
  })
  for (const command of ["dmarc", "rules", "dns"]) {
    assert.deepEqual(adminTarget(command, ["example.org"]), {
      method: "GET",
      path: command + "?domain=example.org",
    })
  }
  for (const command of ["preview-delete", "dmarc", "resolve", "rules", "dns"]) {
    assert.equal(adminTarget(command, []), null)
    assert.equal(adminTarget(command, [""]), null)
    assert.equal(adminTarget(command, [address, "extra"]), null)
  }
  assert.equal(adminTarget("delete", [address]), null)
  assert.deepEqual(adminTarget("delete", []), { method: "DELETE", path: "aliases" })
  assert.deepEqual(adminTarget("events", ["limit=10"]), { method: "GET", path: "events" })
})
