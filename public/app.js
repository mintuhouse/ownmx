import { pendingSetup, selectedDomain } from "./flow.js"
import { $, dialog, esc, btn, icon, modal, preview, notify, copyValue } from "./ui.js"
import {
  showAliases,
  showDestinations,
  showSending,
  editor,
  menu,
  closeMenu,
  confirmAlias,
} from "./aliases.js"
import { domainList, mailAccess, mailLabels, confirmMailDisconnect } from "./domains.js"
import { showGuide } from "./forwarding.js"
import { client, confirmSubmission } from "./providers.js"
import { showRules } from "./rules.js"
import { showActivity, connector } from "./activity.js"
import { ask } from "./assistant.js"
import { showDmarc } from "./dmarc.js"
const main = $("#main")
const menuButton = $("#menu")
const guides = "https://mintuhouse.github.io/ownmx/"
const pages = {
  aliases: {
    label: "Aliases",
    title: "Email aliases",
    help: "Choose where each address forwards mail.",
    guide: "quickstart.html#connect-one-address",
    show: showAliases,
  },
  destinations: {
    label: "Inboxes",
    title: "Forwarding inboxes",
    help: "See which aliases forward to each inbox.",
    guide: "manual.html#receive",
    show: showDestinations,
  },
  rules: {
    label: "Rules",
    title: "Routing rules",
    help: "Route multiple addresses to one existing alias.",
    guide: "manual.html#route-multiple-addresses",
    show: showRules,
  },
  sending: {
    label: "Sending",
    title: "Sending",
    help: "Connect Gmail or another mail client to your aliases.",
    guide: "manual.html#send-with-cloudflare-or-ses",
    show: showSending,
  },
  activity: {
    label: "Activity",
    title: "Activity",
    help: "Review forwarding, submissions and alias changes.",
    guide: "quickstart.html#if-a-test-fails",
    show: showActivity,
  },
  dmarc: {
    label: "DMARC",
    title: "DMARC reports",
    help: "See which senders pass authentication for your domain.",
    guide: "dmarc.html",
    show: showDmarc,
  },
  setup: {
    label: "Setup",
    title: "Domain setup",
    help: "Check forwarding and review your mail records.",
    guide: "cloudflare.html#connect-the-first-address",
    show: showGuide,
  },
  domains: {
    label: "Domains",
    title: "Domains",
    help: "Review DNS before activating email or connecting an existing domain.",
    guide: "cloudflare.html#choose-a-domain",
    show: domainList,
  },
}
function currentPage() {
  const tab = location.hash.slice(1)
  return Object.hasOwn(pages, tab) ? tab : "aliases"
}
let state, domain, page, focused
let openSenderGuide = false
const aliases = () => state.aliases.filter((a) => a.address.endsWith("@" + domain))
const byAddress = (address) => state.aliases.find((a) => a.address === address)
async function api(path, method = "GET", body) {
  const headers = { "Content-Type": "application/json" }
  const response = await fetch("/api/" + path, {
    method,
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(path === "cloudflare/mail" ? 90000 : 30000),
  })
  if (response.status === 401) {
    login(state ? "Your session expired. Sign in again to continue." : "")
    throw new Error("Sign in to continue.")
  }
  const data = await response.json().catch(() => {
    throw new Error("Unexpected response. Refresh to check the current state.")
  })
  if (path === "state" && response.status === 503 && ["client", "owner"].includes(data?.setup)) {
    finishSetup(data.setup)
    throw new Error("Waiting for Worker configuration.")
  }
  if (!response.ok) throw new Error(data.error)
  return data
}

function clearSession() {
  dialog.close()
  revision++
  state = null
  focused = null
  $("header").hidden = true
  document.body.classList.remove("workspace")
  $("#switcher").replaceChildren()
  $("nav").replaceChildren()
}

