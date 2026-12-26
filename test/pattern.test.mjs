import assert from "node:assert/strict"
import test from "node:test"
import { compilePattern } from "../src/pattern.ts"

function matches(kind, pattern, yes, no) {
  const match = compilePattern(kind, pattern)
  assert.equal(typeof match, "function", pattern)
  for (const local of yes) assert.equal(match(local), true, pattern + " should match " + local)
  for (const local of no) assert.equal(match(local), false, pattern + " should skip " + local)
}

test("wildcards quote punctuation and match the whole local part", () => {
  matches(
    "wildcard",
    "Orders+*",
    ["orders+", "ORDERS+412", "orders+foo.bar"],
    ["orders", "myorders+20", "ordersa"],
  )
  matches(
    "wildcard",
    "*.eu-?",
    ["sales.eu-1", "sales.ops.EU-z"],
    ["eu-a", "salesxeu-a", "sales.eu-a2"],
  )
  matches("wildcard", "?-*-?", ["a--b", "A-mid-B"], ["aa--b", "a-b"])
})

test("catch-all and patterns enforce the same local part syntax as aliases", () => {
  const yes = ["a".repeat(64), "A+b-_%.T"]
  const no = [
    "",
    null,
    "a".repeat(65),
    "hello@other.example",
    "bad..part",
    "name.",
    ".name",
    "foo/bar",
    "♥",
    "a\nb",
    "test ",
  ]
  matches("catchall", "*", yes, no)
  matches("regex", ".*", yes, no)
  matches("wildcard", "?*", yes, no)
})

test("the regular language includes common alias, tag, group, range and repetition patterns", () => {
  matches(
    "regex",
    String.raw`^(?:sales|HELP)(\.us)?\+[a-z0-9_-]{1,4}$`,
    ["Sales+1", "hElP.us+_3-q"],
    ["sales", "salesXus+a", "sales+", "sales.uk+1", "help+abcde", "help+%", "other+1"],
  )
  matches(
    "regex",
    String.raw`(pay|bill)-\d{3}-\w{2,}`,
    ["pay-789-AB", "bill-123-12_"],
    ["bill-123-b", "pay-1a3-AM", "bill-123-a-", "prepay-789-AB", "pay-789-AB%"],
  )
  matches("regex", "[^A-Z3-6]+", ["12-+_", "8%"], ["q", "4", "aa", "7Y"])
  matches("regex", "[A-Za-z0-9]+(x|y)*[.-]z", ["hello.z", "40xyz-z"], ["abcz", "abc/z"])
  matches("regex", "a{0}b{0,2}c{1,}", ["c", "bc", "bbcc"], ["abc", "bbbc", "b"])
  matches("regex", "^ops|admin$", ["ops", "admin"], ["ops-sales", "dev-admin"])
})

test("unsupported, ambiguous and malformed expressions are rejected", () => {
  for (const pattern of ["*", "**", "name", "a@*", "[a-z]?", "a* ", "*".repeat(128) + "b"])
    assert.equal(compilePattern("wildcard", pattern), null, pattern)
  for (const pattern of ["", null, "other", "*.org", "*@host"])
    assert.equal(compilePattern("catchall", pattern), null)
  assert.equal(compilePattern("unknown", "foo"), null)
  for (const pattern of [
    null,
    "",
    "@",
    "a".repeat(129),
    "(?",
    "a(",
    "x)",
    "()",
    "a|",
    "|b",
    "a||b",
    "^$",
    "a^b",
    "a$b",
    "?",
    "a++",
    "a*?",
    "a{1}*",
    "a{1,0}",
    "a{65}",
    "a{,2}",
    "a{}",
    "a{2",
    "a{4,3}",
    "a{0,65}",
    "[",
    "[]",
    "[^]",
    "[z-a]",
    "[a-\\d]",
    "[\\d-z]",
    "[[x]]",
    "(?=a)",
    "(?<!b)",
    "(a)\\1",
    "\\s",
    "\\",
    "/a/i",
  ])
    assert.equal(compilePattern("regex", pattern), null, pattern)
})

test("bounded compilation and finite matching handle nested and overlapping repetitions", () => {
  assert.equal(compilePattern("regex", "(a{64}){64}"), null)
  assert.equal(compilePattern("regex", "(((a{0}){64}){64}){64}"), null)
  const long = "a".repeat(64)
  for (const pattern of ["(a+)+b", "(a|aa|aaa)*b", "(a?)*b", "(a*)*b", "a{0,64}a{0,64}b"]) {
    matches("regex", pattern, [long.slice(1) + "b"], [long])
  }
  matches("regex", "a{64}", [long], [long.slice(1)])
})
