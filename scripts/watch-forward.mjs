import { setTimeout as delay } from "node:timers/promises"
import { forwardingTest } from "../public/flow.js"

// Follow only an exact alias. Pattern events identify the target alias,
// so they can't tell us which incoming address was used.
export async function watchForward(address, api, prompt, wait = () => delay(5000)) {
  const alias = { address, enabled: true }
  const route = await api("resolve?" + new URLSearchParams({ address }))
  if (route.match !== "exact" || route.target !== address)
    throw new Error("Choose an exact alias. Pattern matches cannot identify a test address.")
  if (route.enabled !== true) throw new Error("This alias is paused. Enable it before testing.")
  if (route.blocked) throw new Error("Fix the forwarding loop before testing.")
  const run = await forwardingTest(api, alias)
  prompt(run.subject)
  for (let poll = 0; poll < 24; poll++) {
    // oxlint-disable-next-line no-await-in-loop -- Poll sequentially and stop at the first outcome.
    await wait()
    // oxlint-disable-next-line no-await-in-loop -- Never start overlapping event reads.
    const { result } = await forwardingTest(api, alias, run)
    if (result.kind !== "waiting") return result
  }
  throw new Error(
    "The check timed out waiting for an exact forward. Check Activity and Cloudflare Email Routing.",
  )
}
