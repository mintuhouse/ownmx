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

test("the public site links every guide and serves its local assets", () => {
  for (const file of guides) {
    assert.ok(layout.includes('href="' + file.replace(/\.md$/, ".html") + '"'), file)
  }
  for (const [, href] of (home + layout).matchAll(/(?:href|src|poster)="([^"]+)"/g)) {
    if (href.startsWith("http") || href.startsWith("{{")) continue
    const [path, id] = href.replace(/\?v=\d+$/, "").split("#")
    const local = path.replace(/\.html$/, ".md")
    assert.ok(existsSync(new URL("docs/" + local, root)), href)
    if (id)
      assert.ok(
        local.endsWith(".md") ? hasSection("docs/" + local, id) : home.includes('id="' + id + '"'),
        href,
      )
  }
})

test("each narrated demo has English captions and written steps for all six scenes", () => {
  assert.equal((home.match(/<figure /g) || []).length, 2)
  for (const [figure] of home.matchAll(/<figure [\s\S]*?<\/figure>/g)) {
    const source = /src="(assets\/\w+\.mp4)"/.exec(figure)?.[1]
    assert.ok(source)
    const movie = readFileSync(new URL("docs/" + source, root))
    assert.equal(movie.toString("ascii", 4, 8), "ftyp")
    assert.ok(movie.includes("moov") && movie.includes("mdat"))
    assert.ok(movie.includes("soun") && movie.includes("mp4a"), source)
    assert.match(figure, /<figcaption>[^<]*AI narration/)
    assert.equal((figure.match(/<li>/g) || []).length, 6)
    assert.match(figure, /controls/)
    const captions = source.replace(/\.mp4$/, ".vtt")
    const track = /<track\b[^>]*>/.exec(figure)?.[0]
    assert.ok(track?.includes('src="' + captions + '"'))
    assert.match(track, /kind="captions"/)
    assert.match(track, /srclang="en"/)
    const [header, ...cues] = read("docs/" + captions)
      .trim()
      .split(/\r?\n\r?\n/)
    assert.equal(header, "WEBVTT")
    assert.equal(cues.length, 6)
    for (const [index, cue] of cues.entries()) {
      const times = /^00:00:(\d\d\.\d{3}) --> 00:00:(\d\d\.\d{3})[^\n]*\n\S/.exec(cue)
      assert.ok(times, cue)
      const start = Number(times[1])
      const end = Number(times[2])
      assert.ok(index * 5 <= start && start < end && end <= (index + 1) * 5, cue)
    }
  }
})

test("dashboard guide links resolve to published pages and sections", () => {
  const links = [...read("public/app.js").matchAll(/guide: "([^"]+)"/g)]
  assert.ok(links.length)
  for (const [, url] of links) {
    const [page, id] = url.split("#")
    const name = page.replace(/\.html$/, ".md")
    assert.ok(guides.includes(name), page)
    if (id) assert.ok(hasSection("docs/" + name, id), url)
  }
})

test("both local demo commands match disposable preview modes", () => {
  const script = read("dev.mjs")
  for (const mode of ["discover", "sample"]) {
    assert.ok(home.includes('value="' + mode + '"'))
    assert.ok(script.includes('process.argv.includes("--' + mode + '")'))
    assert.ok(read("README.md").includes("npm run dev -- --" + mode))
  }
})
