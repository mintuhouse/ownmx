import { $, btn, esc, icon, modal } from "./ui.js"
import { describe, eventAdvice, eventCounts } from "./flow.js"
import { metric } from "./metrics.js"

function eventRow(item, alias) {
  const address = item.data.alias
  const label = `<span class="event-action ${item.name === "mail.failed" ? "red" : ""}" data-event="${esc(item.name)}">${esc(describe(item))}</span>`
  const time = `<time datetime="${esc(item.timestamp)}">${esc(new Date(item.timestamp).toLocaleString())}</time>`
  const guide = alias ? btn("guide", "Check forwarding", "link") : ""
  if (item.name === "alias.changed")
    return `<div class="line" data-address="${esc(address)}">${label}
      ${alias ? btn("guide", esc(address), "link") : esc(address)}${time}</div>`
  const sending = item.data.action === "submit"
  return `<details data-address="${esc(address)}">
    <summary class="line">${label}<span>${esc(address)}</span>${time}${icon("down", 16)}</summary>
    <div class="event-help"><p>${esc(eventAdvice(item))}</p>
      ${sending ? '<a href="#sending">Review sending settings</a>' : guide}</div>
  </details>`
}

export function showActivity(content, { state, domain, aliases, activityAlias, byAddress, api }) {
  const setup = state.setup
  content.innerHTML = `<div class="tools activity-tools">
    <select aria-label="Event type" id="event-type">
      <option value="">All activity</option><option value="mail.failed">Failures</option>
      <option value="mail.forwarded">Forwards</option><option value="mail.submitted">Submissions</option>
      <option value="alias.changed">Alias changes</option></select>
      <select aria-label="Filter by alias" id="event-alias">
        <option value="">All aliases</option>${aliases.map(({ address }) => `<option ${address === activityAlias ? "selected" : ""}>${esc(address)}</option>`).join("")}</select>
      <span id="event-scope" role="status"></span>
      ${btn("refresh-events", "Refresh")}</div>
    ${setup?.callbacks ? `<p role="status" class="rule-note"><strong>Webhook delivery needs attention</strong> · ${esc(setup.callbacks.count)} failed notifications across active connections. Latest failure ${esc(new Date(setup.callbacks.latest * 1000).toLocaleString())}. Check your callback service and reconcile recent events. This alert covers all domains.</p>` : ""}
    <div id="event-counts"></div>
    <div class="table" id="history" aria-live="polite"></div>
    <div id="more-events"></div>
    <p class="tip">Up to 7 days and 1,000 events across all domains. Counts show Worker actions. Direct provider SMTP bypasses this history.</p>
    <div class="table line"><div><h3>Connect ChatGPT</h3><p>Read alias summaries and follow events without sharing message content.</p></div>${btn("connector", setup?.mcpUrl ? "Connection details" : "Set up MCP")}</div>`
  const select = $("#event-type")
  const alias = $("#event-alias")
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
    if (alias.value) params.set("alias", alias.value)
    if (select.value) params.set("name", select.value)
    try {
      const result = await api("events?" + params)
      if (!content.isConnected || generation !== sequence) return
      if (!cursor) history.replaceChildren()
      history.insertAdjacentHTML(
        "beforeend",
        result.events.map((item) => eventRow(item, byAddress(item.data.alias))).join(""),
      )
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
        history.innerHTML = `<div class="empty">${select.value || alias.value ? "No events match these filters." : "No activity recorded yet."} <a href="#setup">Check setup</a></div>`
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
  alias.addEventListener("change", () => getEvents())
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
