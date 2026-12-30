import { $, dialog, esc, btn, icon, modal, names, providerName, preview } from "./ui.js"
import {
  routeSummary,
  canTestSending,
  aliasAddress,
  aliasName,
  parseTargets,
  randomAliasName,
  expiryChange,
  expiryLabel,
  expiresSoon,
  ruleUsageLabel,
} from "./flow.js"
function person(email) {
  const parts = email.split("@")[0].split(/[._-]/).filter(Boolean)
  if (!parts.length) parts.push(email)
  const initials = (parts[0][0] + (parts[1]?.[0] || "")).toUpperCase()
  return `<span class="person"><b class="color${email.charCodeAt(0) % 5}">${esc(initials)}</b><span>${esc(email)}</span></span>`
}
function empty() {
  return `<div class="empty">Create an alias to start forwarding mail. ${btn("create", "New alias", "link")}</div>`
}

function ruleNotice(alias, detail) {
  const label = ruleUsageLabel(alias)
  return label ? `<p class="rule-note"><strong>${esc(label)}.</strong> ${detail}</p>` : ""
}
export function showAliases(content, { aliases, api, state, domain, mailSetup }) {
  const canCheck = state.setup?.cloudflare || preview
  let results = new Map()
  content.innerHTML = `<div class="tools">
      <label class="search">${icon("search", 19)}<input id="search" type="search" placeholder="Search aliases…" aria-label="Search aliases and destinations"></label>
      <label class="select">${icon("filter")}<span id="filtertext">All statuses</span>${icon("down", 15)}
        <select id="filter" aria-label="Filter aliases"><option>All statuses</option><option>Enabled</option><option>Paused</option><option>Rule targets</option><option>Expires soon</option><option id="review-filter" hidden disabled>Needs review</option></select></label>
      ${canCheck ? '<button id="check-routes" type="button">Check routes</button>' : ""}
      ${btn("create", icon("add", 19) + "New alias", "primary")}</div>
      <p role="status" id="route-summary"></p><div class="table"><div class="row labels"><span>Alias</span><span>Forwards to</span><span>Mail client</span><span>Alias state</span></div><div id="rows"></div></div>
      <p id="count" role="status"></p>`
  $("#search").addEventListener("input", rows)
  $("#filter").addEventListener("change", rows)
  const check = $("#check-routes")
  const summary = $("#route-summary")
  const filterBox = $("#filter")
  const reviewFilter = $("#review-filter")
  check?.addEventListener("click", async () => {
    check.disabled = true
    summary.textContent = "Checking exact routes and inbox verification…"
    results.clear()
    rows()
    try {
      const data = await api("cloudflare/route?" + new URLSearchParams({ domain }))
      if (!check.isConnected) return
      if (data.domain !== domain) throw new Error("Domain changed. Refresh and try again.")
      const checks = new Map(data.checks.map((row) => [row.address, row]))
      const setup = mailSetup(domain)
      results = new Map(
        aliases.map((a) => [a.address, routeSummary(a, checks.get(a.address), data, setup)]),
      )
      const issues = [...results.values()].filter((item) => item.issue).length
      const time = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      summary.textContent =
        (preview ? "Sample routes" : "Exact routes") +
        " checked at " +
        time +
        " · " +
        issues +
        " to review. Open a result to test delivery."
      reviewFilter.hidden = false
      reviewFilter.disabled = false
    } catch (error) {
      if (!check.isConnected) return
      summary.textContent = "Routes unchecked. " + error.message
      if (filterBox.value === "Needs review") filterBox.selectedIndex = 0
      reviewFilter.hidden = true
      reviewFilter.disabled = true
    } finally {
      if (check.isConnected) {
        check.disabled = false
        rows()
      }
    }
  })
  rows()
  function routeResult(a) {
    const result = results.get(a.address)
    if (!result) return ""
    return `<button type="button" class="link route-result" data-do="guide" ${result.issue ? "data-issue" : ""} aria-label="${esc(a.address)} · ${esc(result.label)} · Open setup">${esc(result.label)} ${icon("arrow", 14)}</button>`
  }
  function rows() {
    const term = $("#search").value.trim().toLowerCase()
    const filter = $("#filter").value
    $("#filtertext").textContent = filter
    const now = Date.now()
    const list = aliases.filter((a) => {
      if (![a.address, ...a.destinations].some((d) => d.toLowerCase().includes(term))) return false
      if (filter === "Rule targets") return a.ruleUsage?.count > 0
      if (filter === "Expires soon") return expiresSoon(a, now)
      if (filter === "Needs review") return !results.size || results.get(a.address)?.issue
      return filter === "All statuses" || a.enabled === (filter === "Enabled")
    })
    if (filter === "Expires soon") list.sort((a, b) => a.expiresAt - b.expiresAt)
    $("#rows").innerHTML =
      list
        .map(
          (a) => `<div class="row route" data-address="${esc(a.address)}">
    <button class="plain address" data-do="edit"><span class="at">${icon("aliases")}</span><span>${esc(a.address)}</span></button>
    <button class="plain targets" data-do="edit" title="${esc(a.destinations.join(", "))}">${person(a.destinations[0])}
      ${a.destinations.length > 1 ? `<span class="extra">+${a.destinations.length - 1}</span>` : ""}</button>
    <button class="plain sending" data-do="client" aria-label="Client settings for ${esc(a.address)}">${icon("sending", 16)} Settings</button>
    <button class="status ${a.enabled ? "on" : ""}" data-do="toggle" aria-label="${a.enabled ? "Pause" : "Activate"} ${esc(a.address)}">${a.enabled ? "Enabled" : "Paused"}</button>
    <button class="plain more" data-do="more" aria-expanded="false" aria-label="Actions for ${esc(a.address)}">${icon("more", 19)}</button>
    ${a.expiresAt ? `<small class="route-result">${esc(expiryLabel(a, now))}</small>` : ""}
    ${a.ruleUsage ? `<button type="button" class="link route-result" data-do="domain-rules" data-domain="${esc(domain)}" aria-label="${esc(a.address)} · ${esc(ruleUsageLabel(a))} · Open rules" ${!a.enabled || expiresSoon(a, now) ? "data-issue" : ""}>${esc(ruleUsageLabel(a))} ${icon("arrow", 14)}</button>` : ""}
    ${routeResult(a)}
  </div>`,
        )
        .join("") ||
      (aliases.length
        ? '<div class="empty">No matching aliases. ' +
          btn("reset-filter", "Clear filters", "link") +
          "</div>"
        : empty())
    const total = aliases.length
    $("#count").textContent =
      (filter === "Expires soon" ? "Auto-pause in the next 7 days · " : "") +
      (list.length === total ? "" : list.length + " of ") +
      total +
      (total === 1 ? " alias" : " aliases")
  }
}
export function showDestinations(content, { aliases }) {
  const inboxes = new Map()
  for (const alias of aliases) {
    for (const address of alias.destinations) {
      if (!inboxes.has(address)) inboxes.set(address, [])
      inboxes.get(address).push(alias)
    }
  }
  const destinations = [...inboxes.keys()].toSorted((a, b) => a.localeCompare(b))
  content.innerHTML = `<p>Confirm each inbox in Cloudflare before forwarding. Select an alias to edit its destinations.</p>
      <div class="table">${
        destinations
          .map(
            (d) =>
              `<div class="line">${person(d)}<div class="links">${inboxes
                .get(d)
                .map(
                  (a) =>
                    `<span data-address="${esc(a.address)}">${btn("edit", esc(a.address) + (a.enabled ? "" : " · Paused"), "link")}</span>`,
                )
                .join("")}</div></div>`,
          )
          .join("") || empty()
      }</div>`
}
function sendingSummary(alias, providers) {
  if (!alias.enabled) return "Paused · Worker sending off"
  const channels = [alias.sendApi && "API", alias.sendSmtp && "SMTP"].filter(Boolean)
  if (!channels.length || !alias.provider) return "Worker sending · Off"
  const service = names[alias.provider]
  return (
    "Worker sending · " +
    service +
    " · " +
    (providers[alias.provider] ? channels.join(" + ") : "Setup required")
  )
}

