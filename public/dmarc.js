import { btn, dialog, esc, icon, notify, modal, copyValue } from "./ui.js"
import { alignmentTotals, dailyAlignment, failedSources, processorReview } from "./flow.js"
import { alignmentOverview, drawChart } from "./metrics.js"

const reportTime = (seconds) =>
  new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")

function reportDetails(report, index) {
  const { total, failed } = alignmentTotals(report.rows)
  return `<details class="report" data-index="${index}" ${failed ? "data-failed" : ""}>
    <summary><strong><bdi>${esc(report.reporter)}</bdi></strong>
      <span class="muted">Received ${reportTime(report.received)} UTC</span>
      <span>${total.toLocaleString()} ${total === 1 ? "message" : "messages"}</span>
      <span class="${failed ? "red" : "muted"}">${failed.toLocaleString()} failed</span>
      ${icon("down", 16)}</summary>
    <p>${reportTime(report.begin)} – ${reportTime(report.end)} UTC · Reported policy <code>p=${esc(report.policy)}</code></p>
    <div tabindex="0" role="region" aria-label="Authentication by source IP"></div>
  </details>`
}

const alignment = (passed) => (passed ? "Pass" : '<span class="red">Fail</span>')

function reportTable(sources) {
  return `<table><thead><tr><th>Source IP</th><th>Messages</th><th>SPF alignment</th>
    <th>DKIM alignment</th><th>DMARC</th><th>Disposition</th></tr></thead>
    <tbody>${sources
      .map(
        (
          row,
        ) => `<tr><td><code>${esc(row.ip)}</code></td><td>${esc(row.count.toLocaleString())}</td>
      <td>${alignment(row.spf)}</td><td>${alignment(row.dkim)}</td><td>${alignment(row.spf || row.dkim)}</td>
      <td>${esc(row.disposition)}</td></tr>`,
      )
      .join("")}</tbody></table>`
}

function showReports(content, reports) {
  const list = content.querySelector("#reports")
  const filter = content.querySelector("#failures-only")
  list.innerHTML = reports.map(reportDetails).join("")
  list.addEventListener(
    "toggle",
    ({ target }) => {
      if (!target.open) return
      const box = target.querySelector("div")
      if (!box.childElementCount) box.innerHTML = reportTable(reports[target.dataset.index].rows)
    },
    true,
  )
  if (!filter) return
  const shown = content.querySelector("#report-count")
  const passing = list.querySelectorAll(".report:not([data-failed])")
  filter.addEventListener("change", () => {
    for (const item of passing) item.hidden = filter.checked
    shown.textContent = filter.checked
      ? `${reports.length - passing.length} of ${reports.length} reports`
      : ""
  })
}

function sourceSummary(reports) {
  const sources = failedSources(reports)
  if (!sources.length) return ""
  return `<details class="table migration sources"><summary>Failed sources · ${sources.length}</summary>
    <p>Up to five IPs with the most reported failures. Check these against your sending services.</p>
    <table><thead><tr><th>Source IP</th><th>Failed messages</th><th>Reports</th></tr></thead>
    <tbody>${sources
      .slice(0, 5)
      .map(
        ({ ip, failed, reports: count }) =>
          `<tr><th scope="row"><code>${esc(ip)}</code></th><td>${failed.toLocaleString()}</td><td>${count}</td></tr>`,
      )
      .join("")}</tbody></table></details>`
}

function reportSetup(data, state, byAddress) {
  const domain = data.domain
  const { address, enabled, mailto, policy } = data
  const collision = !enabled && byAddress(address)
  const managed = state.mailSetups?.find((item) => item.domain === domain)
  if (managed?.reports)
    return `<p>Automatic email setup manages the route and DMARC policy for <strong>${esc(address)}</strong>.</p>
      <p>${managed.status === "active" && enabled ? "Leave the route and policy unchanged to keep automatic cleanup available." : "Review the domain in Setup before continuing."} Disconnecting email also deletes saved reports.</p>`
  if (collision)
    return `<p role="alert">An alias already uses <strong>${esc(address)}</strong>. Keep its route and your DMARC policy unchanged.</p>`
  return `<div class="table steps">
    <section><b ${enabled ? 'class="done"' : ""}>${enabled ? icon("check") : "1"}</b>
      <div><h3>${enabled ? "Report processor enabled" : "Reserve the report address"}</h3>
      <p>When enabled, OwnMX processes reports sent to <strong>${esc(address)}</strong> and rejects other mail to this address.</p>
      <p>Changing this setting leaves DNS and Cloudflare routes untouched.</p>
      </div>${btn("dmarc-toggle", enabled ? "Disable processor" : "Enable processor", enabled ? "link" : "primary")}</section>
    <section><b>2</b><div><h3>Route the exact address</h3>
      <p>In Cloudflare Email Routing, send <strong>${esc(address)}</strong> to <strong>${esc(state.setup?.workerName || "this Worker")}</strong>. If another route already uses the address, stop and review it first.</p></div>
      ${btn("dmarc-address", "Copy address")}</section>
    <section><b>3</b><div><h3>Request aggregate reports</h3>
      ${managed ? '<p class="dns-warning">This domain uses automatic email setup. Editing the managed policy prevents automatic cleanup.</p>' : ""}
      <p>Keep a single TXT record at <code>_dmarc.${esc(domain)}</code>. Preserve all existing tags and recipients. Add <code>rua=${esc(mailto)}</code> or append <code>,${esc(mailto)}</code> to an existing rua list.</p>
      ${managed ? "" : `<p>Only if there’s no current or inherited policy, start with <code>${esc(policy)}</code>.</p>`}
    </div>${btn("dmarc-uri", "Copy mailto URI")}</section>
    </div>`
}

