import { dnsHosts, guide, sendServices, validRegion } from "../public/setup.js"
import { validDomain } from "../src/address.ts"

const ids = (choices) => choices.map(({ id }) => id).join(", ")
const usage = [
  "Usage: node scripts/guide.mjs DOMAIN [DNS_HOST] [SENDER] [SES_REGION] [--json]",
  "DNS hosts (default cloudflare): " + ids(dnsHosts),
  "Senders (default none): none, " + ids(sendServices),
  "Example: node scripts/guide.mjs example.org route53 ses ap-south-1",
  "Prints an offline checklist. No credentials, DNS lookups or changes.",
].join("\n")

function checklist(domain, host = "cloudflare", sender = "none", region, ...extra) {
  if (extra.length) throw new Error("Too many arguments.")
  if (!domain || !validDomain(domain) || !/\.[a-z][a-z0-9-]*$/i.test(domain))
    throw new Error("Enter a domain without an address, wildcard or scheme.")
  if (!dnsHosts.some(({ id }) => id === host)) throw new Error("Choose a listed DNS host.")
  if (sender !== "none" && !sendServices.some(({ id }) => id === sender))
    throw new Error("Choose a listed sender.")
  if (region !== undefined && (sender !== "ses" || !validRegion(region)))
    throw new Error("Only SES accepts a region. Use a code such as us-east-1.")

  const plan = guide(domain.toLowerCase(), host, sender, region)
  return sender === "none" ? { dns: plan.dns, receive: plan.receive } : plan
}

function format(plan) {
  const titles = { dns: "DNS", receive: "Receiving", send: "Sending", client: "Gmail and SMTP" }
  const sections = ["OwnMX · Offline checklist"]
  for (const [key, title] of Object.entries(titles)) {
    if (plan[key]) sections.push([title, ...plan[key].map((step) => "  - " + step)].join("\n"))
  }
  if (plan.links)
    sections.push(
      ["Provider guides", ...plan.links.map(({ label, url }) => "  " + label + " · " + url)].join(
        "\n",
      ),
    )
  return sections.join("\n\n")
}

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === "--help") console.log(usage)
else {
  try {
    const inputs = args.filter((arg) => arg !== "--json")
    if (args.length - inputs.length > 1) throw new Error("Use --json only once.")
    const plan = checklist(...inputs)
    console.log(args.includes("--json") ? JSON.stringify(plan) : format(plan))
  } catch (error) {
    console.error(error.message + "\n" + usage)
    process.exitCode = 1
  }
}
