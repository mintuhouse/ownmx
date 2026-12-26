import { btn, dialog, esc, icon, notify, modal, copyValue } from "./ui.js"
import { alignmentTotals } from "./flow.js"
const reportTime = (seconds) =>
  new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")

function reportDetails(report) {
  const { total, failed } = alignmentTotals(report.rows)
  return `<details class="report">
    <summary><strong><bdi>${esc(report.reporter)}</bdi></strong>
      · Received ${reportTime(report.received)} UTC · ${total.toLocaleString()} messages
      <span class="${failed ? "red" : "muted"}">· ${failed.toLocaleString()} failed</span></summary>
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

function reportSetup(data, state, byAddress) {
  const domain = data.domain
  const { address, enabled, mailto, policy } = data
  const collision = !enabled && byAddress(address)
  const managed = state.mailSetups?.some((item) => item.domain === domain)
  return `<div class="table steps">
    <section><b ${enabled ? 'class="done"' : ""}>${enabled ? icon("check") : "1"}</b>
      <div><h3>${enabled ? "Report processor enabled" : "Reserve the report address"}</h3>
      <p>OwnMX processes reports sent to <strong>${esc(address)}</strong>. Other mail to this address won’t be forwarded.</p>
      <p>Changing this setting leaves DNS and Cloudflare routes untouched.</p>
      ${collision ? '<p role="alert">An alias already uses this address. Keep the existing route in place.</p>' : ""}
      </div>${collision ? "" : btn("dmarc-toggle", enabled ? "Disable processor" : "Enable processor", enabled ? "link" : "primary")}</section>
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

export async function showDmarc(content, { api, domain, state, byAddress, load }) {
  content.innerHTML = '<p role="status">Loading DMARC reports…</p>'
  try {
    const data = await api("dmarc?" + new URLSearchParams({ domain }))
    if (!content.isConnected || data.domain !== domain) return
    const { reports, enabled, days } = data
    const { total, passed, failed } = alignmentTotals(reports.flatMap((report) => report.rows))
    content.innerHTML = `<div class="tools setup-head"><h2>Last ${esc(days)} days</h2>
      ${btn("refresh", "Refresh")}</div>
      ${
        reports.length
          ? `<dl class="table report-counts">
        <div><dt>Reports</dt><dd>${reports.length}</dd></div>
        <div><dt>Messages</dt><dd>${total.toLocaleString()}</dd></div>
        <div><dt>DMARC passed</dt><dd>${passed.toLocaleString()}</dd></div>
        <div><dt>DMARC failed</dt><dd class="${failed ? "red" : ""}">${failed.toLocaleString()}</dd></div>
      </dl>
      <p class="tip">DMARC passes when SPF or DKIM passes with alignment to the From domain. Reporters and counts are unverified. Confirm unfamiliar sources before changing policy.</p>
      <div class="table">${reports.map(reportDetails).join("")}</div>`
          : `<p>${enabled ? "No reports received yet. Check the route and rua entry below. Participating receivers usually report daily after seeing your mail." : "Enable the processor and complete the two provider steps to start collecting aggregate reports."}</p>`
      }
      <p class="tip">OwnMX keeps report summaries and source IPs for up to ${esc(days)} days. It discards raw messages.</p>
      <details class="migration" ${reports.length ? "" : "open"}><summary>Report collection · ${enabled ? "Enabled" : "Off"}</summary>
      ${reportSetup(data, state, byAddress)}</details>`
    content.querySelectorAll(".report").forEach((details, index) => {
      details.addEventListener("toggle", () => {
        const box = details.querySelector("div")
        if (details.open && !box.childElementCount) box.innerHTML = reportTable(reports[index].rows)
      })
    })
    content.querySelector('[data-do="dmarc-toggle"]')?.addEventListener("click", () => {
      const action = enabled ? "Disable processor" : "Enable processor"
      modal(
        action + " for " + esc(domain) + "?",
        enabled
          ? `<p>First remove only this report destination from rua and the dedicated route you added for <strong>${esc(data.address)}</strong>. OwnMX leaves both unchanged.</p>
          <p class="red">Disabling the processor immediately deletes all stored DMARC reports for this domain.</p>`
          : `<p>Confirm <strong>${esc(data.address)}</strong> is unused, including wildcard and catch-all routes. The processor takes precedence over these rules. DNS and routing still need separate setup.</p>`,
        async () => {
          const form = dialog.querySelector("form")
          await api("dmarc", "PUT", { domain: data.domain, enabled: !enabled })
          if (form.isConnected) dialog.close()
          if (content.isConnected)
            await load().catch(() => {
              if (content.isConnected)
                content.innerHTML = `<p role="alert">Settings saved. Refresh to see the change.</p>${btn("refresh", "Refresh")}`
            })
        },
        enabled ? "Delete and disable" : action,
      )
    })
    for (const [key, value] of [
      ["address", data.address],
      ["uri", data.mailto],
    ]) {
      content
        .querySelector(`[data-do="dmarc-${key}"]`)
        .addEventListener("click", (event) =>
          copyValue(event.currentTarget, value).catch((error) => notify(error.message)),
        )
    }
  } catch (error) {
    if (content.isConnected)
      content.innerHTML = `<p role="alert">${esc(error.message)}</p>${btn("refresh", "Retry")}`
  }
}