function finishSetup(step) {
  clearSession()
  document.title = "Finish setup · OwnMX"
  const origin = esc(location.origin)
  const guide = guides + "deploy.html"
  const fields = `<p>Use the production Worker URL, not a preview. If you already have a client, check its callback and the Worker settings below.</p>
    <h2>1. Register a private OAuth client</h2>
    <p>Open <a href="https://dash.cloudflare.com/?to=/:account/oauth-clients" target="_blank" rel="noreferrer">OAuth clients</a> in Cloudflare. Choose Authorization Code, response type Code and token authentication None (PKCE). Press Return after pasting the callback URL. Add the <a href="https://mintuhouse.github.io/ownmx/cloudflare.html" target="_blank" rel="noreferrer">five read permissions</a>.</p>
    <label>Redirect (Callback) URL<input readonly value="${origin}/api/cloudflare/callback"></label>
    ${btn("copy-callback", "Copy callback URL")}
    <h2>2. Set Worker variables</h2>
    <p>In <a href="https://dash.cloudflare.com/?to=/:account/workers-and-pages" target="_blank" rel="noreferrer">Workers &amp; Pages</a>, open this Worker’s Settings → Variables and Secrets. Set <code>CF_ACCOUNT_ID</code>, <code>CF_CLIENT_ID</code> and the origin below. Keep your existing <code>SESSION_SECRET</code>. If missing, add it as a secret with at least 32 random characters.</p>
    <label>CF_ADMIN_ORIGIN<input readonly value="${origin}"></label>
    <p>Save and deploy. Leave <code>CF_ADMIN_ID</code> blank to look up your user ID in the next step.</p>`
  const owner = `<h2>Confirm your Cloudflare user ID</h2>
    <p>Use Cloudflare to find your own ID, then save it as <code>CF_ADMIN_ID</code> in the Worker’s Variables and Secrets. Only someone who can change Worker settings can assign the owner.</p>
    <a class="primary" href="/api/cloudflare/identify">Find my user ID</a>`
  main.innerHTML = `<section class="panel login install">
    <div class="brand"><img src="/mark.svg" width="30" height="30" alt="" />OwnMX</div>
    <h1>Finish setup</h1>
    ${new URLSearchParams(location.search).get("signin") === "denied" ? '<p role="alert">Couldn’t verify your identity. Check the client and callback URL before retrying.</p>' : ""}
    ${step === "owner" ? owner : fields}
    <div class="actions"><a href="${guide}" target="_blank" rel="noreferrer">Deployment guide</a>${btn("refresh", "Check settings", step === "owner" ? "" : "primary")}</div>
  </section>`
}

function login(message = "") {
  clearSession()
  document.title = "Admin sign in · OwnMX"
  if (new URLSearchParams(location.search).get("signin") === "denied") {
    message = "Cloudflare sign-in failed. Try again with the configured owner account."
    const step = new URLSearchParams(location.search).get("step")
    if (step && /^[a-z-]{3,16}[0-9]{0,3}$/.test(step)) message += " (Step " + step + ")"
    history.replaceState(null, "", location.pathname + location.hash)
  }
  const back = "?returnTo=" + encodeURIComponent("/#" + currentPage())
  main.innerHTML = `<section class="login panel sign-in">
    <h1>Sign in to OwnMX</h1>
    ${message ? '<p role="alert">' + esc(message) + "</p>" : ""}
    <p>Use the Cloudflare account that manages this installation.</p>
    <a href="/api/cloudflare/login${back}" class="primary">Sign in with Cloudflare ${icon("arrow")}</a>
    <a href="${guides}deploy.html" target="_blank" rel="noreferrer">Deployment guide ${icon("external", 14)}</a>
  </section>`
}

function rememberDomain(name) {
  try {
    if (name) sessionStorage.setItem("ownmx:domain", name)
    else sessionStorage.removeItem("ownmx:domain")
  } catch {
    // Browser storage is optional.
  }
}

