// Check the standard Cloudflare configuration. Never follow an arbitrary SPF include.
import dns from "node:dns/promises"
import { mxState, spfState, dmarcState, hasDkimKey } from "../src/dns.ts"
import { validDomain } from "../src/address.ts"

async function records(resolve, name) {
  try {
    return await resolve(name)
  } catch (error) {
    if (error.code === "ENOTFOUND" || error.code === "ENODATA") return []
    throw error
  }
}

async function txt(resolve, owner) {
  const answers = await records(resolve, owner)
  return answers.map((parts) => parts.join("").trim())
}

async function mx(resolve, owner) {
  const answers = await records(resolve, owner)
  return mxState(answers.map((row) => row.exchange)) === "cloudflare"
}

async function spf(resolve, owner) {
  return spfState(await txt(resolve, owner)) === "cloudflare"
}

async function dkim(resolve, domain) {
  return hasDkimKey(await txt(resolve, "cf-bounce._domainkey." + domain))
}

async function dmarc(resolve, domain, parent) {
  const direct = dmarcState(await txt(resolve, "_dmarc." + domain))
  const inherited = direct === "missing" && !!parent
  const policy = inherited ? dmarcState(await txt(resolve, "_dmarc." + parent), true) : direct
  return policy === "invalid" || policy === "missing" ? null : { inherited, policy }
}

export async function checkDns(args, { resolveMx, resolveTxt } = dns) {
  const routingOnly = args.includes("--routing-only")
  const names = args.filter((arg) => arg !== "--routing-only")
  const [domain, parent, ...extra] = names.map((value) => value.toLowerCase())
  if (
    args.length - names.length > 1 ||
    !domain ||
    !validDomain(domain) ||
    extra.length ||
    (parent !== undefined && (!validDomain(parent) || !domain.endsWith("." + parent)))
  )
    throw new Error(
      "Usage: node scripts/check-dns.mjs [--routing-only] <domain> [organizational-domain]",
    )
  const bounce = "cf-bounce." + domain
  const [routingMx, routingSpf, policy, bounceMx, bounceSpf, dkimKey] = await Promise.all([
    mx(resolveMx, domain),
    spf(resolveTxt, domain),
    dmarc(resolveTxt, domain, parent),
    ...(routingOnly
      ? []
      : [mx(resolveMx, bounce), spf(resolveTxt, bounce), dkim(resolveTxt, domain)]),
  ])
  if (routingOnly) return { domain, routingMx, routingSpf, dmarc: policy }
  return { domain, routingMx, routingSpf, bounceMx, bounceSpf, dkimKey, dmarc: policy }
}
if (import.meta.main) {
  try {
    const result = await checkDns(process.argv.slice(2))
    console.log(JSON.stringify(result))
    if (!Object.values(result).every(Boolean)) process.exitCode = 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
