import { $, btn, esc, icon, modal, copyValue, notify, badge, dialog, names } from "./ui.js"
import { canTestSending } from "./flow.js"
import { migrationPlan, compareDns } from "./migration.js"
import {
  dnsHosts,
  sendServices,
  guide,
  dnsSummary,
  dnsBadges,
  dnsOverview,
  guideSelection,
  smtpSettings,
  validRegion,
} from "./setup.js"
const guideSteps = [
  ["dns", "DNS"],
  ["receive", "Receiving"],
  ["send", "Sending"],
  ["client", "Mail client"],
]

const guideOptions = (items) =>
  items.map(({ id, label }) => `<option value="${esc(id)}">${esc(label)}</option>`).join("")
const selections = new Map()
function preferences(domain, alias, state) {
  let saved = selections.get(domain)
  if (!saved) {
    try {
      saved = JSON.parse(localStorage.getItem("ownmx:guide:" + domain))
    } catch {
      // Ignore malformed data or blocked storage.
    }
  }
  return guideSelection(saved, alias?.provider, state.region)
}

function remember(domain, selection) {
  selections.set(domain, selection)
  try {
    localStorage.setItem("ownmx:guide:" + domain, JSON.stringify(selection))
  } catch {
    // Keep the selection for this tab even when storage is blocked.
  }
}

export function providerGuide(panel, alias, { domain, state, openSenderGuide }) {
  const saved = preferences(domain, alias, state)
  panel.innerHTML = `<summary>${icon("globe", 20)}Provider guide<span></span>${icon("down", 16)}</summary>
    <div class="guide-body">
      <p>Choose your providers for step-by-step instructions. Your choices stay on this device and don’t change DNS or alias settings.</p>
      <div class="guide-options">
        <label>DNS host<select id="guide-dns">${guideOptions(dnsHosts)}</select></label>
        <label>Sending service<select id="guide-send">${guideOptions(sendServices)}</select></label>
        <label hidden>SES region<input id="guide-region" maxlength="30" placeholder="e.g. us-east-1" spellcheck="false" autocomplete="off" aria-describedby="region-help">
        <small id="region-help" hidden>Use a region code such as us-east-1.</small></label>
      </div>
      <div class="guide-steps" role="group" aria-label="Setup steps">
        ${guideSteps.map(([, name], i) => `<button type="button" aria-controls="guide-text">${i + 1}. ${name}</button>`).join("")}
      </div>
      <div id="guide-text" aria-live="polite"></div>
      <div class="guide-footer"><div class="links" role="group" aria-label="Provider documentation"></div>
      <button type="button" class="guide-next"></button></div>
    </div>`
  const dns = $("#guide-dns")
  const sender = $("#guide-send")
  const region = $("#guide-region")
  const steps = [...panel.querySelectorAll(".guide-steps button")]
  const next = panel.querySelector(".guide-next")
  dns.value = saved.dns
  sender.value = saved.send
  region.value = saved.region
  let index = openSenderGuide ? 2 : 0
  function update() {
    const ses = sender.value === "ses"
    region.parentElement.hidden = !ses
    const code = region.value.trim().toLowerCase()
    const valid = validRegion(code)
    $("#region-help").hidden = !ses || !code || valid
    region.setAttribute("aria-invalid", String(!$("#region-help").hidden))
    const plan = guide(domain, dns.value, sender.value, ses && valid ? code : "")
    panel.querySelector("summary span").textContent =
      dns.selectedOptions[0].text + " · " + sender.selectedOptions[0].text
    steps.forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)))
    $("#guide-text").innerHTML =
      `<ol>${plan[guideSteps[index][0]].map((line) => `<li>${esc(line)}</li>`).join("")}</ol>`
    panel.querySelector(".links").innerHTML = plan.links
      .map(
        ({ url, label }) =>
          `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(label)} ↗</a>`,
      )
      .join("")
    const external = dns.value !== "cloudflare"
    const note = $("#external-dns")
    if (note) note.hidden = !external
    next.innerHTML =
      (guideSteps[index + 1]?.[1] ||
        (external ? "Review Cloudflare requirements" : "Review forwarding")) + icon("arrow", 16)
  }
  panel.addEventListener("change", (event) => {
    if (event.target === dns) index = 0
    if (event.target === sender) index = 2
    const code = region.value.trim().toLowerCase()
    remember(domain, { dns: dns.value, send: sender.value, region: validRegion(code) ? code : "" })
    update()
  })
  region.addEventListener("input", update)
  steps.forEach((button, i) =>
    button.addEventListener("click", () => {
      index = i
      update()
    }),
  )
  next.addEventListener("click", () => {
    if (index === steps.length - 1) {
      panel.open = false
      $(".setup-head h2").focus()
    } else {
      index++
      update()
      steps[index].focus()
    }
  })
  panel.open = openSenderGuide
  update()
  if (openSenderGuide) {
    sender.focus()
    panel.scrollIntoView({ block: "start" })
  }
}