export function showSending(content, { aliases, state }) {
  content.innerHTML = `<h2>Connect a mail client</h2>
      <p>Use provider SMTP in Gmail or another client. Your provider controls direct sending, even when forwarding is paused.
        ${btn("provider-guide", "Choose a sending service", "link")}</p>
      <div class="table">${
        aliases
          .map(
            (a) => `<div class="line" data-address="${esc(a.address)}">
        <div><strong>${esc(a.address)}</strong><p>${esc(sendingSummary(a, state.providers))}</p></div>
        <div class="links">${btn("edit", "Edit permissions", "link")}
          ${canTestSending(a, state.providers) ? btn("test", "Test sending") : ""}
          ${btn("client", "Client settings")}</div></div>`,
          )
          .join("") || empty()
      }</div>
      <details class="table migration"><summary>Worker sending · Optional</summary>
      <p>Optional for the send API and OwnMX SMTP. Set credentials with Worker secrets, then choose a provider on each alias.</p>
      <div class="table">${Object.keys(names)
        .map(
          (p) => `<div class="line" data-provider="${p}">${providerName(p)}
        <span>${state.providers[p] ? "Configured" : "Not configured"}</span>${btn("details", "Setup instructions")}</div>`,
        )
        .join("")}</div></details>`
}
async function inboxOptions(panel, targets, api) {
  try {
    panel.hidden = false
    panel.textContent = "Finding verified inboxes…"
    const { inboxes } = await api("cloudflare/inboxes")
    if (!panel.isConnected) return
    if (!inboxes.length) {
      panel.textContent =
        "No verified inboxes found. Enter a destination and verify it in Cloudflare."
      return
    }
    panel.innerHTML = `<label>Verified inboxes<select><option value="">Add a verified inbox…</option>${inboxes.map((inbox) => `<option>${esc(inbox)}</option>`).join("")}</select></label>`
    panel.querySelector("select").addEventListener("change", ({ target }) => {
      const current = targets.value.trim()
      if (
        target.value &&
        !current
          .toLowerCase()
          .split(/[,;\s]+/)
          .includes(target.value.toLowerCase())
      )
        targets.value = [current, target.value].filter(Boolean).join("\n")
      target.selectedIndex = 0
      targets.focus()
    })
  } catch {
    panel.textContent = "Couldn’t load verified inboxes. Enter a destination below."
  }
}

