import assert from "node:assert/strict"
import test from "node:test"
import {
  disconnectReview,
  dnsBadges,
  dnsHosts,
  dnsOverview,
  dnsSummary,
  forwardingUse,
  guide,
  guideSelection,
  scanDns,
  scanSelection,
  sendServices,
  smtpSettings,
} from "../public/setup.js"

const domain = "mail.example.com"

test("disconnect review points owners to affected settings without offering a missing alias", () => {
  const review = disconnectReview([
    "provider",
    "paused",
    "extra_aliases",
    "rules",
    "manual_reports",
  ])
  assert.equal(review.notes.length, 5)
  assert.ok(review.edit && review.aliases && review.rules && review.reports)
  assert.match(review.notes.join(" "), /resume forwarding/)
  assert.match(review.notes.join(" "), /deletes saved reports/)
  const changed = disconnectReview([
    "missing_alias",
    "destination",
    "report_ownership",
    "private-unknown",
  ])
  assert.equal(changed.edit, false)
  assert.equal(changed.reports, false)
  assert.doesNotMatch(changed.notes.join(" "), /private-unknown/)
  assert.deepEqual(disconnectReview([]).notes, [])
})

const empty = Object.freeze({
  domain,
  mx: "missing",
  spf: "missing",
  dmarc: "missing",
  bounceMx: "missing",
  bounceSpf: "missing",
  dkim: "missing",
})

test("only six known absences show an empty DNS overview", () => {
  assert.equal(dnsOverview(empty).label, "Empty")
  assert.match(dnsOverview(empty).detail, /six checks.*Confirm/)
  for (const field of ["mx", "spf", "dmarc", "bounceMx", "bounceSpf", "dkim"]) {
    for (const value of [undefined, null, "unknown", "unexpected", "constructor", ["missing"]])
      assert.equal(dnsOverview({ ...empty, [field]: value }).label, "Unknown")
  }
  assert.equal(dnsOverview(null).label, "Unknown")
  assert.equal(dnsOverview({ mx: "missing" }).label, "Unknown")
  const sending = dnsOverview({ ...empty, dkim: "published" })
  assert.equal(sending.label, "Existing")
  assert.match(sending.detail, /other mail records exist/)
})

test("forwarding conflicts include paused aliases and stay separate from DNS results", () => {
  const active = "sales@example.org"
  const paused = "billing@example.org"
  const uses = forwardingUse([
    {
      address: active,
      enabled: true,
      destinations: ["A@EXAMPLE.net", "b@example.net", "c@mail.example.net"],
    },
    { address: paused, enabled: false, destinations: ["d@example.net"] },
  ])
  assert.deepEqual([...uses.get("example.net")], [active, paused])
  assert.deepEqual([...uses.get("mail.example.net")], [active])
  const zones = ["example.net", "sub.example.net", "other.example"].map((name) => ({
    domain: name,
    managed: false,
    status: "active",
  }))
  const results = new Map()
  const select = (filter) => scanSelection(zones, results, "", filter, uses)
  assert.deepEqual(select("Conflict"), { visible: [zones[0]], pending: ["example.net"] })
  results.set("example.net", dnsOverview(empty))
  results.set("other.example", dnsOverview({ ...empty, mx: "mixed" }))
  assert.deepEqual(select("Conflict"), { visible: [zones[0], zones[2]], pending: [] })
  assert.deepEqual(select("Empty").visible, [zones[0]])
  assert.deepEqual(select("Unchecked").visible, [zones[1]])
  assert.equal(forwardingUse([]).size, 0)
})

test("DNS scans use only the next ten visible, active, unconnected and unchecked domains", () => {
  const zones = Array.from({ length: 15 }, (_, i) => ({
    domain: `site${i}.example`,
    status: i === 0 ? "pending" : "active",
    managed: i === 1,
  }))
  const results = new Map([
    ["site2.example", dnsOverview(empty)],
    ["site3.example", dnsOverview({ ...empty, mx: "mixed", dkim: "unknown" })],
    ["site4.example", dnsOverview({ ...empty, mx: "other" })],
  ])
  const selection = (filter = "", query = "") => scanSelection(zones, results, query, filter)
  assert.deepEqual(selection().visible, zones)
  assert.equal(selection("Unchecked").visible.length, 10)
  assert.deepEqual(
    selection().pending,
    zones.slice(5).map((z) => z.domain),
  )
  assert.deepEqual(selection("", " SITE13 ").pending, ["site13.example"])
  for (const [filter, index] of [
    ["Empty", 2],
    ["Existing", 4],
    ["Conflict", 3],
    ["Incomplete", 3],
  ])
    assert.deepEqual(selection(filter), { visible: [zones[index]], pending: [] })
  results.clear()
  assert.equal(selection().pending.length, 10)
  assert.ok(!selection().pending.includes("site12.example"))
})