async function reviewProcessor(content, api, data, submit) {
  const { domain, address, enabled } = data
  const action = enabled ? "Disable processor" : "Enable processor"
  const title = action + " for " + esc(domain) + "?"
  modal(title, '<p role="status">Checking the report address…</p>')
  const form = dialog.querySelector("form")
  const status = form.querySelector("[role=status]")
  let preview, review
  try {
    preview = await api("dmarc/preview?" + new URLSearchParams({ domain }))
    review = processorReview(data, preview)
  } catch (error) {
    status.textContent = error.message
    return
  }
  if (!dialog.open || !form.isConnected || !content.isConnected) return
  if (review.stop) {
    status.textContent = review.stop
    return
  }
  const cleanup = `<p>First remove only the <code>rua</code> destination and dedicated route you added for this address. Check whether a Cloudflare catch-all still routes mail here.</p>
    <p class="red">This domain has ${esc(preview.reports)} saved ${preview.reports === 1 ? "report" : "reports"}. Disabling immediately deletes all reports on file.</p>`
  modal(
    title,
    `<p>Mail reaching OwnMX at <strong>${esc(address)}</strong></p>
    <dl><dt>${enabled ? "After disabling" : "Current routing"}</dt><dd>${esc(review.outcome)}</dd></dl>
    ${review.warning ? `<p class="red">${esc(review.warning)}</p>` : ""}
    ${enabled ? cleanup : "<p>Check that this address is unused. Once reserved, it accepts only aggregate reports.</p>"}
    <p>DNS and Cloudflare routes stay unchanged.</p>`,
    submit,
    enabled ? "Delete and disable" : action,
  )
}

export async function showDmarc(content, { api, domain, state, byAddress, load }) {
  content.innerHTML = '<p role="status">Loading DMARC reports…</p>'
  try {
    const data = await api("dmarc?" + new URLSearchParams({ domain }))
    if (!content.isConnected || data.domain !== domain) return
    const { reports, enabled, days } = data
    const daily = dailyAlignment(reports)
    content.innerHTML = `<div class="tools setup-head"><h2>Last ${esc(days)} days</h2>
      ${btn("refresh", "Refresh")}</div>
      ${
        reports.length
          ? `${alignmentOverview(daily, reports.length)}
      <p class="tip">DMARC passes when SPF or DKIM passes and aligns with the From domain. Reporters and counts are unverified. Check unfamiliar sources before changing policy.</p>
      ${sourceSummary(reports)}
      <div class="tools setup-head"><h2>Received reports</h2>
        ${daily.some((day) => day.failed) ? '<span role="status" id="report-count"></span><label class="report-filter"><input type="checkbox" id="failures-only"> With failures only</label>' : ""}
      </div>
      <div class="table" id="reports"></div>`
          : `<p>${enabled ? "No recent reports. Participating receivers usually report daily after seeing your mail." : "Collection is off. Review the report address below before changing DNS or routing."}</p>`
      }
      <p class="tip">OwnMX keeps report summaries and source IPs for up to ${esc(days)} days. It discards raw messages.</p>
      <details class="migration" ${reports.length ? "" : "open"}><summary>Report collection · ${enabled ? "Enabled" : "Off"}</summary>
      ${reportSetup(data, state, byAddress)}</details>`
    if (reports.length) {
      showReports(content, reports)
      void drawChart(content, daily)
    }
    content.querySelector('[data-do="dmarc-toggle"]')?.addEventListener("click", () => {
      void reviewProcessor(content, api, data, async () => {
        const form = dialog.querySelector("form")
        await api("dmarc", "PUT", { domain: data.domain, enabled: !enabled })
        if (form.isConnected) dialog.close()
        if (content.isConnected)
          await load().catch(() => {
            if (content.isConnected)
              content.innerHTML = `<p role="alert">Settings saved. Refresh to see the change.</p>${btn("refresh", "Refresh")}`
          })
      })
    })
    for (const [key, value] of [
      ["address", data.address],
      ["uri", data.mailto],
    ]) {
      content
        .querySelector(`[data-do="dmarc-${key}"]`)
        ?.addEventListener("click", (event) =>
          copyValue(event.currentTarget, value).catch((error) => notify(error.message)),
        )
    }
  } catch (error) {
    if (content.isConnected)
      content.innerHTML = `<p role="alert">${esc(error.message)}</p>${btn("refresh", "Retry")}`
  }
}
