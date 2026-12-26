import assert from "node:assert/strict"
import test from "node:test"
import { crc32, deflateRawSync, gzipSync } from "node:zlib"
import { reportXml } from "../src/dmarc-mime.ts"

const xml = "<feedback>Report π</feedback>"
const auth =
  "Authentication-Results: mx.cloudflare.net; spf=pass;\r\n dmarc=pass (p=reject) header.from=example.org\r\n"
const read = (message) => reportXml(new Response(auth + message).body)
test("accept only Cloudflare's first raw DMARC result, never later fields or quoted results", async () => {
  const part = "Content-Type: text/xml\r\n\r\n" + xml
  for (const first of [
    "",
    "untrusted.example; dmarc=pass",
    "mx.cloudflare.net; dmarc=fail",
    "mx.cloudflare.net; spf=pass (nested (reason); dmarc=pass )",
    'mx.cloudflare.net; spf=pass reason="test; dmarc=pass "',
    "mx.cloudflare.net; dmarc=pass; dmarc=fail",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Check each malformed header independently.
    await assert.rejects(
      reportXml(new Response("Authentication-Results: " + first + "\r\n" + auth + part).body),
    )
  }
  await assert.rejects(reportXml(new Response(part).body))
})
const base64 = (bytes, type = "application/octet-stream") =>
  "Content-Type: " +
  type +
  "\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
  bytes
    .toString("base64")
    .match(/.{1,76}/g)
    .join("\r\n")
const mixed = (...parts) => {
  const boundary = "abc+" + parts.join("").length
  return (
    `Content-Type: multipart/mixed;\r\n boundary="${boundary}"\r\n\r\nPreamble\r\n` +
    parts.map((part) => `--${boundary}\r\n${part}\r\n`).join("") +
    `--${boundary}--\r\n`
  )
}

function zip(method, descriptor = false) {
  const input = Buffer.from(xml)
  const data = method === 8 ? deflateRawSync(input) : input
  const filename = Buffer.from("report.xml")
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(descriptor ? 8 : 0, 6)
  header.writeUInt16LE(method, 8)
  header.writeUInt32LE(crc32(input), 14)
  header.writeUInt32LE(data.length, 18)
  header.writeUInt32LE(input.length, 22)
  header.writeUInt16LE(filename.length, 26)
  const dir = Buffer.alloc(46)
  dir.writeUInt32LE(0x02014b50)
  header.copy(dir, 6, 4)
  const extra = descriptor ? Buffer.from(header.subarray(14, 26)) : Buffer.alloc(0)
  if (descriptor) header.fill(0, 14, 26)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt32LE(0x00010001, 8)
  end.writeUInt32LE(dir.length + filename.length, 12)
  end.writeUInt32LE(header.length + filename.length + data.length + extra.length, 16)
  return Buffer.concat([header, filename, data, extra, dir, filename, end])
}

test("extract a single XML report from MIME with folded headers and text part", async () => {
  const plain = "Content-Type: text/xml\n\n" + xml
  assert.equal(await read(plain), xml)
  assert.equal(
    await read(mixed("Content-Type: text/plain\n\nIgnore", base64(Buffer.from(xml)))),
    xml,
  )
  const gzip = base64(gzipSync(xml), "application/gzip")
  assert.equal(await read(mixed(mixed(gzip))), xml)
  assert.equal(
    await read('Content-Disposition: attachment; filename="report.xml.gz"\r\n' + gzip),
    xml,
  )
  await assert.rejects(read(mixed(gzip, plain)))
  await assert.rejects(read(mixed(gzip).replace(/--abc\+\d+--/, "")))
})

test("read one deflated or stored ZIP member and check lengths and integrity", async () => {
  assert.equal(await read(base64(zip(0))), xml)
  assert.equal(await read(base64(zip(8))), xml)
  assert.equal(await read(base64(zip(8, true))), xml)
  await Promise.all(
    [0, 8].map(async (method) => {
      const broken = zip(method)
      broken[43] ^= 1
      await assert.rejects(read(base64(broken)))
    }),
  )
  const multi = zip(8)
  multi.writeUInt16LE(2, multi.length - 12)
  await assert.rejects(read(base64(multi)))
  await assert.rejects(read(base64(zip(99))))
})

test("refuse ambiguous, overly nested, invalid or oversized MIME and expansion", async () => {
  const plain = "Content-Type: application/xml\n\n" + xml
  await Promise.all(
    [
      "Content-Type: application/xml\n" + plain,
      "Content-Type: application/xml\nContent-Transfer-Encoding: base64\n\n!#",
      mixed(mixed(mixed(mixed(plain)))),
      mixed(...Array(16).fill("Content-Type: text/plain\n\nx"), plain),
      plain + "a".repeat(1024 * 1024),
      base64(Buffer.from([255])),
      base64(gzipSync(xml).subarray(0, 14)),
      base64(gzipSync("x".repeat(2 * 1024 * 1024))),
    ].map(async (m) => assert.rejects(read(m))),
  )
})
