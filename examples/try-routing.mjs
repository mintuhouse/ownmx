import { aliases, domain, rules, samples } from "../docs/assets/sample.js"
import { managed } from "../src/core.ts"
import worker from "../src/index.ts"
import { previewRecipient } from "../src/rules.ts"
import { database } from "../test/support/sqlite.mjs"

const usage = `node examples/try-routing.mjs [--no-catchall] [address ...]
Use names like shop-launch or full addresses on ${domain}.`
const address = (name) => name + "@" + domain

// Use the same migrations as the Worker. Every alias has a fictional inbox.
async function seed(db) {
  const alias = db.prepare(
    "INSERT INTO aliases(address,destinations,enabled) VALUES (?,json_array(?),?)",
  )
  await Promise.all(
    aliases.map(({ name, enabled }) =>
      alias.bind(address(name), name + "@inbox.example", Number(enabled)).run(),
    ),
  )
  const rule = db.prepare(
    "INSERT INTO inbound_rules(domain,kind,pattern,target,priority,enabled) VALUES (?,?,?,?,?,1)",
  )
  await Promise.all(
    rules.map(({ kind, pattern, target }, index) =>
      rule.bind(domain, kind, pattern, address(target), index + 1).run(),
    ),
  )
}

// The preview explains which rule won. The actual Worker decides what happens
// to the message. Only the mail transport is simulated.
async function trace(env, to) {
  const { match, pattern, target } = await previewRecipient(env, to)
  let result
  await worker.email(
    {
      to,
      forward(inbox) {
        const kind = match === "catchall" ? "catch-all" : match
        const via = pattern ? `${kind} ${pattern} → ${target}` : "exact alias"
        result = `${via} → ${inbox}`
      },
      setReject() {
        result = target
          ? "Rejected · exact alias paused, no fallback"
          : "Rejected · no matching rule"
      },
    },
    env,
  )
  return `${to}\n  ${result}`
}

async function run(args) {
  const disable = args.includes("--no-catchall")
  const names = args.filter((arg) => arg !== "--no-catchall")
  const recipients = (names.length ? names : samples).map((name) =>
    name.includes("@") ? name : address(name),
  )
  const env = { DOMAINS: domain, DB: database() }
  try {
    if (recipients.some((to) => to.startsWith("--") || !managed(env, to))) {
      console.error("Invalid recipient or option.\n" + usage)
      process.exitCode = 1
      return
    }
    await seed(env.DB)
    const disableCatchall = () =>
      env.DB.prepare("UPDATE inbound_rules SET enabled=0 WHERE kind='catchall'").run()
    if (disable) await disableCatchall()
    console.log(`OwnMX offline demo · Catch-all ${disable ? "off" : "on"} · No mail is sent\n`)
    const results = await Promise.all(recipients.map((to) => trace(env, to)))
    console.log(results.join("\n"))
    if (!args.length) {
      await disableCatchall()
      console.log("\nNow turn off the catch-all and try the same unknown address again.")
      console.log(await trace(env, address("mystery")))
      console.log(
        "\nTry your own names\n  node examples/try-routing.mjs --no-catchall shop-beta order-7 jobs",
      )
    }
  } finally {
    env.DB.close()
  }
}

const args = process.argv.slice(2)
if (args.includes("--help")) console.log(usage)
else await run(args)
