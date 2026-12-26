import assert from "node:assert/strict"
import test from "node:test"
import { parseAggregate } from "../src/dmarc-xml.ts"

const row = `<record>
  <row><source_ip>192.0.2.44</source_ip><count>42</count>
    <policy_evaluated><disposition>reject</disposition><dkim>fail</dkim><spf>fail</spf>
      <reason><type>local_policy</type></reason>
    </policy_evaluated>
  </row>
  <identifiers><header_from>example.org</header_from></identifiers>
  <auth_results><dkim><domain>elsewhere.example</domain><result>pass</result></dkim></auth_results>
</record>`

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>Example &amp; &#x43;&#111;</org_name>
    <email>reports@example.net</email>
    <report_id><![CDATA[test-42]]></report_id>
    <date_range><begin>1704067200</begin><end>1704153600</end></date_range>
  </report_metadata>
  <!-- The published policy identifies the domain. -->
  <policy_published><domain>Example.ORG</domain><p>reject</p><sp>none</sp></policy_published>
  ${row}
</feedback>`

test("aggregate extracts only aligned results and report metadata", () => {
  const legacy = xml
    .replace("<feedback>", '<d:feedback xmlns:d="http://dmarc.org/dmarc-xml/0.1">')
    .replace("</feedback>", "</d:feedback>")
  assert.deepEqual(parseAggregate(legacy), parseAggregate(xml))
  assert.deepEqual(parseAggregate(xml), {
    domain: "example.org",
    reporter: "Example & Co",
    reportId: "test-42",
    begin: 1704067200,
    end: 1704153600,
    policy: "reject",
    rows: [{ ip: "192.0.2.44", count: 42, disposition: "reject", dkim: false, spf: false }],
  })
})

test("RFC 9990 namespace, pass disposition, multiple records and IPv6", () => {
  const second = row
    .replace("192.0.2.44", "2001:0db8::1")
    .replace("reject", "pass")
    .replace("<spf>fail", "<spf>pass")
  const report = xml
    .replace(
      "<feedback>",
      '<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0" xmlns:e="urn:example">',
    )
    .replace(row, "<e:record/>" + row + second)
  const { rows } = parseAggregate(report)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[1], {
    ip: "2001:db8::1",
    count: 42,
    disposition: "pass",
    dkim: false,
    spf: true,
  })
  const prefixed = xml
    .replace(/<(\/?)([a-z_]+)/g, "<$1d:$2")
    .replace("<d:feedback>", '<d:feedback xmlns:d="urn:ietf:params:xml:ns:dmarc-2.0">')
  assert.deepEqual(parseAggregate(prefixed), parseAggregate(xml))
})

test("reject malformed, ambiguous, excessive or externally resolved input", () => {
  for (const bad of [
    "<!DOCTYPE feedback>" + xml,
    xml.replace("<feedback>", '<!DOCTYPE feedback [<!ENTITY ex SYSTEM "file:///bad">]><feedback>'),
    xml.replace("&amp;", "&ex;"),
    xml.replace("&amp;", "&#0;"),
    xml.replace("&amp;", "&#x110000;"),
    xml.replace("<feedback>", "<feedback><!ELEMENT x ANY>"),
    xml.replace("<feedback>", "<feedback><tag>"),
    xml.replace("<count>", "<count>1</count><count>"),
    xml.replace("<domain>", "<domain><x/>"),
    xml.replace("Example.ORG", "example.org/path"),
    xml.replace("<row>", "<row xmlns='urn:example'>"),
    xml.replace("192.0.2.44", "999.0.0.1"),
    xml.replace("192.0.2.44", "2001:db8:::1"),
    xml.replace("192.0.2.44", "127.1"),
    xml.replace("1704153600", "1704067200"),
    xml.replace("<count>42", "<count>0"),
    xml.replace("<count>42", "<count>1e5"),
    xml.replace("<dkim>fail", "<dkim>error"),
    xml.replace("<p>reject", "<p>unknown"),
    xml.replace("<disposition>reject", "<disposition>error"),
    xml.replace(row, ""),
    xml + "<feedback/>",
    xml.replace(row, row.repeat(1001)),
    xml.replace(row, "<a>".repeat(21) + "</a>".repeat(21) + row),
    xml + " ".repeat(1024 * 1024),
  ])
    assert.throws(() => parseAggregate(bad), /Invalid DMARC aggregate report/)
})