let revision = 0
async function load(continuation) {
  const request = ++revision
  const data = await api("state")
  if (request !== revision) return
  state = data
  if (!domain) {
    try {
      const resume = sessionStorage.getItem("ownmx:resume")
      sessionStorage.removeItem("ownmx:resume")
      if (location.hash === "#setup" && resume && byAddress(resume)) {
        focused = resume
        domain = resume.split("@")[1]
      } else domain = sessionStorage.getItem("ownmx:domain")
    } catch {
      // Setup also works without browser storage.
    }
  }
  const selected = selectedDomain(state.domains, domain)
  if (selected !== domain) focused = null
  domain = selected
  render(continuation)
}

function navigationGroup(name, links) {
  return `<div><h2>${name}</h2>${links
    .map(
      (p) =>
        `<a href="#${p}" ${p === page ? 'aria-current="page"' : ""}>${icon(p === "domains" ? "globe" : p)}${pages[p].label}</a>`,
    )
    .join("")}</div>`
}

function navigation() {
  document.body.classList.toggle("workspace", Boolean(domain))
  $("header").hidden = false
  menuButton.setAttribute("aria-expanded", "false")
  menuButton.innerHTML = icon("menu") + "Menu"
  $("#account").innerHTML = `${icon("user", 20)} Administrator ${icon("more", 16)}`
  $("nav").innerHTML = domain
    ? navigationGroup("Mail", ["aliases", "destinations", "rules", "sending"]) +
      navigationGroup("Monitoring", ["activity", "dmarc"]) +
      navigationGroup("Configuration", ["setup", "domains"]) +
      btn("ask", icon("ask") + "Ask OwnMX", "ask")
    : ""
  $("#switcher").innerHTML =
    domain && page !== "domains"
      ? `<label class="select">${icon("globe")}<span>${esc(domain)}</span>${icon("down", 15)}
    <select id="domain" aria-label="Domain" title="${esc(domain)}">${state.domains.map((d) => `<option ${d === domain ? "selected" : ""}>${esc(d)}</option>`).join("")}<option value="">Add domain…</option></select></label>`
      : ""
  $("#domain")?.addEventListener("change", (e) => {
    if (!e.target.value) {
      location.hash = "domains"
      return
    }
    domain = e.target.value
    focused = null
    render()
  })
}

function render(continuation) {
  if (!state) return
  rememberDomain(domain)
  page = domain ? currentPage() : "domains"
  navigation()
  const screen = pages[page]
  const title = domain ? screen.title : "Choose your first domain"
  document.title = title + " · OwnMX"
  main.innerHTML = `<div class="screen-head"><h1>${title}</h1>
    <a class="guide" href="${guides}${screen.guide}" target="_blank" rel="noreferrer">${icon("book", 16)} Guide ${icon("external", 13)}</a>
    <p>${screen.help}</p></div><div id="content"></div>
    ${preview ? "<footer>Local preview · Sample data only · Email delivery is disabled</footer>" : ""}`
  const content = $("#content")

  const view = {
    state,
    domain,
    focused,
    aliases: aliases(),
    byAddress,
    api,
    render,
    load,
    guideFor,
    openSenderGuide,
    prefetchedDns,
    mailSetup,
    updateMail,
    openDomain,
    running: pendingSetup(continuation, page, mailSetup(domain)) && !dialog.open,
  }
  openSenderGuide = false
  prefetchedDns = null
  const show = page === "aliases" && !view.aliases.length ? showGuide : screen.show
  void show(content, view)
}

function edit(alias) {
  editor(alias, { api, domain, state, change })
}