function expiryOptions(a, state) {
  if (a && state.mailSetups?.some((setup) => setup.address === a.address))
    return "<p>OwnMX created this alias during setup. Save the original inbox before editing. To disconnect email later, you’ll need to restore the original inbox and sending settings.</p>"
  return `<label>Auto-pause<select name="lifetime">
    ${a?.expiresAt ? `<option value="">Keep current date · ${esc(expiryLabel(a))}</option>` : ""}
    <option value="${a?.expiresAt ? "never" : ""}">Never</option>
    <option value="1">In 24 hours</option>
    <option value="7">In 7 days</option>
    <option value="30">In 30 days</option>
    </select></label>
    <small>At expiry, OwnMX pauses this alias and revokes its SMTP password. Direct provider credentials stay active.</small>`
}

export function editor(a, { api, domain, state, change, draftLocal = "" }) {
  modal(
    a ? "Edit alias" : "New alias",
    `
    <label>Alias<div class="field"><input aria-label="Alias name" name="local" maxlength="254" autocapitalize="none" spellcheck="false" placeholder="hello" required
      value="${esc(a ? a.address.split("@")[0] : draftLocal)}" ${a ? "readonly" : ""}><span>@${esc(domain)}</span></div></label>
    ${a ? "" : '<button type="button" class="link" id="random-alias">Generate random name</button>'}
    ${ruleNotice(a, "Changing inboxes reroutes matching mail. If this alias pauses or expires, OwnMX rejects that mail without trying another rule.")}
    <div id="inbox-options" role="status" hidden></div>
    <label>Forward to<textarea rows="2" required name="targets" placeholder="you@example.com">${esc(a?.destinations.join("\n") || "")}</textarea></label>
    <small>Paste up to 10 verified external inboxes, separated by commas or new lines.</small>
    ${expiryOptions(a, state)}
    ${a ? "" : '<details class="migration"><summary>Sending and forwarding options</summary>'}
    <label>Worker sending provider<select name="provider"><option value="">None · Forward only</option>
      ${Object.keys(names)
        .map(
          (p) => `<option value="${p}" ${a?.provider === p ? "selected" : ""}>${names[p]}</option>`,
        )
        .join("")}</select></label>
    <small id="hint"></small>
    <div id="channels">
      <label class="check"><input type="checkbox" name="sendApi" ${a?.sendApi ? "checked" : ""}>Allow sending through the Worker API</label>
      <label class="check"><input type="checkbox" name="sendSmtp" ${a?.sendSmtp ? "checked" : ""}>Allow OwnMX SMTP</label>
      <small>${state.smtpHost ? "" : "OwnMX SMTP requires a configured listener. "}Direct Gmail or provider SMTP credentials stay independent.</small>
    </div>
    <label class="check"><input type="checkbox" name="enabled" ${!a || a.enabled ? "checked" : ""}>Enable forwarding</label>
    <small>Paused aliases reject mail and block Worker submissions.</small>
    ${a?.hasPassword ? '<div id="confirm-revoke" hidden><label class="check red"><input type="checkbox" name="confirm">Revoke the existing SMTP password</label><small>Pausing, turning off SMTP or changing provider disconnects existing OwnMX SMTP clients.</small></div>' : ""}${a ? "" : "</details>"}`,
    (form) => {
      const { targets, error } = parseTargets(form.get("targets"), state.domains)
      if (error) throw new Error(error)
      return change(
        a ? "PUT" : "POST",
        {
          address: aliasAddress(form.get("local"), domain),
          enabled: form.has("enabled"),
          provider: form.get("provider") || null,
          sendApi: Boolean(form.get("provider")) && form.has("sendApi"),
          sendSmtp: Boolean(form.get("provider")) && form.has("sendSmtp"),
          destinations: targets,
          ...expiryChange(form.get("lifetime")),
        },
        a ? "Alias updated" : "Alias saved · Checking forwarding",
      )
    },
    a ? "Save changes" : "Create alias",
  )
  if (state.setup?.cloudflare || preview)
    void inboxOptions($("#inbox-options"), dialog.querySelector("textarea"), api)
  if (!a) {
    const field = dialog.querySelector('[name="local"]')
    $("#random-alias").addEventListener("click", () => {
      field.value = randomAliasName()
      field.select()
    })
    field.addEventListener("change", () => {
      field.value = aliasName(field.value, domain)
    })
    field.focus()
  }
  const provider = $('select[name="provider"]')
  const enabled = $('input[name="enabled"]')
  const sendSmtp = $('input[name="sendSmtp"]')
  const updateHint = () => {
    $("#channels").hidden = !provider.value
    if (a?.hasPassword) {
      const revoke = !enabled.checked || !sendSmtp.checked || provider.value !== a.provider
      $("#confirm-revoke").hidden = !revoke
      $('input[name="confirm"]').required = revoke
      $('input[name="confirm"]').checked = false
    }
    $("#hint").textContent =
      (provider.value === "cloudflare" ? "Cloudflare supports transactional email only. " : "") +
      (provider.value && !state.providers[provider.value]
        ? "Configure Worker credentials before using the send API."
        : "You can connect Gmail directly without a Worker provider.")
  }
  sendSmtp.addEventListener("change", updateHint)
  enabled.addEventListener("change", updateHint)
  provider.addEventListener("change", updateHint)
  updateHint()
}

