import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { checkFailures } from "../examples/check-failures.mjs"
import { record } from "../src/journal.ts"
import { localMcp } from "./support/mcp.mjs"

const origin = "https://route.example.org"

async function setup(t) {
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network request"))
  const local = await localMcp(origin)
  t.after(() => local.env.DB.close())
  return local
}

test("the MCP summary counts failed events across pages and excludes successful mail", async (t) => {
  const { env, grant, fetcher } = await setup(t)
  const add = (...args) => record(env, undefined, "hello@example.org", ...args)
  await add("blocked_loop", 0, 3, "wildcard")
  await add("submit", 0, 1)
  await add("submit", 2, 2)
  await add("forward", 3, 1, "regex")
  await add("forward", 2, 1, "catchall")
  await Promise.all(Array.from({ length: 50 }, () => add("forward", 0, 1)))
  await add("forward", 1, 0)
  await add("submit", 1, 0)

  const calls = []
  const summary = await checkFailures(origin, grant, async (url, init) => {
    const request = new Request(url, init)
    assert.equal(request.url, grant.resource)
    calls.push(await request.clone().json())
    assert.equal(init.redirect, "error")
    return fetcher(url, init)
  })
  assert.deepEqual(summary, {
    failures: 55,
    forwards: 52,
    submissions: 2,
    blockedLoops: 1,
    partial: 3,
  })
  assert.equal(calls[0].method, "initialize")
  assert.equal(calls[1].method, "notifications/initialized")
  assert.ok(calls.length >= 4)
  for (const { method, params } of calls.slice(2)) {
    assert.equal(method, "tools/call")
    assert.equal(params.name, "list_events")
    assert.equal(params.arguments.name, "mail.failed")
  }
})

test("a grant for a different origin is rejected before the first request", async (t) => {
  const { grant } = await setup(t)
  const fetcher = t.mock.fn()
  await assert.rejects(checkFailures("https://other.example.org", grant, fetcher))
  assert.equal(fetcher.mock.callCount(), 0)
})

test("only valid unexpired read grants are used, and broken pages never produce a summary", async (t) => {
  const { grant, fetcher, env } = await setup(t)
  const spy = t.mock.fn()
  const invalid = [{ expiresAt: 0 }, { scope: "write" }, { token: "ownmx_cli_" + "x".repeat(45) }]
  await Promise.all(
    invalid.map((patch) => assert.rejects(checkFailures(origin, { ...grant, ...patch }, spy))),
  )
  assert.equal(spy.mock.callCount(), 0)

  await record(env, undefined, "shop@example.org", "submit", 0, 1)
  await Promise.all(
    ["expired", "duplicate", "cursor", "missing"].map(async (broken) => {
      let pages = 0
      await assert.rejects(
        checkFailures(origin, grant, async (url, init) => {
          if (JSON.parse(init.body).method !== "tools/call") return fetcher(url, init)
          pages++
          if (broken === "expired") return new Response("private", { status: 401 })
          const body = await (await fetcher(url, init)).json()
          const page = body.result.structuredContent
          if (broken === "duplicate") page.events.push(page.events[0])
          if (broken === "cursor") page.nextCursor = "1"
          if (broken === "missing") delete page.nextCursor
          return Response.json(body)
        }),
      )
      assert.equal(pages, broken === "cursor" ? 2 : 1)
    }),
  )
})

test("the example reports counts only and uses a separate exit code for errors", () => {
  const guard = `globalThis.fetch=async()=>{throw new Error("sensitive-server-detail")}`
  function run(mode, input = "") {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(guard),
        "examples/check-failures.mjs",
        mode,
      ],
      {
        encoding: "utf8",
        input,
        env: { OWNMX_ORIGIN: origin },
      },
    )
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /sensitive|@example|private-token|route\.example/,
    )
    return result
  }
  const sample = run("--demo")
  assert.equal(sample.status, 0)
  assert.deepEqual(JSON.parse(sample.stdout), {
    demo: true,
    failures: 3,
    forwards: 1,
    blockedLoops: 1,
    submissions: 1,
    partial: 1,
  })
  assert.equal(run("--live", "private-token").status, 2)
  const grant = JSON.stringify({
    resource: origin + "/mcp",
    scope: "ownmx:read",
    token: "A".repeat(43),
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  })
  const offline = run("--live", grant)
  assert.equal(offline.status, 2)
  assert.equal(offline.stdout, "")
  assert.match(offline.stderr, /Could not read failures/)
})
