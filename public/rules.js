import { $, dialog, btn, esc, icon, notify, modal, badge } from "./ui.js"
import { catchallSummary } from "./setup.js"
import { aliasAddress, expiryLabel, ruleKinds, ruleOutcome } from "./flow.js"

function targetStatus(alias) {
  if (!alias) return "Target unavailable"
  if (!alias.enabled) return "Target paused"
  return expiryLabel(alias)
}

export async function showRules(content, { api, state, domain, aliases, byAddress, load }) {
  async function changeRule(method, body) {
    const form = dialog.querySelector("form")
    await api("rules", method, body)
    const message = method === "DELETE" ? "Rule deleted" : "Rule saved"
    try {
      // Rule changes can affect more than one alias's usage count.
      await load()
      notify(message)
    } catch {
      notify(message + ". Reload to see the latest rules and targets.")
    } finally {
      if (form.isConnected) dialog.close()
    }
  }

  function targetCell(address) {
    const alias = byAddress(address)
    const status = targetStatus(alias)
    const label = esc(address)
    return `<div>${alias ? `<button class="link" type="button" data-do="edit" data-address="${label}" aria-label="Edit alias ${label}">${label}</button>` : label}
      ${status ? `<small class="red">${esc(status)}</small>` : ""}</div>`
  }

  function editRule(rules, rule) {
    const zone = domain
    function draft(fields) {
      const kind = fields.get("kind")
      return {
        ...(rule && { id: rule.id }),
        domain: zone,
        kind,
        pattern: kind === "catchall" ? "*" : fields.get("pattern").trim(),
        priority: kind === "catchall" ? 9999 : Number(fields.get("priority")),
        target: fields.get("target"),
        enabled: fields.has("enabled"),
      }
    }
    const hasFallback = rules.some((item) => item.kind === "catchall" && item.id !== rule?.id)
    const targets = aliases
      .map(
        (a) =>
          `<option value="${esc(a.address)}" ${a.address === rule?.target ? "selected" : ""}>${esc(a.address)}${a.enabled ? "" : " · Paused"}</option>`,
      )
      .join("")
    modal(
      rule ? "Edit rule" : "New rule",
      `<p>Match the whole name before @${esc(zone)}, ignoring case.</p>
      <label>Rule type<select name="kind">${Object.entries(ruleKinds)
        .map(
          ([key, name]) =>
            `<option value="${key}" ${key === rule?.kind ? "selected" : ""} ${key === "catchall" && hasFallback ? "disabled" : ""}>${name}${key === "catchall" && hasFallback ? " · already added" : ""}</option>`,
        )
        .join("")}</select></label>
      <label>Pattern<input name="pattern" required maxlength="128" value="${esc(rule?.kind === "catchall" ? "" : (rule?.pattern ?? ""))}" autocapitalize="none" spellcheck="false" autocomplete="off" aria-describedby="match-help"></label>
      <small id="match-help"></small>
      <label>Target alias<select name="target" required aria-describedby="target-help"><option value="">Select an alias</option>${targets}</select></label>
      <small id="target-help" role="status"></small>
      <label>Priority<input name="priority" type="number" min="1" max="9999" required value="${esc(rule?.priority ?? 100)}"></label>
      <small id="priority-help">1–9999, lowest first. Older rules win ties.</small>
      <label class="check"><input name="enabled" type="checkbox" ${!rule || rule.enabled ? "checked" : ""}>Enable rule</label>
      <small>Changes apply to mail reaching this Worker. Cloudflare routing stays unchanged.</small>
      <details class="worker-details">
        <summary>Test before saving</summary>
        <div class="rule-preview">
          <label>Recipient on ${esc(zone)}<input name="recipient" placeholder="orders-52" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="254" enterkeyhint="go"></label>
          <button type="button">Test draft</button>
          <output aria-live="polite"></output>
        </div>
        <small>No email is sent. This checks only mail reaching OwnMX.</small>
      </details>`,
      (fields) => changeRule(rule ? "PUT" : "POST", draft(fields)),
      rule ? "Save changes" : "Create rule",
    )
    const kind = $('dialog [name="kind"]')
    const pattern = $('dialog [name="pattern"]')
    const priority = $('dialog [name="priority"]')
    const target = $('dialog [name="target"]')
    function showTarget() {
      const status = target.value && targetStatus(byAddress(target.value))
      const help = $("#target-help")
      help.classList.toggle("red", Boolean(status))
      help.textContent = status
        ? status + ". A paused or expired target rejects matching mail without trying another rule."
        : "Matching mail goes to this alias’s forwarding inboxes."
    }
    target.addEventListener("change", showTarget)
    showTarget()
    function showFields() {
      const fallback = kind.value === "catchall"
      for (const field of [pattern, priority]) {
        field.parentElement.hidden = fallback
        field.disabled = fallback
      }
      $("#priority-help").hidden = fallback
      pattern.placeholder = kind.value === "regex" ? "(sales|orders)-[0-9]+" : "orders-*"
      $("#match-help").textContent = fallback
        ? "Matches every otherwise unmatched address on this domain, including typos and spam. Always evaluated last."
        : kind.value === "regex"
          ? "Try (sales|orders)-[0-9]+ to match sales-23 or orders-5. Use a bounded expression without slashes, lookarounds or backreferences."
          : "Use * for zero or more characters and ? for one. For example, orders-* matches orders-52. To match everything, choose Catch-all."
    }
    kind.addEventListener("change", showFields)
    showFields()
    previewRule($("dialog .rule-preview"), draft)
  }

  function previewRule(panel, draft) {
    const form = panel.closest("form")
    const output = panel.querySelector("output")
    const input = panel.querySelector("input")
    const button = panel.querySelector("button")
    let version = 0
    form.addEventListener("input", () => {
      version++
      output.textContent = ""
      button.disabled = false
    })
    async function check(event) {
      event.preventDefault()
      if (button.disabled || !form.reportValidity()) return
      if (!input.value.trim()) {
        output.textContent = "Enter a recipient on " + domain + "."
        input.focus()
        return
      }
      const current = ++version
      button.disabled = true
      output.textContent = "Checking routing…"
      try {
        const address = aliasAddress(input.value, domain)
        if (draft) {
          const { before, after } = await api("rules/preview", "POST", {
            address,
            rule: draft(new FormData(form)),
          })
          if (current !== version) return
          const now = ruleOutcome(before)
          const next = ruleOutcome(after)
          output.textContent =
            now === next
              ? "Same match for this recipient · " + now
              : "Now · " + now + "\nWith draft · " + next
        } else {
          const result = await api("resolve?" + new URLSearchParams({ address }))
          if (current === version) output.textContent = ruleOutcome(result)
        }
      } catch (error) {
        if (current === version) output.textContent = error.message
      } finally {
        if (current === version) button.disabled = false
      }
    }
    if (!draft) {
      form.addEventListener("submit", check)
      return
    }
    button.addEventListener("click", check)
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault()
        button.click()
      }
    })
  }

  content.innerHTML = '<p role="status">Loading rules…</p>'
  let rules
  try {
    const data = await api("rules?" + new URLSearchParams({ domain }))
    if (!content.isConnected) return
    rules = data.rules
  } catch (error) {
    content.innerHTML = `<p role="alert">${esc(error.message)}</p>${btn("refresh", "Retry")}`
    return
  }
  const hasAliases = aliases.length > 0
  content.innerHTML = `<div class="top setup-head">
    <h2>Inbound rules</h2>
    ${!hasAliases ? btn("create", "New alias", "primary") : rules.length >= 50 ? "<small>50-rule limit reached</small>" : '<button class="primary" id="add-rule" type="button">' + icon("add") + "New rule</button>"}
  </div>
  <aside class="rule-note">
    <strong>Cloudflare Email Routing</strong>
    <div>To receive unmatched addresses on the zone apex, point the catch-all to <strong>${esc(state.setup?.workerName || "this Worker")}</strong>. Use named routes on routing subdomains. Saving a rule here leaves Cloudflare unchanged.</div>
    ${state.setup?.cloudflare ? '<button type="button" id="check-catchall">Check catch-all</button><span role="status"></span>' : '<a href="https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/#catch-all-rule" target="_blank" rel="noreferrer">How to check the catch-all ↗</a>'}
  </aside>
  <p>Exact aliases win, even when paused. Enabled rules run from lowest priority to highest, oldest first on ties. Catch-all runs last. A paused target rejects matching mail.</p>
  <div class="table rule-list">
    ${
      rules.length
        ? `<div class="rule-line rule-head"><span>Priority</span><span>Pattern</span><span>Target alias</span><span>Status</span><span>Actions</span></div>` +
          rules
            .map(
              (rule, i) => `<div class="rule-line">
      <span class="rule-order">${rule.kind === "catchall" ? "Last" : esc(rule.priority)}</span>
      <div><code>${esc(rule.pattern)}</code><small>${esc(ruleKinds[rule.kind])}</small></div>
      ${targetCell(rule.target)}
      <span class="status ${rule.enabled ? "on" : ""}">${rule.enabled ? "Enabled" : "Disabled"}</span>
      <div class="rule-actions">
        <button type="button" class="link" data-edit="${i}" aria-label="Edit rule ${esc(rule.pattern)}">Edit</button>
        <button type="button" class="plain" data-remove="${i}" aria-label="Delete rule ${esc(rule.pattern)}">${icon("trash")}</button>
      </div>
    </div>`,
            )
            .join("")
        : `<div class="empty">${hasAliases ? "No rules yet. Route a wildcard like orders-* to an existing alias, use a regular expression or add a catch-all." : "Create an alias on this domain to use as the target of a rule."}</div>`
    }
  </div>
  <h2>Preview routing</h2>
  <form id="rule-preview" class="table rule-preview">
    <label>Recipient on ${esc(domain)}<input name="recipient" placeholder="orders-52@${esc(domain)}" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="254" required></label>
    <button>Preview</button>
    <output aria-live="polite"></output>
  </form>
  <p class="tip">Checks saved rules and exact aliases in OwnMX. No email is sent. Test real delivery separately.</p>
    ${
      hasAliases
        ? `<details class="table migration">
      <summary>Test multiple addresses offline</summary>
      <p>Download the aliases, forwarding inboxes and rules for <strong>${esc(domain)}</strong>. Keep this file private. It excludes passwords, provider settings and DMARC reports.</p>
      <div class="links"><a class="link" href="/api/routes?domain=${encodeURIComponent(domain)}">Download routes.json</a>
      <a href="https://mintuhouse.github.io/ownmx/headless.html#check-a-routing-plan" target="_blank" rel="noreferrer">Run the offline check ↗</a></div>
    </details>`
        : ""
    }`
  previewRule($("#rule-preview"))
  const check = $("#check-catchall")
  check?.addEventListener("click", async () => {
    const message = check.nextElementSibling
    check.disabled = true
    message.textContent = "Checking Cloudflare…"
    try {
      const result = await api("cloudflare/catchall?" + new URLSearchParams({ domain }))
      const label =
        { connected: "External · read-only", disabled: "Disabled", other: "Conflict" }[
          result.route
        ] || "Unknown"
      message.innerHTML = badge(label) + " " + esc(catchallSummary(result))
    } catch (error) {
      message.textContent = error.message
    } finally {
      check.disabled = false
    }
  })
  $("#add-rule")?.addEventListener("click", () => editRule(rules))
  content.querySelector(".rule-list").addEventListener("click", (event) => {
    const button = event.target.closest("button")
    if (!button || button.hasAttribute("data-do")) return
    if (button.hasAttribute("data-edit")) {
      editRule(rules, rules[button.dataset.edit])
      return
    }
    const rule = rules[button.dataset.remove]
    modal(
      "Delete rule",
      `<p>Remove <strong>${esc(rule.pattern)}</strong> on ${esc(rule.domain)}? The target alias stays in place. Future mail may match a different rule or be rejected.</p>`,
      () => changeRule("DELETE", { id: rule.id, domain: rule.domain }),
      "Delete rule",
    )
  })
}
