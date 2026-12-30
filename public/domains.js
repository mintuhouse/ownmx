import { $, dialog, esc, btn, icon, modal, notify, badge, preview } from "./ui.js"
import { dnsIntro, dnsResults } from "./providers.js"
import { disconnectReview, dnsOverview, forwardingUse, scanDns, scanSelection } from "./setup.js"
import { aliasAddress, aliasName, domainCatalog } from "./flow.js"
export const mailAccess = (state) => preview || state.setup?.mailAccess
export const mailLabels = {
  pending: "Setup pending",
  active: "Email active",
  review: "Review required",
  disconnecting: "Disconnecting",
}
function mailGrant(name, primary = false) {
  return `<a class="${primary ? "primary" : ""}" data-do="mail-grant" data-mail="${esc(name)}" href="/api/cloudflare/login?setup=mail&amp;returnTo=%2F%23domains">Allow email setup in Cloudflare →</a>`
}

function mailControls(setup, state, running = false) {
  if (running && setup.status === "pending")
    return '<span role="status">Checking Cloudflare…</span>'
  const retry = setup.status === "pending" || setup.status === "review"
  const blocked = setup.disconnectBlockers?.length
  const access = mailAccess(state)
  const actions = []
  if (access && retry) actions.push(btn("mail-retry", "Retry setup"))
  if (!access && (retry || !blocked)) actions.push(mailGrant(setup.domain))
  if (blocked) actions.push(btn("mail-review", "Review disconnect", "link"))
  else if (access) actions.push(btn("mail-disconnect", "Disconnect email", "link"))
  return `<div class="mail-controls" data-mail="${esc(setup.domain)}">
    ${badge(mailLabels[setup.status] || "Unknown")}
    ${actions.join("")}
  </div>`
}

function reportLink(domain) {
  return `<button type="button" data-do="domain-dmarc" class="link" data-domain="${esc(domain)}">Review DMARC before disconnecting</button>`
}

export function mailPanel(setup, state, running) {
  const message = {
    pending: running
      ? "Keep this page open. OwnMX will check again automatically."
      : "Cloudflare is preparing mail. Retry setup to continue.",
    active: "OwnMX created the mail records, forwarding route and sending configuration.",
    review: "Check the records in Cloudflare before retrying. Leave unfamiliar records in place.",
    disconnecting: "Choose Disconnect email again to continue cleanup.",
  }[setup.status]
  return `<section id="mail-panel" class="table line">
    <div><h3>${setup.status === "active" ? "Managed by OwnMX" : esc(setup.address)}</h3>
    <p>${esc(message || "Check your Cloudflare settings.")}</p>
    ${setup.reports ? `<p>DMARC reports · dmarc-reports@${esc(setup.domain)}</p>` : ""}</div>
    ${mailControls(setup, state, running)}
  </section>`
}

export function reviewDisconnect(setup) {
  const review = disconnectReview(setup.disconnectBlockers)
  modal(
    "Before disconnecting " + esc(setup.domain),
    `<p>OwnMX found changes to the setup for <strong>${esc(setup.address)}</strong>. Nothing has been removed.</p>
    <ul>${review.notes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul>
    <div class="links">
      ${review.edit ? `<span data-address="${esc(setup.address)}">${btn("edit", "Edit original alias", "link")}</span>` : ""}
      ${review.aliases ? `<button type="button" class="link" data-do="domain-aliases" data-domain="${esc(setup.domain)}">Review aliases</button>` : ""}
      ${review.rules ? `<button type="button" class="link" data-do="domain-rules" data-domain="${esc(setup.domain)}">Review rules</button>` : ""}
      ${review.reports ? reportLink(setup.domain) : ""}
    </div>
    <p>Return to Domains after reviewing these settings. OwnMX checks Cloudflare ownership again before cleanup.</p>`,
  )
}

export function confirmMailDisconnect(setup, updateMail) {
  modal(
    "Disconnect email for " + esc(setup.domain) + "?",
    `<p>Forwarding for <strong>${esc(setup.address)}</strong> and Cloudflare sending on this domain will stop.</p>
     <p>OwnMX checks the alias, routes, sending setup and DNS records before removing what it created. Changed or unfamiliar records require review. Your inbox and Gmail settings stay intact.</p>
     ${setup.reports ? `<p class="red">This also removes the report route for dmarc-reports@${esc(setup.domain)} and permanently deletes all saved DMARC reports for this domain.</p>` : ""}`,
    () =>
      updateMail({ domain: setup.domain, ...(setup.reports ? { reports: true } : {}) }, "DELETE"),
    "Disconnect email",
  )
}