async function openDomain(name, report) {
  domain = name
  focused = null
  if (report) {
    prefetchedDns = report
    history.replaceState(null, "", "#setup")
    try {
      await load()
    } catch {
      if (state) notify("Domain added. Reload to open setup.")
      return
    }
  } else {
    history.pushState(null, "", "#setup")
    render()
  }
  if (domain === name && page === "setup" && !aliases().length && !mailSetup(name) && !dialog.open)
    edit()
}
function guideFor(a) {
  focused = a?.address
  if (page === "setup") render()
  else location.hash = "setup"
}
const mailSetup = (name) => state.mailSetups?.find((setup) => setup.domain === name)
let mailBusy = false
let mailTimer
async function updateMail(body, method = "POST", remaining = 3) {
  if (mailBusy) return
  clearTimeout(mailTimer)
  mailBusy = true
  const view = $("#content")
  const form = dialog.querySelector("form")
  const current = () => view.isConnected && (form ? form.isConnected && dialog.open : !dialog.open)
  const buttons = [...document.querySelectorAll(".mail-controls button")]
  for (const button of buttons) button.disabled = true
  const submit = form?.querySelector(".actions button:last-child")
  const label = submit?.textContent
  if (submit) submit.textContent = method === "POST" ? "Activating…" : "Disconnecting…"
  try {
    const result = await api("cloudflare/mail", method, body).catch((error) => {
      if (error.name === "TimeoutError" || error instanceof TypeError)
        throw new Error(
          "Couldn’t confirm the result. Refresh Domains to check progress before retrying.",
        )
      throw error
    })
    if (!current()) {
      // Refresh the saved state without taking over another screen or dialog.
      if (state) await load()
      return
    }
    dialog.close()
    const removed = result.status === "disconnected"
    domain = removed ? null : body.domain
    focused = result.address
    history.replaceState(null, "", removed ? "#domains" : "#setup")
    const continuation =
      method === "POST" && remaining > 0 && result.status === "pending" ? body.domain : undefined
    try {
      await load(continuation)
    } catch {
      if (state)
        main.innerHTML = `<section class="panel login"><h2>Email settings changed</h2><p>Refresh before continuing setup.</p>${btn("refresh", "Refresh")}</section>`
      return
    }
    notify(removed ? "Email disconnected" : mailLabels[result.status] || "Refresh to check setup")
    const panel = $("#mail-panel")
    if (panel && pendingSetup(continuation, page, mailSetup(domain)) && !dialog.open) {
      mailTimer = setTimeout(() => {
        if (!panel.isConnected) return
        if (dialog.open) render()
        else
          void updateMail({ domain: continuation }, "POST", remaining - 1).catch((error) => {
            if (panel.isConnected) render()
            notify(error.message)
          })
      }, 5000)
    }
  } finally {
    mailBusy = false
    if (submit) submit.textContent = label
    for (const button of buttons) button.disabled = false
  }
}

let prefetchedDns

