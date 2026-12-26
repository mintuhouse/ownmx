import { $, dialog, preview, btn, esc, icon, notify, badge, modal } from "./ui.js"
import { routeCheck, routePresentation } from "./flow.js"
import { providerGuide, dnsPanel } from "./providers.js"
import { mailPanel } from "./domains.js"
function selectedAlias(aliases, focused) {
  return aliases.find((a) => a.address === focused) || aliases.find((a) => a.enabled) || aliases[0]
}

export function showGuide(content, view) {
  const { aliases, focused, state, domain, guideFor, byAddress, mailSetup, running } = view
  const a = selectedAlias(aliases, focused)
  const setup = mailSetup(domain)
  const panel = setup ? mailPanel(setup, state, running) : ""
  if (running && setup?.status === "pending") {
    content.innerHTML = panel
    return
  }
  const worker = state.setup?.workerName
  const destination = a?.address || "your new address"
  const pick =
    aliases.length > 1
      ? `<select id="route-choice" aria-label="Choose alias">${aliases
          .map((item) => `<option ${item === a ? "selected" : ""}>${esc(item.address)}</option>`)
          .join("")}</select>`
      : ""
  const delegated = (state.setup?.cloudflare || preview) && a
  const route = delegated
    ? "Checking Cloudflare…"
    : `Use an exact Email Routing rule for <strong>${esc(destination)}</strong> pointing to ${worker ? esc(worker) : "your Worker"}. Leave existing rules unchanged.`
  content.innerHTML = `${panel}<p id="external-dns" class="rule-note" hidden>Already receiving mail elsewhere? Keep forwarding there. Connecting a route requires Cloudflare DNS and Email Routing.</p>
    <div class="top setup-head"><h2 tabindex="-1">${a ? "Check forwarding" : "Set up your first alias"}</h2>${pick}${a ? btn("create", icon("add") + "New alias") : ""}</div>
    <div class="table steps" data-address="${esc(a?.address || "")}">
      <section><b class="${a ? "done" : ""}">${a ? icon("check") : "1"}</b><div>
        <h3>${a ? esc(a.address) : "Choose an address and inbox"}</h3>
        <p>${a ? esc(a.destinations.join(", ")) + " · " + (a.enabled ? "Enabled" : "Paused") : "Forward mail to an existing inbox. Sending is optional."}</p>
        </div>${a ? btn("edit", "Edit alias") : btn("create", icon("add") + "New alias", "primary")}</section>
      ${
        a
          ? `<section id="inbox-step"><b>2</b><div><h3>Verify your inbox</h3>
        <p>Confirm each destination using Cloudflare’s verification email.</p>
        <a href="https://developers.cloudflare.com/email-service/get-started/" target="_blank" rel="noreferrer">Email Routing setup ↗</a></div></section>
      <section id="route-step"><b>3</b><div><h3>Connect the route</h3><p aria-live="polite">${route}</p>
        ${delegated ? '<div class="route-controls"></div>' : ""}
        </div>${btn("copy", "Copy address")}</section>
      <section id="evidence"><b>4</b><div><h3>Test forwarding</h3><p>Checking recent activity…</p></div></section>`
          : ""
      }
    </div>
    ${setup ? "" : '<p class="tip">Saving an alias leaves DNS and Cloudflare routes unchanged.</p>'}
    <section class="table dns-panel">
      <div class="line"><div><h3>Mail records for ${esc(domain)}</h3>
        <p>${preview ? "Sample DNS results." : "DNS check · Read-only"}</p></div>
        <button type="button">Check DNS</button>
      </div><div role="status"></div>
    </section>
    <details class="table provider-guide"></details>
    ${a ? `<section class="table line" data-address="${esc(a.address)}"><div><h3>Send from your alias</h3><p>Use Gmail or another SMTP client after confirming delivery.</p></div>${btn("client", "Client settings")}</section>` : ""}`
  providerGuide($(".provider-guide"), a, view)
  dnsPanel($(".dns-panel"), view)
  $("#route-choice")?.addEventListener("change", (e) => guideFor(byAddress(e.target.value)))
  if (delegated) routeControls(a, $("#route-step"), view)
  if (a) void evidence(a, $("#evidence"), view)
}

function mark(section, done, number) {
  const marker = section.querySelector("b")
  marker.className = done ? "done" : ""
  marker.innerHTML = done ? icon("check") : number
}