const scanLabels = {
  Empty: "No mail records found",
  Existing: "Mail records found",
  Conflict: "Conflict",
  Incomplete: "Incomplete",
  Unchecked: "Unchecked",
}

function scanLabel(result) {
  if (!result) return "DNS unchecked"
  if (!result.incomplete) return scanLabels[result.label]
  return result.label === "Conflict" ? "Conflict · Incomplete" : "Incomplete"
}

function forwardingWarning(addresses, setups) {
  if (!addresses) return ""
  const managed = setups?.some((setup) => addresses.has(setup.address))
  return `<p>${badge("Conflict")} This domain is a forwarding destination. To prevent loops, OwnMX can’t connect it yet.</p>
    <p>For each alias below, move forwarding to a verified inbox outside your managed domains. Pausing keeps the current destinations.</p>
    ${managed ? "<p>Keep a record of the original inbox for any alias created by automatic setup. To disconnect that setup later, you’ll need to restore its original settings.</p>" : ""}
    <div class="links">${[...addresses]
      .map(
        (address) =>
          `<button type="button" class="link" data-do="edit" data-address="${esc(address)}">Edit ${esc(address)}</button>`,
      )
      .join("")}</div>`
}

export function domainList(content, { state, api, load, mailSetup, openDomain, updateMail }) {
  content.innerHTML = `<div class="tools"><label class="search">${icon("search")}<input type="search" placeholder="Find a domain…" aria-label="Find a domain"></label>
    <select id="zone-status" aria-label="Filter by mail records" hidden>
      <option value="">All domains</option>${Object.entries(scanLabels)
        .map(([key, label]) => `<option value="${key}">${label}</option>`)
        .join("")}
    </select>
    <button type="button" id="scan-zones" hidden></button>
    <button type="button" id="refresh-zones">Refresh</button></div>
    <p role="status"></p><div class="table" id="zones"></div>
    <p class="tip">${state.importedDomains?.length ? "For manually connected domains, remove aliases and rules before disconnecting. " : ""}Missing a domain? Check Cloudflare account access. Set routing subdomains in the Worker’s DOMAINS setting.</p>`
  const search = content.querySelector("input")
  const filter = $("#zone-status")
  const scan = $("#scan-zones")
  const results = new Map()
  const refresh = $("#refresh-zones")
  const status = content.querySelector('[role="status"]')
  const list = $("#zones")
  const uses = forwardingUse(state.aliases)
  const counts = new Map()
  for (const alias of state.aliases) {
    const name = alias.address.split("@")[1]
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  let zones = domainCatalog(state.domains)
  let batch
  const selection = () => scanSelection(zones, results, search.value, filter.value, uses)
  function draw() {
    if (batch) status.textContent = "Scan stopped. Completed checks are still visible."
    batch = null
    const { visible, pending } = selection()
    filter.hidden =
      !results.size && !zones.some((z) => !z.managed && z.status === "active" && uses.has(z.domain))
    scan.hidden = !pending.length
    scan.textContent = "Scan DNS (" + pending.length + ")"
    scan.title = "Check public mail records for up to 10 unconnected domains in this list"
    list.innerHTML =
      visible
        .map((z) => {
          const ready = z.status === "active"
          const count = counts.get(z.domain) ?? 0
          const note = z.status && !ready ? " · " + z.status : ""
          const imported = state.importedDomains?.includes(z.domain)
          const setup = mailSetup(z.domain)
          const removable = state.disconnectableDomains?.includes(z.domain)
          const label = z.managed
            ? (imported ? "Connected" : "Configured in Worker") +
              " · " +
              count +
              (count === 1 ? " alias" : " aliases") +
              note
            : ready
              ? scanLabel(results.get(z.domain))
              : "Cloudflare" + note
          return `<div class="line zone">
        <div class="zone-name">${icon("globe", 20)}
          <div><strong>${esc(z.domain)}</strong><small>${esc(label)}</small>
            ${!z.managed && uses.has(z.domain) ? `<small>${badge("Conflict")} Forwarding destination</small>` : ""}</div>
        </div>
        ${setup ? mailControls(setup, state) : ""}
        ${!setup && imported && state.dmarcDomains?.includes(z.domain) ? reportLink(z.domain) : ""}
        ${removable && !setup ? `<button type="button" class="link" data-disconnect="${esc(z.domain)}">Disconnect</button>` : ""}
        <button type="button" data-zone="${esc(z.domain)}" ${z.managed || ready ? "" : "disabled"}>${z.managed ? (count || setup ? "Open setup" : "Create alias") : ready ? "Review DNS" : "Waiting for activation"}${icon("arrow", 16)}</button>
      </div>`
        })
        .join("") || (refresh.disabled ? "" : '<div class="empty">No matching domains.</div>')
  }
  const lookup = (domain) => api("cloudflare/domains?" + new URLSearchParams({ domain }))
  scan.addEventListener("click", async () => {
    if (batch) {
      draw()
      return
    }
    const { pending } = selection()
    batch = pending
    const active = () => content.isConnected && batch === pending
    scan.textContent = "Stop scan"
    scan.title = ""
    status.textContent = "Checking public mail records…"
    await scanDns(pending, lookup, active, (name, result, count) => {
      results.set(name, result)
      status.textContent = `Checked ${count} of ${pending.length} domains…`
    })
    if (!active()) return
    batch = null
    const checked = pending.map((name) => results.get(name))
    const empty = checked.filter((item) => item.label === "Empty").length
    const incomplete = checked.filter((item) => item.incomplete).length
    status.textContent = `${checked.length} checked · ${empty} with no mail records found · ${incomplete} incomplete. Confirm mail use before setup.`
    if (filter.value === "Unchecked") filter.value = ""
    const focused = document.activeElement === scan
    draw()
    if (focused && scan.hidden) filter.focus()
  })
  async function discover() {
    refresh.disabled = true
    status.textContent = "Finding domains in Cloudflare…"
    draw()
    try {
      const response = await api("cloudflare/domains")
      if (!content.isConnected) return
      zones = domainCatalog(state.domains, response.zones)
      try {
        const resume = sessionStorage.getItem("ownmx:mail")
        sessionStorage.removeItem("ownmx:mail")
        if (
          resume &&
          !dialog.open &&
          zones.some((z) => z.domain === resume && z.status === "active" && !z.managed)
        )
          void reviewDomain(resume)
      } catch {
        // The domain can be picked again if storage is unavailable.
      }
      status.textContent = zones.length
        ? ""
        : "No domains were found. Add a zone in Cloudflare, then refresh."
    } catch (error) {
      status.textContent = error.message
    } finally {
      refresh.disabled = false
      if (content.isConnected) draw()
    }
  }
  list.addEventListener("click", (event) => {
    const data = event.target.closest("button")?.dataset
    if (data && batch) draw()
    if (data?.disconnect) {
      const name = data.disconnect
      modal(
        "Disconnect " + esc(name) + "?",
        "<p>Remove this empty domain from OwnMX. DNS, Cloudflare rules and mail at other providers stay unchanged. You can reconnect it anytime.</p>",
        async () => {
          await api("cloudflare/domains", "DELETE", { domain: name })
          dialog.close()
          await load()
          notify("Domain disconnected")
        },
        "Disconnect domain",
      )
      return
    }
    const name = data?.zone
    const zone = zones.find((z) => z.domain === name)
    if (!zone) return
    if (zone.managed) {
      void openDomain(name)
    } else if (zone.status === "active") void reviewDomain(name)
  })
  search.addEventListener("input", draw)
  filter.addEventListener("change", draw)
  refresh.addEventListener("click", async () => {
    if (batch) draw()
    refresh.disabled = true
    try {
      await load()
    } catch (error) {
      status.textContent = error.message
      refresh.disabled = false
    }
  })
  void discover()

  async function reviewDomain(name, manual = false) {
    // Updating the DNS results replaces the button the browser would focus
    // on close. Register once across retries and the activation form.
    if (!dialog.open)
      dialog.addEventListener(
        "close",
        () => {
          if (dialog.open || !list.isConnected || document.activeElement !== document.body) return
          const target = list.querySelector('[data-zone="' + CSS.escape(name) + '"]') ?? search
          target.focus()
        },
        { once: true },
      )
    modal("Review " + esc(name), '<p role="status">Checking public mail records…</p>')
    const pending = dialog.querySelector('[role="status"]')
    const retry = '<button type="button" id="retry-dns" class="primary">Retry DNS</button>'
    const warning = forwardingWarning(uses.get(name), state.mailSetups)
    try {
      const report = await lookup(name)
      if (!pending.isConnected || !dialog.open) return
      if (report?.domain !== name) throw new Error("Couldn’t confirm this domain. Try again.")
      const overview = dnsOverview(report)
      results.set(name, overview)
      draw()
      const { label, incomplete } = overview
      const records = `${dnsIntro(report)}${incomplete ? retry : ""}
      <details class="migration"><summary>View DNS records · read-only</summary>${dnsResults(report, "cloudflare")}</details>`
      if (warning) {
        modal("Review " + esc(name), warning + records)
        dialog.querySelector("#retry-dns")?.addEventListener("click", () => reviewDomain(name))
        return
      }
      let help = ""
      let manualSecondary = incomplete
      if (!manual && label === "Empty") {
        pending.textContent = "Finding verified inboxes…"
        const { inboxes } = await api("cloudflare/inboxes").catch(() => ({ inboxes: null }))
        if (!pending.isConnected || !dialog.open) return
        const choices = inboxes?.filter((inbox) => !inbox.toLowerCase().endsWith("@" + name))
        if (!choices?.length) {
          manualSecondary = true
          help = `<div class="mail-offer"><h3>${choices ? "Verify an inbox first" : "Couldn’t check your inboxes"}</h3>
          <p>${choices ? "In Cloudflare Email Routing, add a destination outside your managed domains. Open the verification email in that inbox, then return here." : "Check Email Routing Addresses read access in Cloudflare, then try again."}</p>
          <div class="links"><button type="button" id="retry-inboxes" class="primary">Recheck inboxes</button>
          <a href="https://developers.cloudflare.com/email-service/get-started/route-emails/" target="_blank" rel="noreferrer">Email Routing guide ↗</a></div></div>`
        } else if (!mailAccess(state)) {
          manualSecondary = true
          help = `<div class="mail-offer"><h3>Activate email automatically</h3>
          <p>Allow DNS, routing and sending access. Limit access to this zone where offered. You’ll review the address before anything changes.</p>
          ${mailGrant(name, true)}</div>`
        } else {
          activateMail(name, records, choices)
          return
        }
      }
      modal(
        "Connect " + esc(name) + "?",
        `${records}${help}
        <p>Connect this domain to OwnMX and its authorized clients without changing DNS or mail routes.</p>`,
        async () => {
          await api("cloudflare/domains", "POST", { domain: name })
          dialog.close()
          await openDomain(name, report)
        },
        manualSecondary ? "Connect without DNS changes" : "Connect domain",
      )
      if (manualSecondary) dialog.querySelector(".actions button:last-child").className = ""
      dialog.querySelector("#retry-inboxes")?.addEventListener("click", () => reviewDomain(name))
    } catch (error) {
      if (!pending.isConnected || !dialog.open) return
      results.set(name, dnsOverview(null))
      draw()
      modal("Review " + esc(name), `${warning}<p role="status">${esc(error.message)}</p>${retry}`)
    }
    dialog.querySelector("#retry-dns")?.addEventListener("click", () => reviewDomain(name, manual))
  }

  function activateMail(name, records, choices) {
    modal(
      "Activate email on " + esc(name),
      `${records}
    <label>Alias<div class="field"><input aria-label="Alias name" name="local" value="hello" maxlength="254" required autocapitalize="none" spellcheck="false"><span>@${esc(name)}</span></div></label>
    <label>Forward to<select required name="destination">
      ${choices.length > 1 ? '<option value="">Choose a verified inbox…</option>' : ""}
      ${choices.map((inbox) => `<option>${esc(inbox)}</option>`).join("")}
    </select></label>
    <label class="check"><input name="reports" type="checkbox">Collect DMARC reports</label>
    <small>Reserve dmarc-reports@${esc(name)} and add it to the DMARC policy. OwnMX keeps summaries and source IPs for up to 30 days.</small>
    <div class="mail-offer">
      <p>Connect this domain to OwnMX and its authorized clients. Route this address through the Worker and enable Cloudflare transactional sending. Set up Gmail or another SMTP client separately.</p>
      <p>Setup adds MX, SPF, DKIM and <strong>DMARC p=reject</strong>. This can block unauthenticated mail from this domain and its subdomains. Cloudflare keeps sent message previews for about seven days by default.</p>
    </div>
    <button type="button" id="manual-connect" class="link">Connect domain without changing DNS</button>`,
      (form) => {
        const address = aliasAddress(form.get("local"), name)
        const reports = form.has("reports")
        if (reports && address.toLowerCase() === "dmarc-reports@" + name)
          throw new Error("Choose a different alias. This address is reserved for reports.")
        return updateMail({
          domain: name,
          address,
          destination: form.get("destination"),
          ...(reports ? { reports: true } : {}),
        })
      },
      "Activate email",
    )
    const field = dialog.querySelector('[name="local"]')
    field.addEventListener("change", () => {
      field.value = aliasName(field.value, name)
    })
    $("#manual-connect").addEventListener("click", () => reviewDomain(name, true))
  }
}