export function menu(a, target) {
  if (target.parentElement.querySelector(".menu")) return
  const box = document.createElement("div")
  box.className = "menu"
  box.innerHTML =
    btn("edit", icon("edit") + "Edit alias") +
    btn("copy", icon("copy") + "Copy address") +
    btn("guide", icon("setup") + "Check forwarding") +
    btn("alias-activity", icon("activity") + "View activity") +
    btn("toggle", a.enabled ? icon("pause") + "Pause alias" : icon("play") + "Activate alias") +
    btn("client", icon("sending") + "Connect client") +
    btn("delete", icon("trash") + "Delete alias", "red")
  target.setAttribute("aria-expanded", "true")
  target.after(box)
  if (box.getBoundingClientRect().bottom > innerHeight) box.classList.add("up")
  box.firstElementChild.focus()
}
export function closeMenu() {
  const box = $(".menu")
  if (!box) return
  box.previousElementSibling.setAttribute("aria-expanded", "false")
  box.remove()
}

const revokeNotice =
  "<p>Any Worker password will be revoked. Direct provider credentials remain active.</p>"

function patternLabel(kind, pattern) {
  if (kind === "catchall") return "Catch-all"
  return `${kind === "regex" ? "Regex" : "Wildcard"} <code>${esc(pattern)}</code>`
}