export function dnsIntro(report) {
  const { label, detail } = dnsOverview(report)
  if (report.ownership && report.ownership !== "Managed by OwnMX")
    return `<p>${badge(report.ownership)} Couldn’t verify the saved DNS records. Review them in Cloudflare.</p>`
  if (report.ownership && label === "Existing")
    return `<p>${badge(report.ownership)} Routing and sending records match this installation.</p>`
  return `<p>${badge(label)} ${esc(detail)}</p>`
}

export function dnsResults(report, service) {
  const labels = dnsBadges(report, service).map((label) =>
    report.ownership === "Managed by OwnMX" && label === "Existing" ? report.ownership : label,
  )
  return `<dl class="dns-results">${dnsSummary(report, service)
    .map(
      ([name, result], i) =>
        `<div><dt>${esc(name)} ${badge(labels[i])}</dt><dd>${esc(result)}</dd></div>`,
    )
    .join("")}</dl>`
}

export function dnsPanel(panel, { domain, api, prefetchedDns }) {
  const zone = domain
  const sender = $("#guide-send")
  const host = $("#guide-dns")
  const button = panel.querySelector("button")
  const output = panel.querySelector('[role="status"]')
  const key = "ownmx:dns:" + zone
  let report = prefetchedDns?.domain === zone ? prefetchedDns : null
  let baseline
  try {
    const saved = JSON.parse(localStorage.getItem(key))
    if (saved?.domain === zone) baseline = saved
  } catch {
    // Comparisons also work in memory if storage is unavailable.
  }
  function display() {
    if (!report || !panel.isConnected) return
    button.textContent = "Recheck DNS"
    const plan = migrationPlan(report, host.value, sender.value)
    const changes = compareDns(baseline, report)
    const expand = output.querySelector("details")?.open ?? false
    output.innerHTML = `${dnsIntro(report)}
      <details class="migration" ${expand ? "open" : ""}><summary>View records and migration plan</summary>
      ${dnsResults(report, sender.value)}
      <strong>${esc(plan.title)}</strong><p>${esc(plan.summary)}</p>
      ${plan.warnings.map((text) => `<p class="dns-warning">${esc(text)}</p>`).join("")}
      <h3>Migration plan and rollback</h3>
        <ol>${plan.steps.map(({ title, detail }) => `<li><strong>${esc(title)}</strong><p>${esc(detail)}</p></li>`).join("")}</ol>
        <strong>Rollback</strong><p>${esc(plan.rollback)}</p>
      ${baseline ? `<strong>Since the saved check</strong><p>${changes.length ? changes.map(esc).join("<br>") : "No change in the checked categories."}</p>` : ""}
      <button type="button" class="link">${baseline ? "Clear saved check" : "Save for comparison"}</button>
      <small>Only these results are saved in this browser. Export the full zone at your DNS host before making changes.</small></details>`
    output.querySelector("button").addEventListener("click", () => {
      baseline = baseline ? null : report
      try {
        if (baseline) localStorage.setItem(key, JSON.stringify(baseline))
        else localStorage.removeItem(key)
      } catch {
        notify("Storage unavailable. Changes last until you leave this page.")
      }
      display()
      output.querySelector("button").focus()
    })
  }
  sender.addEventListener("change", display)
  host.addEventListener("change", display)
  button.addEventListener("click", async () => {
    report = null
    button.disabled = true
    output.textContent = "Reading public DNS…"
    try {
      report = await api("dns?" + new URLSearchParams({ domain: zone }))
      display()
    } catch (error) {
      output.textContent = error.message
    } finally {
      button.disabled = false
    }
  })
  if (report) display()
  else button.click()
}

function workerDetails(alias, state) {
  if (!alias.provider)
    return `<p>This alias only forwards mail. Choose a Worker provider to enable API or OwnMX SMTP sending.</p>${btn("edit", "Edit alias", "link")}`
  const configured = state.providers[alias.provider]
  const ready = configured && alias.enabled
  const issue = alias.hasPassword ? "Rotate app password" : "Create app password"
  return `<p>Worker provider · ${esc(names[alias.provider])}${alias.provider === "ses" && state.region ? " · " + esc(state.region) : ""}</p>
    ${btn("edit", "Edit permissions", "link")}
    ${!alias.enabled ? "<p>Activate the alias to send through the Worker.</p>" : !configured ? "<p>Configure the Worker provider before testing or creating a password.</p>" : ""}
    ${!alias.sendApi ? "<p>Worker API sending is off.</p>" : canTestSending(alias, state.providers) ? btn("test", "Send a test via Worker") : ""}
    ${
      !alias.sendSmtp
        ? "<p>OwnMX SMTP is off.</p>"
        : state.smtpHost
          ? `<p>OwnMX SMTP · ${esc(state.smtpHost)} · SSL/TLS on port 465<br>Username ${esc(alias.address)}</p>
      ${ready ? btn("issue", issue) : ""}`
          : "<p>No OwnMX SMTP listener configured.</p>"
    }
    ${alias.hasPassword ? btn("revoke", "Revoke password", "link") : ""}`
}

