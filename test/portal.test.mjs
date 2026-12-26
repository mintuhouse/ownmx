import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import test from "node:test"

test("every portal module is reachable from app.js and served by the local preview", () => {
  const root = new URL("../public/", import.meta.url)
  const preview = readFileSync(new URL("../dev.mjs", import.meta.url), "utf8")
  const modules = new Set()
  const active = new Set()
  function visit(file) {
    assert.ok(!active.has(file), "Import cycle at " + file)
    if (modules.has(file)) return
    active.add(file)
    const code = readFileSync(new URL(file, root), "utf8")
    assert.ok(
      preview.includes('["/' + file + '", "text/javascript"]'),
      "Missing preview route for " + file,
    )
    for (const [, next] of code.matchAll(/from "\.\/([\w-]+\.js)"/g)) visit(next)
    active.delete(file)
    modules.add(file)
  }
  visit("app.js")
  assert.deepEqual(modules, new Set(readdirSync(root).filter((path) => path.endsWith(".js"))))
})