function outcome({ match, pattern, target, enabled, blocked }) {
  if (match === "none") return "Reject · No matching rule"
  const rule = match === "exact" ? "Exact alias" : patternLabel(match, pattern)
  if (blocked === "loop") return `${rule} · Reject to prevent a forwarding loop`
  if (!enabled)
    return match === "exact"
      ? "Reject · Alias paused"
      : `${rule} · Reject while <code>${esc(target)}</code> is paused`
  return match === "exact"
    ? "Forward to the current inboxes"
    : `${rule} · Forward via <code>${esc(target)}</code>`
}

async function reviewDeletion(a, api, change) {
  const address = esc(a.address)
  modal("Delete alias", `<p role="status">Checking rules for ${address}…</p>`)
  const form = dialog.querySelector("form")
  let review
  try {
    review = await api("resolve?" + new URLSearchParams({ address: a.address, preview: "delete" }))
  } catch (error) {
    if (dialog.open && form.isConnected)
      form.querySelector("[role=status]").textContent = error.message
    return
  }
  if (!dialog.open || !form.isConnected) return
  const { before, after, removedRules, requiresDisconnect } = review
  if (before.enabled !== a.enabled) {
    form.querySelector("[role=status]").textContent = "Alias changed. Refresh before deleting."
    return
  }
  const rules = removedRules.length
    ? `<details><summary>Rules also deleted (${removedRules.length})</summary>
    <p>Other addresses using these rules may be rejected or match a different rule.</p>
    <ul>${removedRules.map(({ kind, pattern }) => `<li>${patternLabel(kind, pattern)}</li>`).join("")}</ul></details>`
    : ""
  modal(
    "Delete alias",
    `<p>These rules apply when mail to <code>${address}</code> reaches this Worker.</p>
    <dl><dt>Now</dt><dd>${outcome(before)}</dd><dt>After deletion</dt><dd>${outcome(after)}</dd></dl>
    ${rules}
    ${
      requiresDisconnect
        ? `<p>Disconnect the managed route in Setup before deleting this alias.</p>
      <div data-address="${address}">${btn("guide", "Open setup", "primary")}</div>`
        : `<p>External routes stay unchanged.</p>${revokeNotice}`
    }
    ${a.enabled ? `<div data-address="${address}">${btn("toggle", "Pause instead", "link")}</div>` : "<p>Leave this alias paused to reject incoming mail.</p>"}`,
    requiresDisconnect
      ? undefined
      : () => change("DELETE", { address: a.address }, "Alias deleted"),
    "Delete alias",
  )
  if (!a.enabled && !requiresDisconnect)
    dialog.querySelector('.actions [data-do="dismiss"]').textContent = "Keep paused"
}

export async function confirmAlias(action, a, setup, change, api) {
  const remove = action === "delete"
  if (remove && setup?.address === a.address) {
    modal(
      "Managed by OwnMX",
      `<p>Use Disconnect email in Setup to remove ${esc(a.address)} and its managed email settings together.</p>
             <div data-address="${esc(a.address)}">${btn("guide", "Open setup", "primary")}</div>`,
    )
    return
  }
  if (remove) {
    await reviewDeletion(a, api, change)
    return
  }
  const title = a.enabled ? "Pause alias" : "Activate alias"
  modal(
    title,
    `<p>${esc(a.address)} will ${a.enabled ? "reject incoming mail." : "accept mail routed to this Worker."}</p>
     ${ruleNotice(a, a.enabled ? "Matching mail will be rejected without trying another rule." : "Matching mail can also start forwarding to this alias’s inboxes.")}
     ${!a.enabled && a.expiresAt ? `<p>${esc(expiryLabel(a))}. Activation clears an expired deadline and keeps any future deadline. Create a new OwnMX SMTP password if needed.</p>` : ""}
     ${a.enabled ? revokeNotice : ""}`,
    () => change("PATCH", { address: a.address, enabled: !a.enabled }, "Alias updated"),
    title,
  )
}
