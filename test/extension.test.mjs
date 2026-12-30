import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { randomName, reviewUrl } from "../extension/draft.js"
import { aliasDraft } from "../public/flow.js"

const origin = "https://ownmx.example.com"
const domain = "mail.example.org"
test("shortcut needs no browser permissions and opens only a draft for a connected domain", () => {
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url)))
  assert.deepEqual(Object.keys(manifest).toSorted(), [
    "action",
    "description",
    "manifest_version",
    "name",
    "version",
  ])
  const name = randomName()
  assert.match(name, /^mx-[a-f0-9]{16}$/)
  const url = new URL(reviewUrl(origin + "/", domain, name))
  assert.equal(url.origin, origin)
  assert.equal(url.pathname, "/")
  assert.equal(url.search, "")
  assert.deepEqual(aliasDraft(url.hash, [domain]), { domain, name, address: name + "@" + domain })
  assert.equal(aliasDraft(url.hash, ["example.org"]), null)
  for (const suffix of ["&to=x@example.com", "?sendApi=true", "/", "%00", "#"])
    assert.equal(aliasDraft(url.hash + suffix, [domain]), null)
  assert.equal(aliasDraft("#new=admin@" + domain, [domain]), null)
})
test("shortcut refuses credentials, paths, malformed domains and unrelated URL schemes", () => {
  const name = randomName()
  for (const value of [
    "http://ownmx.example.com",
    "data:text/plain,example",
    origin + "@other.example",
    origin + "/home",
    origin + "?query",
    origin + "#hash",
    origin + "/../",
  ])
    assert.equal(reviewUrl(value, domain, name), null)
  for (const value of ["he@" + domain, "foo..example", "-x.example", "example.com/", "localhost"])
    assert.equal(reviewUrl(origin, value, name), null)
})