test("a DNS scan checks at most two domains at a time and treats failures as incomplete", async () => {
  const domains = ["a.example", "b.example", "c.example", "d.example"]
  const results = new Map()
  let running = 0
  let peak = 0
  const lookup = async (name) => {
    peak = Math.max(peak, ++running)
    await Promise.resolve()
    running--
    if (name === domains[0]) throw new Error("timeout")
    if (name === domains[1]) return empty
    return { ...empty, domain: name }
  }
  await scanDns(
    domains,
    lookup,
    () => true,
    (name, result, count) => {
      results.set(name, result.label)
      assert.equal(count, results.size)
    },
  )
  assert.equal(peak, 2)
  assert.deepEqual(
    domains.map((name) => results.get(name)),
    ["Unknown", "Unknown", "Empty", "Empty"],
  )
})

test("cancelling DNS discovery discards late answers and skips queued domains", async () => {
  let active = true
  const calls = []
  const scan = scanDns(
    ["a.example", "b.example", "c.example"],
    async (name) => {
      calls.push(name)
      return { ...empty, domain: name }
    },
    () => active,
    () => assert.fail("late answer"),
  )
  active = false
  await scan
  assert.deepEqual(calls, ["a.example", "b.example"])
})

test("DNS retry stays available for partial checks without hiding existing conflicts", () => {
  for (const field of ["mx", "spf", "dmarc", "bounceMx", "bounceSpf", "dkim"]) {
    const partial = { ...empty, [field]: "unknown" }
    assert.equal(dnsOverview(partial).incomplete, true)
    const conflict = field === "mx" ? { spf: "duplicate" } : { mx: "mixed" }
    const review = dnsOverview({ ...partial, ...conflict })
    assert.equal(review.label, "Conflict")
    assert.equal(review.incomplete, true)
    assert.equal(dnsOverview({ ...empty, ...conflict }).incomplete, false)
  }
  assert.equal(dnsOverview(empty).incomplete, false)
  assert.equal(dnsOverview({ ...empty, mx: "other" }).incomplete, false)
})

test("DNS badges line up with provider-specific summaries and never claim ownership", () => {
  const report = {
    ...empty,
    mx: "cloudflare",
    dmarc: "reject",
    bounceMx: "other",
    bounceSpf: "unknown",
    dkim: "published",
  }
  for (const { id } of sendServices) {
    const badges = dnsBadges(report, id)
    assert.equal(badges.length, dnsSummary(report, id).length)
    assert.deepEqual(badges.slice(0, 3), ["Existing", "Empty", "Existing"])
    assert.deepEqual(
      badges.slice(3),
      id === "cloudflare" ? ["Conflict", "Unknown", "Existing"] : [],
    )
  }
  for (const mx of ["cloudflare", "other"]) {
    const overview = dnsOverview({ ...empty, mx })
    assert.equal(overview.label, "Existing")
    assert.match(
      overview.detail,
      mx === "other" ? /another provider.*Keep/ : /Cloudflare.*existing routes/,
    )
  }
})

test("known mail conflicts remain visible even when another check fails", () => {
  for (const [field, value, expected] of [
    ["mx", "mixed", /Mixed mail hosts/],
    ["mx", "null_mx", /declines mail/],
    ["spf", "duplicate", /Domain SPF/],
    ["dmarc", "invalid", /DMARC/],
    ["bounceMx", "other", /Bounce MX/],
    ["bounceSpf", "other", /Bounce SPF/],
    ["dkim", "invalid", /Cloudflare DKIM/],
  ]) {
    const overview = dnsOverview({ [field]: value })
    assert.equal(overview.label, "Conflict")
    assert.match(overview.detail, expected)
  }
})

