import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import test from "node:test"

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8")

test("every portal module is reachable from start.js and served by the local preview", () => {
  const root = new URL("../public/", import.meta.url)
  const preview = read("dev.mjs")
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
    for (const [, next] of code.matchAll(/(?:from |import\()"\.\/([\w-]+\.js)"/g)) visit(next)
    active.delete(file)
    modules.add(file)
  }
  assert.match(read("public/index.html"), /type="module" src="\/start\.js"/)
  visit("start.js")
  assert.deepEqual(modules, new Set(readdirSync(root).filter((path) => path.endsWith(".js"))))
})

test("dashboard styles are available in the standalone preview", () => {
  const preview = read("dev.mjs")
  const html = read("public/index.html")
  for (const css of readdirSync(new URL("../public/", import.meta.url)).filter((file) =>
    file.endsWith(".css"),
  )) {
    assert.ok(html.includes('href="/' + css + '"'), css)
    assert.ok(preview.includes('["/' + css + '", "text/css"]'), css)
  }
})

test("browser assets are pinned, self-hosted and available on loopback", () => {
  const preview = read("dev.mjs")
  const files = {
    "Geist.woff2": "67bf41ef6cef0fc7d3e1e5abe1e04e1e1d4ba0792ae2da13658b72c1b6b7c2ef",
    "vendor/chart.umd.min.js": "372b48e7d4d88925b6209150e6089664f6fa8665bddf265d9996498c4d9f1f2f",
    "vendor/ai-ui.js": "7fc401d62ed2ad098a68267c2da35a38570496395e4bc4f7b1b28b3e46870b68",
  }
  for (const [name, hash] of Object.entries(files)) {
    assert.ok(preview.includes('["/' + name + '"'), name)
    const bytes = readFileSync(new URL("../public/" + name, import.meta.url))
    assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, name)
    if (name.endsWith(".woff2"))
      assert.deepEqual(bytes, readFileSync(new URL("../docs/assets/" + name, import.meta.url)))
  }
  assert.doesNotMatch(
    read("public/vendor/ai-ui.js"),
    /fetch\(|XMLHttpRequest|sendBeacon|WebSocket\(|https?:\/\//,
  )
})
