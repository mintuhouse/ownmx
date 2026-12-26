import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { test } from "node:test"

const root = new URL("../", import.meta.url)
const read = (name) => readFileSync(new URL(name, root), "utf8")
const home = read("docs/index.html")
const layout = read("docs/_layouts/default.html")
const guides = readdirSync(new URL("docs/", root)).filter((file) => file.endsWith(".md"))

function hasSection(file, id) {
  return Array.from(read(file).matchAll(/^#+ (.+)$/gm), ([, heading]) =>
    heading
      .toLowerCase()
      .replace(/[^a-z0-9 -]/g, "")
      .replaceAll(" ", "-"),
  ).includes(id)
}

test("Markdown links and section references resolve from the checkout", () => {
  const pages = [
    ...guides.map((name) => "docs/" + name),
    "README.md",
    "AGENTS.md",
    "SECURITY.md",
    "CONTRIBUTING.md",
  ]
  for (const page of pages) {
    for (const [, href] of read(page).matchAll(/\]\(([^ )]+)\)/g)) {
      if (href.startsWith("https://") || href.startsWith("http://")) continue
      const target = new URL(href, new URL(page, root))
      const label = page + " links to " + href
      assert.ok(target.href.startsWith(root.href) && existsSync(target), label)
      if (target.hash) assert.ok(hasSection(target, target.hash.slice(1)), label)
    }
  }
})

test("the public site links every guide and ships sample videos with written steps", () => {
  for (const file of guides) {
    assert.ok(layout.includes('href="' + file.replace(/\.md$/, ".html") + '"'), file)
  }
  for (const [, href] of (home + layout).matchAll(/(?:href|src|poster)="([^"]+)"/g)) {
    if (href.startsWith("http") || href.startsWith("{{")) continue
    const [path, id] = href.split("#")
    const local = path.replace(/\.html$/, ".md")
    assert.ok(existsSync(new URL("docs/" + local, root)), href)
    if (id)
      assert.ok(
        local.endsWith(".md") ? hasSection("docs/" + local, id) : home.includes('id="' + id + '"'),
        href,
      )
  }
  assert.equal((home.match(/<figure /g) || []).length, 2)
  for (const [figure] of home.matchAll(/<figure [\s\S]*?<\/figure>/g)) {
    const source = /src="(assets\/\w+\.mp4)"/.exec(figure)?.[1]
    assert.ok(source)
    const movie = readFileSync(new URL("docs/" + source, root))
    assert.equal(movie.toString("ascii", 4, 8), "ftyp")
    assert.ok(movie.includes("moov") && movie.includes("mdat"))
    assert.match(figure, /<ol>/)
    assert.match(figure, /controls/)
  }
})