test("every provider pairing gives a complete guide with official HTTPS links", () => {
  const sources = new Set([
    "developers.cloudflare.com",
    "docs.aws.amazon.com",
    "www.godaddy.com",
    "www.namecheap.com",
    "postmarkapp.com",
    "support.google.com",
  ])
  for (const dns of dnsHosts) {
    for (const service of sendServices) {
      const steps = guide(domain, dns.id, service.id)
      assert.ok(steps.dns[0].includes(domain))
      assert.match(steps.dns.join(" "), /registrar.*one SPF.*one DMARC/)
      for (const group of [steps.dns, steps.receive, steps.send, steps.client])
        assert.ok(group.length && group.every((text) => typeof text === "string" && text.length))
      assert.ok(steps.links.length)
      for (const { label, url } of steps.links) {
        const parsed = new URL(url)
        assert.equal(parsed.protocol, "https:")
        assert.ok(label && sources.has(parsed.host))
        assert.ok(!url.includes(domain))
      }
      assert.match(steps.client.join(" "), /Gmail.*SPF, DKIM and DMARC/)
    }
  }
})

test("Cloudflare defaults cover MX conflicts and account-wide SMTP credentials", () => {
  const steps = guide(domain)
  assert.deepEqual(steps, guide(domain, "cloudflare", "cloudflare"))
  assert.match(steps.receive.join(" "), /existing MX.*verify each inbox.*exact alias/)
  assert.match(steps.send.join(" "), /transactional.*cf-bounce.*p=reject/)
  assert.match(steps.client[1], /smtp\.mx\.cloudflare\.net.*465.*api_token.*all enabled domains/)
})

test("external DNS guidance preserves existing mail and flags Cloudflare requirements", () => {
  for (const [dns, hint] of [
    ["route53", "public zone"],
    ["godaddy", "Domain Portfolio"],
    ["namecheap", "Advanced DNS"],
    ["other", "zone editor"],
  ]) {
    const steps = guide(domain, dns)
    assert.ok(steps.dns[1].includes(hint))
    assert.match(
      steps.receive.join(" "),
      /Keep your current MX.*cannot manage.*Cloudflare DNS.*DNSSEC/,
    )
    assert.match(steps.send[0], /requires Cloudflare DNS/)
  }
})

const ses = (region) => guide(domain, "route53", "ses", region)
test("SES uses the chosen region and keeps inbox MX separate from MAIL FROM", () => {
  assert.match(ses("eu-west-2").client[1], /email-smtp\.eu-west-2\.amazonaws\.com.*465/)
  assert.match(ses().send.join(" "), /Easy DKIM.*MAIL FROM.*Keep inbox MX.*sandbox/)
  for (const value of [undefined, "", "outside.example.org", "cn-north-1", "us-east-1/path"])
    assert.match(ses(value).client[1], /Copy the SMTP endpoint/)
})

test("Postmark and generic SMTP are client-only, without invented Worker integrations", () => {
  const postmark = guide(domain, "cloudflare", "postmark")
  assert.match(postmark.client[1], /smtp\.postmarkapp\.com.*587.*STARTTLS.*Access Key.*Secret Key/)
  assert.match(postmark.send.join(" "), /DKIM.*Return-Path.*Leave Worker sending unset/)
  const generic = guide(domain, "other", "smtp")
  assert.match(generic.send.join(" "), /direct SMTP.*Leave Worker sending unset/)
  assert.deepEqual(guide(domain, "x", "unknown"), generic)
})

test("direct SMTP follows the saved guide independently of the alias Worker provider", () => {
  for (const { id } of sendServices) {
    const saved = { dns: "route53", send: id, region: "eu-west-2" }
    const selected = guideSelection(saved, "cloudflare", "us-east-1")
    assert.deepEqual(selected, saved)
    const { host } = smtpSettings(selected.send, selected.region)
    if (host) assert.ok(guide(domain, saved.dns, saved.send, saved.region).client[1].includes(host))
    else assert.equal(id, "smtp")
  }
  assert.equal(smtpSettings("postmark").port, "587 · STARTTLS")
  assert.equal(smtpSettings("smtp").host, null)
  assert.equal(smtpSettings("ses", "eu-west-2").host, "email-smtp.eu-west-2.amazonaws.com")
  for (const region of [null, "", "us-east-1/path", "cn-north-1", "outside.example.org"])
    assert.equal(smtpSettings("ses", region).host, null)
})

test("guide and client use safe defaults for new domains or stale preferences", () => {
  assert.deepEqual(guideSelection(null, "ses", "eu-west-2"), {
    dns: "cloudflare",
    send: "ses",
    region: "eu-west-2",
  })
  assert.deepEqual(
    guideSelection({ send: "other", region: "host/path", dns: "invalid" }, null, null),
    { dns: "cloudflare", send: "cloudflare", region: "" },
  )
  assert.equal(guideSelection({ region: "" }, "ses", "us-east-1").region, "")
})