async function change(method, body, message) {
  const form = dialog.querySelector("form")
  const originalDomain = domain
  await api("aliases", method, body)
  if (!state) return
  if (domain !== originalDomain || !form?.isConnected || !dialog.open) {
    await load()
    return
  }
  const term = $("#search")?.value,
    filter = $("#filter")?.value
  focused = method === "DELETE" ? null : body.address.toLowerCase()
  try {
    await load()
  } catch {
    if (state)
      main.innerHTML = `<div class="panel login"><h2>Change saved</h2><p>Couldn’t refresh your aliases. Reload before editing again.</p>${btn("refresh", "Reload")}</div>`
    return
  } finally {
    if (form?.isConnected && dialog.open) dialog.close()
  }
  if (method === "POST" && originalDomain === domain) {
    if (page !== "setup") guideFor(byAddress(focused))
    requestAnimationFrame(() => $("#route-step")?.scrollIntoView({ block: "nearest" }))
  }
  if (term !== undefined && method !== "POST" && page === "aliases" && $("#search")) {
    $("#search").value = term
    $("#filter").value = filter
    $("#filter").dispatchEvent(new Event("change"))
  }
  notify(message)
}
document.addEventListener("click", async (event) => {
  const target = event.target.closest("[data-do]")
  const a = state && byAddress(target?.closest("[data-address]")?.dataset.address)
  const action = target?.dataset.do
  const wasOpen = target?.nextElementSibling?.classList.contains("menu")
  closeMenu()
  if (!action || wasOpen) return
  try {
    switch (action) {
      case "ask":
        if (state && domain) {
          if (menuButton.getAttribute("aria-expanded") === "true") focusContent()
          ask({ domain, aliases: aliases(), api, pages })
        }
        break
      case "copy-callback":
        await copyValue(target, location.origin + "/api/cloudflare/callback")
        break
      case "domain-dmarc":
        domain = target.dataset.domain
        focused = null
        location.hash = "dmarc"
        break
      case "mail-grant":
        try {
          sessionStorage.setItem("ownmx:mail", target.dataset.mail)
        } catch {
          // Choose the domain again after authorizing.
        }
        break
      case "mail-retry":
      case "mail-disconnect": {
        const setup = mailSetup(target.closest("[data-mail]").dataset.mail)
        if (!setup || !mailAccess(state) || mailBusy) break
        if (action === "mail-disconnect") confirmMailDisconnect(setup, updateMail)
        else await updateMail({ domain: setup.domain })
        break
      }
      case "refresh": {
        await load()
        break
      }
      case "guide":
      case "provider-guide":
        openSenderGuide = action === "provider-guide"
        dialog.close()
        guideFor(a)
        break
      case "connector":
        connector(state, domain)
        break
      case "copy-mcp":
        await copyValue(target, state.setup.mcpUrl)
        break
      case "copy-password":
        await copyValue(target, dialog.querySelector("input[readonly]").value)
        break
      case "reset-filter":
        $("#search").value = ""
        $("#filter").selectedIndex = 0
        $("#filter").dispatchEvent(new Event("change"))
        break
      case "dismiss":
        dialog.close()
        break
      case "admin":
        modal(
          "Administrator",
          preview
            ? "<p>Local preview uses sample data on this computer. Forwarding and sending are disabled.</p>"
            : `<p>Signed in with Cloudflare.</p><p><a href="/api/cli" target="_blank" rel="noreferrer">Start a CLI session ↗</a> · Up to 15 minutes</p>${btn("logout", "Sign out")}`,
        )
        break
      case "logout":
        await api("session", "DELETE")
        domain = null
        rememberDomain(null)
        login()
        break
      case "create":
        edit()
        break
      case "edit":
        edit(a)
        break
      case "more":
        menu(a, target)
        break
      case "details":
        client({ domain, state }, null, target.closest("[data-provider]").dataset.provider)
        break
      case "client":
        client({ domain, state }, a)
        break
      case "copy":
        await navigator.clipboard.writeText(a.address)
        notify("Address copied")
        break
      case "toggle":
      case "delete":
        confirmAlias(action, a, mailSetup(domain), change)
        break
      case "issue":
      case "revoke":
      case "test":
        confirmSubmission(action, a, api)
        break
    }
  } catch (error) {
    if (dialog.open) dialog.querySelector("[role=alert]").textContent = error.message
    else notify(error.message)
  }
})

function focusContent() {
  menuButton.setAttribute("aria-expanded", "false")
  main.focus({ preventScroll: true })
  window.scrollTo(0, 0)
}
$("#skip").addEventListener("click", focusContent)
menuButton.addEventListener("click", () => {
  menuButton.setAttribute(
    "aria-expanded",
    String(menuButton.getAttribute("aria-expanded") !== "true"),
  )
})
$("header").addEventListener("click", (event) => {
  if (event.target.closest("a")?.hash === location.hash) focusContent()
})
window.addEventListener("hashchange", () => {
  dialog.close()
  render()
  focusContent()
})
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || dialog.open) return
  if (menuButton.getAttribute("aria-expanded") === "true") {
    menuButton.setAttribute("aria-expanded", "false")
    menuButton.focus()
  }
  $(".menu")?.previousElementSibling?.focus()
  closeMenu()
})
load().catch((error) => {
  if (!$(".login")) main.textContent = error.message
})
