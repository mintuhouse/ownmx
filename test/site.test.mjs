import assert from "node:assert/strict"
import { hash } from "node:crypto"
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

function checkMovie(movie, id) {
  assert.equal(movie.toString("ascii", 4, 8), "ftyp", id)
  for (const box of ["moov", "mdat", "vide", "soun", "mp4a"]) {
    assert.ok(movie.includes(box), id + " missing " + box)
  }
  // The MP4 movie header stores duration in ticks. Version 1 uses 64-bit times.
  const header = movie.indexOf("mvhd")
  assert.ok(header > 0, id)
  const wide = movie[header + 4] === 1
  const scale = movie.readUInt32BE(header + (wide ? 24 : 16))
  const ticks = wide ? Number(movie.readBigUInt64BE(header + 28)) : movie.readUInt32BE(header + 20)
  assert.ok(Math.abs(ticks / scale - 30) < 0.1, id + " should last 30 seconds")
}

test("four narrated demos have distinct posters, English captions and six steps each", () => {
  const posters = { domain: "setup", route: "route", dmarc: "dmarc", ask: "ask" }
  const seen = new Set()
  function asset(file) {
    const bytes = readFileSync(new URL("docs/assets/" + file, root))
    const digest = hash("sha256", bytes)
    assert.ok(!seen.has(digest), file + " duplicates another demo asset")
    seen.add(digest)
    return bytes
  }
  const tours = home.replaceAll(/\?v=\d+"/g, '"')
  const figures = [...tours.matchAll(/<figure\b[^>]*\bid="([^"]+)"[^>]*>[\s\S]*?<\/figure>/g)]
  assert.deepEqual(
    figures.map(([, id]) => id),
    Object.keys(posters),
  )
  const links = tours.match(/<a\b[^>]*\baria-controls="[^"]+"[^>]*>/g) ?? []
  for (const [figure, id] of figures) {
    const link = links.find((tag) => tag.includes(`aria-controls="${id}"`))
    assert.ok(link?.includes(`href="#${id}"`), id)
    const [, video, body] = /(<video\b[^>]*>)([\s\S]*?)<\/video>/.exec(figure) ?? []
    assert.ok(video?.includes(`src="assets/${id}.mp4"`), id)
    assert.ok(video.includes(`poster="assets/${posters[id]}.jpg"`), id)
    assert.ok(body.includes(`href="assets/${id}.mp4"`), id)
    assert.match(video, /\bcontrols\b/)
    checkMovie(asset(id + ".mp4"), id)
    const poster = asset(posters[id] + ".jpg")
    assert.equal(poster.readUInt16BE(0), 0xffd8, id)
    assert.equal(poster.readUInt16BE(poster.length - 2), 0xffd9, id)
    assert.match(figure, /<figcaption>[^<]*AI narration/)
    const steps = [...figure.matchAll(/<li>([\s\S]*?)<\/li>/g)]
    assert.equal(steps.length, 6, id)
    for (const [, step] of steps) assert.ok(step.trim(), id)
    const track = /<track\b[^>]*>/.exec(body)?.[0]
    assert.ok(track?.includes(`src="assets/${id}.vtt"`), id)
    assert.match(track, /kind="captions"/)
    assert.match(track, /srclang="en"/)
    const [header, ...cues] = asset(id + ".vtt")
      .toString("utf8")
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
