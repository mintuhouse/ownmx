import assert from "node:assert/strict"
import test from "node:test"
import { checkDns } from "../scripts/check-dns.mjs"

const names = ["mail.example.org", "example.org"]
const policy = ["v=spf1 include:_spf.mx.cloudflare.net ~all"]
const dkim = "cf-bounce._domainkey.mail.example.org"
const dmarc = "_dmarc.mail.example.org"

function resolver(overrides = {}) {
  const txt = {
    "mail.example.org": [policy, ["unrelated=record"]],
    "cf-bounce.mail.example.org": [policy],
    [dkim]: [["v=DKIM1; k=rsa; p=YWJj", "ZGVm"]],
    "_dmarc.example.org": [["v=DMARC1; p=reject; sp=quarantine;"]],
    ...overrides,
  }
  return {
    async resolveMx() {
      return [{ exchange: "route1.mx.cloudflare.net" }]
    },
    async resolveTxt(name) {
      if (!Object.hasOwn(txt, name))
        throw Object.assign(new Error("No records"), { code: "ENODATA" })
      return txt[name]
    },
  }
}

test("DNS probe joins TXT chunks and distinguishes inherited and exact DMARC policy", async () => {
  assert.deepEqual(await checkDns(names, resolver()), {
    domain: names[0],
    routingMx: true,
    routingSpf: true,
    bounceMx: true,
    bounceSpf: true,
    dkimKey: true,
    dmarc: { inherited: true, policy: "quarantine" },
  })
  const exact = await checkDns(names, resolver({ [dmarc]: [["v=DMARC1; p=reject;"]] }))
  assert.deepEqual(exact.dmarc, { inherited: false, policy: "reject" })
})

test("routing-only probes skip all sending lookups and still check an optional parent", async (t) => {
  async function probe(args, inherited) {
    const records = resolver()
    const mx = t.mock.method(records, "resolveMx")
    const txt = t.mock.method(records, "resolveTxt")
    assert.deepEqual(await checkDns(args, records), {
      domain: names[0],
      routingMx: true,
      routingSpf: true,
      dmarc: inherited ? { inherited: true, policy: "quarantine" } : null,
    })
    assert.deepEqual(
      mx.mock.calls.map((call) => call.arguments[0]),
      [names[0]],
    )
    const expected = [names[0], dmarc]
    if (inherited) expected.push("_dmarc.example.org")
    assert.deepEqual(
      txt.mock.calls.map((call) => String(call.arguments[0])).toSorted(),
      expected.toSorted(),
    )
  }
  await probe(["--routing-only", ...names], true)
  await probe([...names, "--routing-only"], true)
  await probe([names[0], "--routing-only"], false)
})

test("unknown or duplicate DNS flags fail before contacting the resolver", async (t) => {
  const records = resolver()
  const mx = t.mock.method(records, "resolveMx")
  const txt = t.mock.method(records, "resolveTxt")
  await assert.rejects(checkDns(["--unknown", names[0]], records), /Usage/)
  await assert.rejects(checkDns([names[0], "--routing-only", "--unknown"], records), /Usage/)
  await assert.rejects(checkDns(["--routing-only", ...names, "--routing-only"], records), /Usage/)
  assert.equal(mx.mock.callCount(), 0)
  assert.equal(txt.mock.callCount(), 0)
})

test("DNS probe flags duplicate SPF and DMARC, revoked keys, wrong MX and unreachable includes", async () => {
  const records = resolver({
    [names[0]]: [policy, policy],
    "cf-bounce.mail.example.org": [["v=spf1 -all include:_spf.mx.cloudflare.net"]],
    [dmarc]: [["v=DMARC1; p=none"], ["v=DMARC1; p=reject"]],
    [dkim]: [["v=DKIM1; p=;"]],
  })
  records.resolveMx = async () => [{ exchange: "route1.mx.cloudflare.net.example.org" }]
  const result = await checkDns(names, records)
  assert.equal(result.dmarc, null)
  assert.equal(result.dkimKey, false)
  assert.equal(result.routingMx, false)
  assert.equal(result.routingSpf, false)
  assert.equal(result.bounceSpf, false)
})

test("DNS probe distinguishes a resolver error from absent policy", async () => {
  const records = resolver()
  records.resolveTxt = async () => {
    throw Object.assign(new Error("DNS timeout"), { code: "ETIMEOUT" })
  }
  await assert.rejects(checkDns(names, records), /DNS timeout/)
  await assert.rejects(checkDns([names[0], "unrelated.example"], records), /Usage/)
})
