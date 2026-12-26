import { $, btn, esc, modal } from "./ui.js"
import { describe, eventCounts } from "./flow.js"
import { metric } from "./metrics.js"

export function showActivity(content, { state, domain, byAddress, api }) {
  const setup = state.setup
  content.innerHTML = `<div class="tools activity-tools">
    <select aria-label="Event type" id="event-type">
      <option value="">All activity</option><option value="mail.failed">Failures</option>
      <option value="mail.forwarded">Forwards</option><option value="mail.submitted">Submissions</option>
      <option value="alias.changed">Alias changes</option></select>
      <span id="event-scope" role="status"></span>
      ${btn("refresh-events", "Refresh")}</div>
    <div id="event-counts"></div>
    <div class="table" id="history" aria-live="polite"></div>
    <div id="more-events"></div>
    <p class="tip">Up to 7 days and 1,000 events across all domains. Counts show Worker actions. Direct provider SMTP bypasses this history.</p>
    <div class="table line"><div><h3>Connect ChatGPT</h3><p>Read alias summaries and follow events without sharing message content.</p></div>${btn("connector", setup?.mcpUrl ? "Connection details" : "Set up MCP")}</div>`
  const select = $("#event-type")
  const history = $("#history")
  const more = $("#more-events")
  const scope = $("#event-scope")
  const summary = $("#event-counts")
  const loaded = []
  let generation = 0
  async function getEvents(cursor) {
    const sequence = ++generation
    more.replaceChildren()
    if (!cursor) {
      loaded.length = 0
      scope.textContent = ""
      summary.replaceChildren()
      history.innerHTML = '<p class="line">Checking activity…</p>'
    }
    const params = new URLSearchParams({ domain, limit: 15 })
    if (cursor) params.set("cursor", cursor)
    if (select.value) params.set("name", select.value)
    try {
      const result = await api("events?" + params)
      if (!content.isConnected || generation !== sequence) return
      if (!cursor) history.replaceChildren()
      for (const item of result.events) {
        const a = byAddress(item.data.alias)
        history.insertAdjacentHTML(
          "beforeend",
          `<div class="line" data-address="${esc(item.data.alias)}">
          <span class="event-action ${item.name === "mail.failed" ? "red" : ""}" data-event="${esc(item.name)}">${esc(describe(item))}</span>
          ${a ? btn("guide", esc(a.address), "link") : esc(item.data.alias)}
          <time>${esc(new Date(item.timestamp).toLocaleString())}</time></div>`,
        )
      }
      loaded.push(...result.events)
      scope.textContent = loaded.length + (loaded.length === 1 ? " event shown" : " events shown")
      if (loaded.length && !select.value) {
        const counts = eventCounts(loaded)
        summary.innerHTML = `<dl class="table metrics" aria-label="Events shown by type">${[
          ...select.options,
        ]
          .filter((option) => option.value)
          .map((option) => metric(option.text, counts.get(option.value) ?? 0, option.value))
          .join("")}</dl>`
      }
      if (!history.childElementCount)
        history.innerHTML = `<div class="empty">${select.value ? "No matching events for this domain." : "No activity recorded yet."} <a href="#setup">Check setup</a></div>`
      if (result.nextCursor) {
        more.innerHTML = btn("older", "Load older activity")
        more.firstElementChild.addEventListener("click", () => getEvents(result.nextCursor))
      }
    } catch {
      if (generation !== sequence) return
      if (!cursor) history.replaceChildren()
      more.innerHTML = `<p role="alert">Couldn’t load activity. Check your connection and D1 migrations.</p>${btn("retry-events", "Retry")}`
      more.querySelector("button").addEventListener("click", () => getEvents(cursor))
    }
  }
  select.addEventListener("change", () => getEvents())
  content.querySelector('[data-do="refresh-events"]').addEventListener("click", () => getEvents())
  void getEvents()
}

export function connector(state, domain) {
  const url = state.setup?.mcpUrl
  const current = state.setup?.webhooks
  modal(
    "Connect ChatGPT",
    `<p>Read access covers every managed domain and alias. ChatGPT can’t read messages or inbox addresses, send mail or change rules.</p>
    ${
      url
        ? `<label>MCP server<input readonly value="${esc(url)}"></label>${btn("copy-mcp", "Copy endpoint", "link")}
      <p>In <a href="https://chatgpt.com/plugins" target="_blank" rel="noreferrer">ChatGPT Plugins</a>, add a custom MCP server and select OAuth with a public client.</p>
      <dl><dt>Client ID</dt><dd>ownmx-chatgpt</dd><dt>Secret</dt><dd>Leave empty</dd><dt>Scope</dt><dd>ownmx:read</dd></dl>
      <p>Sign in with Cloudflare at <strong>${esc(new URL(url).origin)}</strong> and approve read access. Never paste credentials into chat. Try asking “Which alias would handle orders-42@${esc(domain)}?”</p>
      <h3>Event notifications</h3><p>${current === "restricted" ? "Only approved callback origins can subscribe. Ask ChatGPT to monitor forwarding failures in an eligible cloud chat." : current === "discover" ? "Discovery only. Confirm and allow the callback origin before subscribing." : "Webhooks are disabled. You can still list recent events."}</p>`
        : `<p>Set <code>MCP_ORIGIN</code> to your Worker’s HTTPS origin without a trailing slash. Set <code>MCP_WEBHOOK_ORIGINS</code> to <code>discover</code> for event discovery. Apply the D1 migrations and redeploy.</p>`
    }`,
  )
}
