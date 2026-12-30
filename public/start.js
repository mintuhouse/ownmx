import { $, btn, icon, esc, copyValue } from "./ui.js"

const main = $("#main")
const guide = "https://mintuhouse.github.io/ownmx/deploy.html#2-set-up-owner-sign-in"
let workspace
// A draft may survive one OAuth redirect in this tab. Keep the address out
// of the login URL and never accept a destination or permission from a link.
const draftKey = "ownmx:draft"
const draft = location.hash.startsWith("#new=") ? location.hash.slice(0, 300) : ""
if (draft) history.replaceState(null, "", location.pathname + location.search + "#aliases")
function resumeDraft() {
  try {
    const saved = sessionStorage.getItem(draftKey)
    sessionStorage.removeItem(draftKey)
    if (!draft && location.hash === "#aliases" && saved) {
      const { until, fragment } = JSON.parse(saved)
      if (until > Date.now() && typeof fragment === "string") return fragment
    }
  } catch {
    // Storage can be disabled.
  }
  return draft
}

async function api(path, method = "GET", body) {
  const headers = { "Content-Type": "application/json" }
  if (path === "send" && method === "POST") headers["Idempotency-Key"] = crypto.randomUUID()
  const response = await fetch("/api/" + path, {
    method,
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(path === "cloudflare/mail" ? 90000 : 30000),
  })
  if (response.status === 401) {
    login(workspace ? "Your session expired. Sign in again to continue." : "")
    throw new Error("Sign in to continue.")
  }
  const data = await response.json().catch(() => {
    throw new Error("Unexpected response. Refresh to check the current state.")
  })
  if (path === "state" && response.status === 503 && ["client", "owner"].includes(data?.setup)) {
    finishSetup(data.setup)
    throw new Error("Waiting for Worker configuration.")
  }
  if (!response.ok)
    throw Object.assign(new Error(data.error), { status: response.status, outcome: data.outcome })
  return data
}

function signInProblem() {
  const params = new URLSearchParams(location.search)
  if (params.get("signin") !== "denied") return ""
  // A failed request for extra permissions can leave the original session
  // intact. Return to the relevant screen without reopening a setup dialog.
  let page = location.hash
  try {
    if (!page && sessionStorage.getItem("ownmx:mail")) page = "#domains"
    if (!page && sessionStorage.getItem("ownmx:resume")) page = "#setup"
    sessionStorage.removeItem("ownmx:mail")
    sessionStorage.removeItem("ownmx:resume")
    sessionStorage.removeItem(draftKey)
  } catch {
    // The denial still needs to be visible if storage is disabled.
  }
  history.replaceState(null, "", location.pathname + page)
  switch (params.get("step")) {
    case "owner":
      return "This Cloudflare user doesn’t match CF_ADMIN_ID. Sign in as the owner or check the user ID in Worker settings."
    case "account":
      return "Check CF_ACCOUNT_ID and allow access to at least one zone in that account."
    case "browser":
    case "state":
      return "The sign-in link expired or the browser lost its cookie. Start again in this tab with cookies enabled."
    case "consent":
      return "Cloudflare didn’t grant the requested access. If you expected to approve it, check your OAuth client permissions and try again."
    case "identity":
      return "Cloudflare couldn’t verify your identity. Check that the OAuth client has User Details read access."
    default:
      return "Cloudflare sign-in failed. Check the client ID, callback URL and PKCE settings before trying again."
  }
}

function login(message = "") {
  if (!workspace && /^#new=mx-[a-f0-9]{16}@[a-z0-9.-]{3,253}$/.test(draft)) {
    try {
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({ fragment: draft, until: Date.now() + 600000 }),
      )
    } catch {
      // The shortcut can be reopened after signing in.
    }
  }
  workspace?.clearSession()
  document.title = "Admin sign in · OwnMX"
  const problem = signInProblem() || message
  const page = /^#(aliases|destinations|rules|sending|setup|domains|activity|dmarc)$/.test(
    location.hash,
  )
    ? location.hash
    : "#aliases"
  main.innerHTML = `<section class="login panel sign-in">
    <h1>Sign in to OwnMX</h1>
    ${problem ? '<p role="alert">' + esc(problem) + "</p>" : ""}
    <p>Use the Cloudflare account that manages this installation.</p>
    <a href="/api/cloudflare/login?returnTo=${encodeURIComponent("/" + page)}" class="primary">Sign in with Cloudflare ${icon("arrow")}</a>
    <a href="${guide}" target="_blank" rel="noreferrer">Deployment guide ${icon("external", 14)}</a>
  </section>`
}

function field(label, value, action) {
  return `<div class="install-field"><label>${label}<input readonly value="${esc(value)}"></label>
      <button type="button" aria-label="${action}">Copy</button></div>`
}