export function client({ domain, state }, alias, provider) {
  if (!alias) {
    const instructions =
      provider === "cloudflare"
        ? "Use the EMAIL binding or set CF_ACCOUNT_ID and the CF_EMAIL_TOKEN secret. Verify that your sender and recipients are allowed."
        : "Set AWS_REGION in Worker variables and AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in secrets. Restrict the sender with ses:FromAddress."
    modal(
      "Worker setup · " + esc(names[provider]),
      `<p>${esc(instructions)}</p>
      <p>Verify your sending domain and DKIM settings. Enable Worker permissions on each sending alias.</p>
      <p>For Gmail or another mail app, open Client settings beside the alias.</p>`,
    )
    return
  }
  const saved = preferences(domain, alias, state)
  const gmail = alias.enabled
    ? `<p>In Gmail, open Settings → Accounts and Import → Send mail as. Add this address and confirm the link in your forwarded mail.</p>${btn("guide", "Check forwarding", "link")}`
    : `<p class="red">This alias is paused. Activate forwarding to receive Gmail’s confirmation link.</p>${btn("toggle", "Activate alias")}`
  modal(
    "Connect a mail client",
    `<div data-address="${esc(alias.address)}">
    <strong>${esc(alias.address)}</strong>
    ${gmail}
    <label>Direct SMTP provider<select id="smtp-provider">${guideOptions(sendServices)}</select></label>
    <small>This choice updates the provider guide for ${esc(domain)} on this device. Worker permissions stay unchanged.</small>
    <div id="direct-settings" aria-live="polite"></div>
    ${btn("provider-guide", "Provider guide", "link")}
    <details class="worker-details"><summary>Worker settings and tests</summary>${workerDetails(alias, state)}</details></div>`,
  )
  const sender = $("#smtp-provider")
  const output = $("#direct-settings")
  sender.value = saved.send
  function display() {
    const { host, port, username, password, note } = smtpSettings(sender.value, saved.region)
    const server = host
      ? esc(host)
      : sender.value === "ses"
        ? '<a href="https://docs.aws.amazon.com/general/latest/gr/ses.html" target="_blank" rel="noreferrer">Find your regional SES endpoint</a>'
        : "Provider SMTP host"
    output.innerHTML = `<dl><dt>Server</dt><dd>${server}</dd>
      <dt>Port</dt><dd>${esc(port)}</dd>
      <dt>Username</dt><dd>${esc(username)}</dd>
      <dt>Password</dt><dd>${esc(password)}</dd></dl>
      ${host ? btn("copy-host", "Copy server", "link") : ""}
      <p>${esc(note)}</p>
      <p>Direct SMTP bypasses OwnMX rules. Revoke these credentials at the provider.</p>`
    output.querySelector('[data-do="copy-host"]')?.addEventListener("click", (event) =>
      copyValue(event.currentTarget, host).catch((error) => {
        dialog.querySelector("[role=alert]").textContent = error.message
      }),
    )
  }
  sender.addEventListener("change", () => {
    const guideSender = $("#guide-send")
    if (guideSender) {
      guideSender.value = sender.value
      guideSender.dispatchEvent(new Event("change", { bubbles: true }))
    } else remember(domain, { ...saved, send: sender.value })
    display()
  })
  display()
}

export function confirmSubmission(action, a, api) {
  switch (action) {
    case "issue":
      modal(
        "Create app password",
        "<p>This replaces any existing OwnMX password for this alias.</p>",
        async () => {
          const { password } = await api("password", "POST", { address: a.address })
          a.hasPassword = true
          modal(
            "App password",
            `<p>Save this password now. It won’t be shown again.</p><input aria-label="App password" readonly value="${esc(password)}">${btn("copy-password", "Copy password", "link")}`,
          )
        },
        "Generate",
      )
      break
    case "revoke":
      modal(
        "Revoke password",
        "<p>Clients using this password will stop sending.</p>",
        async () => {
          await api("password", "DELETE", { address: a.address })
          a.hasPassword = false
          dialog.close()
          notify("Password revoked")
        },
        "Revoke",
      )
      break
    case "test":
      modal(
        "Send a test email",
        `<p>From ${esc(a.address)} via ${names[a.provider]}</p>
        <label>Recipient<input type="email" name="to" required value="${esc(a.destinations[0])}"></label>
        <small>Use a recipient allowed by your provider and Worker settings. Confirm delivery in the receiving inbox.</small>`,
        async (form) => {
          await api("send", "POST", {
            address: a.address,
            to: form.get("to"),
            subject: "OwnMX delivery test",
            text: "Your outbound email configuration is working.",
          })
          dialog.close()
          notify("Test accepted by provider")
        },
        "Send test",
      )
      break
  }
}
