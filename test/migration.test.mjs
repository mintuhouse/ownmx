import assert from "node:assert/strict"
import test from "node:test"
import { migrationPlan, compareDns } from "../public/migration.js"
import { dnsHosts, sendServices } from "../public/setup.js"

const ready = Object.freeze({
  domain: "mail.example.org",
  mx: "cloudflare",
  spf: "cloudflare",
  bounceMx: "cloudflare",
  bounceSpf: "cloudflare",
  dkim: "published",
  dmarc: "reject",
})
const text = (plan) => plan.steps.map((item) => item.detail).join(" ")

test("existing Cloudflare routes are preserved and delivery is tested separately", () => {
  const plan = migrationPlan(ready)
  assert.match(plan.summary, /MX points to Cloudflare/)
  assert.match(text(plan), /Keep the current MX.*Email Sending.*recipient’s original/)
  assert.doesNotMatch(text(plan), /Remove|nameservers/)
  assert.match(plan.warnings.join(" "), /p=reject/)
  assert.match(plan.rollback, /previous route/)
})

test("external MX migration separates the DNS move and protects existing service", () => {
  const report = { ...ready, mx: "other", spf: "other" }
  const plan = migrationPlan(report, "route53", "ses")
  assert.match(plan.summary, /sending-only.*separate subdomain/)
  assert.match(
    text(plan),
    /Export.*Route 53.*DNSSEC.*registrar.*MTA-STS.*MX TTL.*immediately enable.*SES region.*MAIL FROM/,
  )
  assert.match(plan.warnings.join(" "), /one policy/)
  assert.match(plan.rollback, /restore.*MX/)
  assert.doesNotMatch(text(migrationPlan(report, "cloudflare", "postmark")), /nameservers/)
})

test("fresh mail configuration handles distinct DNS hosts and sender combinations", () => {
  const empty = Object.fromEntries(Object.keys(ready).map((key) => [key, "missing"]))
  empty.domain = ready.domain
  for (const host of dnsHosts)
    for (const service of sendServices) {
      const plan = migrationPlan(empty, host.id, service.id)
      assert.match(plan.summary, /No MX/)
      assert.ok(plan.steps.every((step) => step.title && step.detail))
      assert.doesNotMatch(text(plan), /Remove the old MX/)
      assert.match(plan.warnings.join(" "), /inherited DMARC.*SPF/)
      if (service.id === "cloudflare") assert.match(plan.warnings.join(" "), /p=reject/)
      if (service.id === "postmark") assert.match(text(plan), /Postmark/)
      if (service.id === "smtp") assert.match(text(plan), /SMTP provider/)
    }
})

test("conflicts and unknown lookups prevent speculative MX removal", () => {
  for (const issue of [
    { mx: "mixed" },
    { mx: "unknown" },
    { mx: "unrecognized" },
    { spf: "duplicate" },
    { dmarc: "invalid" },
    { dkim: "invalid" },
    { bounceSpf: "duplicate" },
    { bounceMx: "other" },
    { bounceMx: undefined },
  ]) {
    const plan = migrationPlan({ ...ready, mx: "other", ...issue })
    assert.ok(plan.warnings.length)
    assert.match(plan.title, /Review/)
    assert.doesNotMatch(text(plan), /Remove the old MX/)
  }
  const ses = migrationPlan({ ...ready, dkim: "unknown", bounceMx: "other" }, "cloudflare", "ses")
  assert.match(text(ses), /Easy DKIM/)
  assert.doesNotMatch(text(ses), /cf-bounce/)
})

test("comparisons are domain-specific, stable and restricted to known classifications", () => {
  assert.deepEqual(compareDns(null, ready), [])
  assert.deepEqual(compareDns(ready, { ...ready, domain: "example.org", mx: "mixed" }), [])
  assert.deepEqual(compareDns(ready, { ...ready, extra: "value" }), [])
  assert.deepEqual(
    compareDns(ready, { ...ready, mx: "other", spf: "duplicate", dmarc: "<script>" }),
    [
      "Incoming MX · Cloudflare → external hosts",
      "Domain SPF · Cloudflare included → multiple policies",
      "DMARC · reject → unknown",
    ],
  )
})

test("an explicit null MX requires a policy review before changing routing", () => {
  const plan = migrationPlan({ ...ready, mx: "null_mx" })
  assert.match(plan.warnings.join(" "), /null MX/)
  assert.doesNotMatch(text(plan), /Enable Email Routing|Remove the old MX/)
})