function routeControls(a, step, { api, mailSetup, domain }) {
  const controls = step.querySelector(".route-controls")
  const message = step.querySelector("p")
  const inbox = $("#inbox-step")
  const path = "cloudflare/route?" + new URLSearchParams({ address: a.address })
  function confirmRemoval(forget) {
    const title = forget ? "Forget link" : "Disconnect route"
    const detail = forget
      ? "Clear the local link only. All Cloudflare rules and DNS records stay unchanged."
      : "Remove the exact Cloudflare rule created by OwnMX. Mail may stop arriving or follow a catch-all. The alias, DNS and other rules stay in place."
    modal(
      title + "?",
      `<p><strong>${esc(a.address)}</strong></p><p>${detail}</p>`,
      async () => {
        dialog.close()
        await update(forget ? "forget" : "disconnect")
      },
      title,
    )
  }

  async function update(action) {
    const method = action === "disconnect" ? "DELETE" : action ? "POST" : "GET"
    controls.replaceChildren()
    message.textContent = action ? "Updating the route…" : "Checking Cloudflare…"
    mark(step, false, "3")
    mark(inbox, false, "2")
    inbox.querySelector("h3").textContent = "Verify your inbox"
    inbox.querySelector("p").textContent = "Checking destination verification…"
    inbox.querySelector("a").hidden = true
    try {
      const status = await api(path + (action === "forget" ? "&action=forget" : ""), method)
      if (!step.isConnected) return
      const view = routePresentation(status, a.enabled)
      mark(inbox, status.verified, "2")
      inbox.querySelector("h3").textContent = status.verified
        ? "Inboxes verified"
        : "Verify your inbox"
      inbox.querySelector("p").textContent = status.verified
        ? "Cloudflare has verified every destination."
        : "Add each destination in Cloudflare and confirm its verification email."
      inbox.querySelector("a").hidden = status.verified && status.routing
      mark(step, view.connected, "3")
      message.innerHTML = badge(view.label) + " " + esc(view.detail)
      const managed = status.mailSetup || mailSetup(domain)?.address === a.address
      step.querySelector("h3").textContent = view.connected
        ? "Route connected"
        : managed
          ? "Check the managed route"
          : "Connect the route"
      if (managed) return
      if (view.action === "authorize" || status.canAuthorizeForget) {
        controls.innerHTML =
          '<a href="/api/cloudflare/login?setup=route&amp;returnTo=%2F%23setup">Allow route changes in Cloudflare →</a>'
        controls.querySelector("a").addEventListener("click", () => {
          try {
            sessionStorage.setItem("ownmx:resume", a.address)
          } catch {
            // The domain can also be selected manually after sign-in.
          }
        })
      } else if (view.action) {
        const create = view.action === "connect"
        controls.innerHTML = btn(
          "route-action",
          create ? "Connect route" : view.action === "forget" ? "Forget link" : "Disconnect route",
          create ? "primary" : "",
        )
        controls
          .querySelector("button")
          .addEventListener("click", () =>
            create ? update("connect") : confirmRemoval(view.action === "forget"),
          )
      }
      if (action)
        notify(
          action === "connect"
            ? "Route connected"
            : action === "forget"
              ? "Local link cleared"
              : "Route disconnected",
        )
    } catch (error) {
      message.innerHTML = badge("Unknown") + " " + esc(error.message)
      inbox.querySelector("p").textContent = "Verification unavailable. Recheck Cloudflare."
      inbox.querySelector("a").hidden = false
    } finally {
      const check = document.createElement("button")
      check.type = "button"
      check.textContent = "Recheck Cloudflare"
      check.addEventListener("click", () => update())
      controls.append(check)
      if (action && step.isConnected) check.focus()
    }
  }
  void update()
}

async function evidence(a, target, { state, api }) {
  try {
    const pageData = await api("events?" + new URLSearchParams({ alias: a.address, limit: 50 }))
    if (!target.isConnected) return
    const result = routeCheck(a, pageData.events)
    if (result.timestamp && !state.setup?.cloudflare && !preview) {
      const step = $("#route-step")
      mark(step, true, "3")
      step.querySelector("h3").textContent = "Incoming mail reached OwnMX"
      step.querySelector("p").textContent =
        "This Worker received mail for " +
        a.address +
        ". Keep the existing Cloudflare address rule."
      if (result.kind === "observed") {
        const first = $("#inbox-step")
        mark(first, true, "2")
        first.querySelector("h3").textContent = "Forwarding accepted"
        first.querySelector("p").textContent =
          "Cloudflare accepted the last forward to each configured destination. Confirm inbox placement with the recipient."
      }
    }
    target.innerHTML = `<b class="${result.kind === "observed" ? "done" : ""}">${result.kind === "observed" ? icon("check") : "4"}</b><div>
    <h3 class="${result.kind === "failed" ? "red" : ""}">${result.timestamp ? "Last test · " : ""}${esc(result.title)}</h3>
    <p>${result.timestamp ? esc(new Date(result.timestamp).toLocaleString()) + " · " : ""}${esc(result.help)}</p>
    <a href="#activity">Review activity</a></div>${a.enabled ? btn("refresh", "Refresh") : btn("toggle", "Activate alias")}`
  } catch {
    target.innerHTML = `<b>4</b><div><h3>Activity unavailable</h3><p>Check the D1 migrations and try again.</p></div>${btn("refresh", "Retry")}`
  }
}
