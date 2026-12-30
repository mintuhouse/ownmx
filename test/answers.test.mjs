import assert from "node:assert/strict"
import test from "node:test"
import { answer, streamAnswer } from "../public/answers.js"

const domain = "mail.example"
const aliases = [
  { address: "news@mail.example", enabled: true, destinations: ["hidden@example.org"] },
  { address: "help@mail.example", enabled: false, password: "hidden" },
]
const state = { domain, aliases }

test("the assistant lists only paused addresses and caps the list", () => {
  const { text, page } = answer("Which aliases are paused?", state)
  assert.equal(page, "aliases")
  assert.match(text, /1 enabled and 1 paused/)
  assert.match(text, /help@mail.example/)
  assert.doesNotMatch(text, /hidden|news@/)
  const many = Array.from({ length: 8 }, (_, i) => ({
    address: i + "@mail.example",
    enabled: false,
  }))
  assert.match(answer("Aliases", { domain, aliases: many }).text, /and 5 more/)
})

test("failure counts refer to events and avoid raw provider details", () => {
  const events = [
    { name: "alias.changed" },
    {
      name: "mail.failed",
      data: { alias: aliases[0].address, action: "submit", error: "hidden", failed: 3 },
    },
    { name: "mail.failed", data: { alias: "hidden@example.org" } },
  ]
  const { page, text } = answer("What failed recently?", { ...state, events })
  assert.equal(page, "activity")
  assert.match(text, /3 Worker events/)
  assert.match(text, /2 mail failures/)
  assert.match(text, /news@mail.example.*sending/)
  assert.doesNotMatch(text, /hidden/)
})

test("DMARC counts aligned messages without disclosing source details", () => {
  const reports = [
    {
      reporter: "hidden",
      rows: [
        { count: 10, spf: true },
        { count: 2, ip: "192.0.2.1" },
      ],
    },
  ]
  const { page, text } = answer("How is DMARC doing?", { ...state, reports })
  assert.equal(page, "dmarc")
  assert.match(text, /10 of 12 reported messages passed DMARC and 2 failed/)
  assert.doesNotMatch(text, /hidden|192\.0/)
})

const activity = (events) => answer("What failed?", { ...state, events }).text

test("successful events and blocked loops are described without claiming inbox delivery", () => {
  assert.match(activity([{ name: "mail.forwarded" }]), /No mail failures/)
  assert.match(
    activity([{ name: "mail.failed", data: { action: "blocked_loop_regex" } }]),
    /blocked forwarding loop/,
  )
})

test("missing data is distinct from empty results", () => {
  for (const [question, key] of [
    ["DMARC failures", "reports"],
    ["recent activity", "events"],
  ]) {
    assert.match(answer(question, state).text, /Couldn’t load/)
    assert.match(answer(question, { ...state, [key]: [] }).text, /^No /)
  }
})

test("guidance stays read-only and never repeats a question", () => {
  assert.equal(answer("Help", {}).page, "domains")
  assert.equal(answer("How do I set up forwarding?", state).page, "setup")
  assert.equal(answer("How do wildcards work?", state).page, "rules")
  assert.equal(answer("Can I send from Gmail?", state).page, "sending")
  assert.match(answer("Delete my aliases", state).text, /can’t change/)
  assert.doesNotMatch(answer("hidden token", state).text, /hidden/)
})

test("expiry answers are scoped, ordered and warn about a catch-all outside the short list", async () => {
  const now = Math.floor(Date.now() / 1000)
  const due = [4, 3, 2, 1].map((day) => ({
    enabled: true,
    destinations: aliases[0].destinations,
    address: "box" + day + "@" + domain,
    expiresAt: now + day * 86400,
    ruleUsage: day === 4 ? { count: 1, catchAll: true } : undefined,
  }))
  const [part] = await Array.fromAsync(
    streamAnswer("Which aliases expire soon?", {
      domain,
      aliases: [
        ...due,
        { ...due[0], address: "outside@other.example" },
        { ...aliases[1], expiresAt: now + 60 },
      ],
      api: () => assert.fail("Expiry answers are local"),
    }),
  )
  assert.equal(part.data.page, "aliases")
  assert.match(part.data.text, /box1@.*box2@.*box3@.*1 more.*catch-all/)
  assert.doesNotMatch(part.data.text, /hidden|outside|help@|box4/)
  assert.match(answer("expiring soon", state).text, /No active aliases/)
})

test("the SDK streams only local answers and reads only the relevant domain endpoint", async () => {
  const reads = []
  async function api(...args) {
    reads.push(args)
    return { domain, reports: [], events: [] }
  }
  const run = (question) => Array.fromAsync(streamAnswer(question, { domain, aliases, api }))
  const local = await run("Which aliases are paused?")
  assert.equal(local[0].type, "data-answer")
  assert.equal(local[0].data.page, "aliases")
  assert.deepEqual(reads, [])
  const history = await run("What failed recently?")
  assert.deepEqual(
    history.map((part) => part.type),
    ["data-status", "data-answer"],
  )
  assert.match(history[1].data.text, /No recent/)
  const auth = await run("DMARC reports private@example.net")
  assert.match(auth.at(-1).data.text, /No DMARC/)
  assert.deepEqual(reads, [["events?domain=mail.example&limit=15"], ["dmarc?domain=mail.example"]])
  assert.doesNotMatch(JSON.stringify(auth), /private@/)
})

test("the SDK handles unavailable and wrong-domain reports without leaking data", async () => {
  const other = { domain: "other.example", reports: [{ rows: [{ count: 63 }] }] }
  const sources = [() => Promise.reject(new Error("private")), () => Promise.resolve(other)]
  const results = await Promise.all(
    sources.map((api) => Array.fromAsync(streamAnswer("DMARC", { domain, aliases, api }))),
  )
  for (const parts of results) {
    assert.match(parts.at(-1).data.text, /Couldn’t load/)
    assert.doesNotMatch(JSON.stringify(parts), /private|other\.example|63/)
  }
})

test("partial deliveries warn against duplicate sends without exposing destinations", () => {
  for (const action of ["submit", "forward_wildcard"]) {
    const text = activity([
      {
        name: "mail.failed",
        data: { action, alias: aliases[0].address, succeeded: 1, failed: 1, error: "hidden" },
      },
    ])
    assert.match(text, /duplicates/)
    assert.doesNotMatch(text, /hidden|private|delivered/)
  }
})