function finishSetup(step) {
  workspace?.clearSession()
  document.title = "Finish setup · OwnMX"
  const problem = signInProblem()
  const owner = step === "owner"
  const worker =
    '<a href="https://dash.cloudflare.com/?to=/:account/workers-and-pages" target="_blank" rel="noreferrer">Workers &amp; Pages ↗</a>'
  const settings = `In ${worker}, open your Worker and go to <strong>Settings → Variables and Secrets</strong>.`
  const clientSteps = `<p>Keep this tab open on the production Worker URL. Sign-in setup leaves your mail alone.</p>
    <h2>1. Create a private client</h2>
    <p>Open <a href="https://dash.cloudflare.com/?to=/:account/oauth-clients" target="_blank" rel="noreferrer">OAuth clients ↗</a> in Cloudflare. Choose <strong>Authorization Code</strong>, response type <strong>Code</strong> and token authentication <strong>None (PKCE)</strong>.</p>
    ${field("Redirect (Callback) URL", location.origin + "/api/cloudflare/callback", "Copy callback URL")}
    <p>Press Return after pasting. Under <strong>Search scopes</strong>, register permissions for the tasks you want.</p>
    <dl>
      <dt>Review domains</dt><dd>Everyone needs <strong>Read</strong> for User Details, Zone, Zone Settings, Email Routing Addresses and Email Routing Rules.</dd>
      <dt>Connect routes</dt><dd>Also register <strong>Write</strong> for Email Routing Rules as optional.</dd>
      <dt>Activate email</dt><dd>For an unused domain, include both rows above and register these optional permissions too. Select <strong>Read and Write</strong> for DNS and Email Sending, plus <strong>Write</strong> for Zone Settings.</dd>
    </dl>
    <p>Sign-in requests read access. OwnMX asks separately before using <a href="https://mintuhouse.github.io/ownmx/cloudflare.html" target="_blank" rel="noreferrer">optional permissions ↗</a>.</p>
    <h2>2. Set Worker variables</h2>
    <p>${settings} Add these runtime text values. For a manual install, edit the variables in your private <code>wrangler.jsonc</code> instead.</p>
    <dl><dt>CF_ACCOUNT_ID</dt><dd>Account details on the Workers &amp; Pages overview</dd>
      <dt>CF_CLIENT_ID</dt><dd>Client ID from step 1</dd></dl>
    ${field("CF_ADMIN_ORIGIN", location.origin, "Copy Worker origin")}
    <p>Keep <code>SESSION_SECRET</code>. If missing, add a secret with at least 32 random characters. Leave <code>CF_ADMIN_ID</code> blank for the owner lookup.</p>
    <p>Save and deploy, then check settings here.</p>`
  const ownerStep = `<h2>3. Confirm the owner</h2>
    <p>Find your Cloudflare <strong>user ID</strong>. It differs from your account ID. This lookup alone grants no access.</p>
    <p>Save your user ID as <code>CF_ADMIN_ID</code>. For a button install, use ${worker} → your Worker → Settings → Variables and Secrets. For a manual install, edit your private <code>wrangler.jsonc</code>.</p>
    <p>Deploy again, then return to OwnMX to sign in.</p>
    <a class="primary" href="/api/cloudflare/identify">Find my user ID</a>`
  main.innerHTML = `<section class="panel login install">
    <div class="brand"><img src="/mark.svg" width="30" height="30" alt="">OwnMX</div>
    <h1>Finish setup</h1>
    ${problem ? '<p role="alert">' + esc(problem) + "</p>" : ""}
    ${owner ? ownerStep : clientSteps}
    <div class="actions"><a href="${guide}" target="_blank" rel="noreferrer">Deployment guide</a>
    ${btn("reload", "Check settings", owner ? "" : "primary")}</div>
    <p role="status"></p>
  </section>`
  for (const box of main.querySelectorAll(".install-field")) {
    const button = box.querySelector("button")
    button.addEventListener("click", async () => {
      const status = main.querySelector(".install [role=status]")
      try {
        await copyValue(button, box.querySelector("input").value)
        status.textContent = ""
      } catch (error) {
        status.textContent = error.message
      }
    })
  }
}

main.addEventListener("click", (event) => {
  if (event.target.closest('[data-do="reload"]')) location.reload()
})

// The sign-in and first-run screens need no dashboard code or private data.
try {
  const data = await api("state")
  workspace = await import("./app.js")
  const problem = signInProblem()
  workspace.start(data, api, login, problem ? "" : resumeDraft())
  if (problem) {
    const notice = document.createElement("p")
    notice.className = "rule-note"
    notice.setAttribute("role", "alert")
    $("#content").before(notice)
    notice.textContent = problem + " Your existing session is still active."
  }
} catch {
  if (!$(".login")) {
    main.innerHTML = `<section class="panel login"><h1>Couldn’t open OwnMX</h1>
      <p role="alert">Check your connection. If this is a new deployment, confirm the Worker has its D1 binding and migrations.</p>
      ${btn("reload", "Try again", "primary")}</section>`
  }
}
