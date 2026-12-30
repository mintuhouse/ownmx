const $ = (s) => document.querySelector(s)
const dialog = $("dialog")
const preview = location.host === "127.0.0.1:8787"
const names = { cloudflare: "Cloudflare", ses: "Amazon SES" }
const paths = {
  ask: "M7 18l-4 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H7ZM8 9h8m-8 4h5",
  menu: "M3 6h18M3 12h18M3 18h18",
  user: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2",
  book: "M12 6C9 4 6 4 2 4v14c4 0 7 0 10 2 3-2 6-2 10-2V4c-4 0-7 0-10 2v14",
  external: "M6 18 18 6M7 6h11v11",
  aliases: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0v1a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8",
  rules: "M4 3v11a4 4 0 0 0 4 4h12m-3-3 3 3-3 3M4 3a4 4 0 0 0 4 4h12m-3-3 3 3-3 3",
  destinations: "M3 11l3-7h12l3 7v8H3z M3 12h5l2 3h4l2-3h5",
  sending: "m21 3-7 18-4-8-8-4z M10 13 21 3",
  activity: "M2 12h5l3-8 4 16 3-8h5",
  dmarc: "M12 2 4 5v6q0 7 8 11 8-4 8-11V5z M8.5 11.5l2.5 2.5 5-5",
  check: "m5 12 4 4 10-10",
  setup:
    "M12 15a3 3 0 1 0 0-6 3 3 0 1 0 0 6M9 4l1-2h4l1 2 2 1 2-.2 2 3.5-1 2v3l1 2-2 3.7-2-.3-2 1.2-1 2h-4l-1-2-2-1.2-2 .3-2-3.7 1-2v-3l-1-2L5 5h2z",
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M2 12h20 M12 2q-9 10 0 20 9-10 0-20",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  down: "m6 9 6 6 6-6",
  add: "M5 12h14M12 5v14",
  close: "M6 6l12 12M6 18 18 6",
  filter:
    "M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  more: "M5 12h.1M12 12h.1M19 12h.1",
  copy: "M10 9h9q2 0 2 2v8q0 2-2 2h-9q-2 0-2-2v-8q0-2 2-2ZM4 15Q3 15 3 13V5q0-2 2-2h9q2 0 2 2",
  edit: "m4 16 12-12q2-2 4 0t0 4L8 20l-5 1zM14 6l4 4",
  trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  pause: "M8 5v14M16 5v14",
  play: "M6 4v16l14-8z",
  arrow: "M5 12h14m-6-6 6 6-6 6",
}
const icon = (name, n = 18) =>
  `<svg aria-hidden="true" width="${n}" height="${n}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === "more" ? 3.8 : 1.8}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`
const esc = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
const btn = (action, label, cls = "") =>
  `<button type="button" data-do="${action}" class="${cls}" ${action === "dismiss" && label !== "Cancel" ? 'aria-label="Close"' : ""}>${label}</button>`
const providerName = (p) =>
  !p
    ? '<span class="muted">Not set</span>'
    : `<span class="provider">${
        p === "cloudflare"
          ? '<svg width="22" height="18" viewBox="0 0 26 18" fill="#f58120"><path d="M2 15h16l2-4A7 7 0 0 0 6 8a4 4 0 0 0-4 7Z"/><path fill="#f9ac49" d="M19 15h6a5 5 0 0 0-4-6Z"/></svg>'
          : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#d45a18" stroke-width="1.7" stroke-linejoin="round"><path fill="#ffedd5" d="M2 7 12 2l10 5v10l-10 5-10-5z"/><path d="m2 7 10 6 10-6M12 13v9"/></svg>'
      }${names[p]}</span>`

let timer
function notify(text) {
  clearTimeout(timer)
  $("#toast").textContent = text
  $("#toast").hidden = false
  timer = setTimeout(() => ($("#toast").hidden = true), 3500)
}

function badge(label) {
  return `<span class="record-badge" data-state="${esc(label)}">${esc(label)}</span>`
}

function modal(title, body, submit, save = "Save changes") {
  dialog.innerHTML = `<form><div class="top"><h2 id="dialog-title">${title}</h2>${btn("dismiss", icon("close"), "plain")}</div>
    ${body}<p id="dialog-error" role="alert" tabindex="-1"></p>${submit ? `<div class="actions">${btn("dismiss", "Cancel")}<button class="${/^(Delete|Disconnect) /.test(save) ? "danger" : "primary"}">${save}</button></div>` : ""}</form>`
  if (!dialog.open) dialog.showModal()
  else {
    dialog.scrollTop = 0
    dialog.querySelector('[data-do="dismiss"]').focus({ preventScroll: true })
  }
  dialog.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault()
    if (!submit) return
    const button = event.submitter || event.target.querySelector(".actions button:last-child")
    if (!button || button.disabled) return
    const form = event.target
    const values = new FormData(form)
    form.inert = true
    form.setAttribute("aria-busy", "true")
    button.disabled = true
    const label = button.textContent
    button.textContent = "Saving…"
    let failure
    try {
      await submit(values)
    } catch (err) {
      failure = err.message
    } finally {
      form.inert = false
      form.removeAttribute("aria-busy")
      button.textContent = label
      button.disabled = false
    }
    if (!failure) return
    if (dialog.open && form.isConnected) {
      const error = form.querySelector("#dialog-error")
      error.textContent = failure
      error.focus()
    } else if (!dialog.open && !$(".login")) notify(failure)
  })
}
async function copyValue(target, value) {
  try {
    await navigator.clipboard.writeText(value)
    const label = [...target.childNodes]
    target.textContent = "Copied"
    target.disabled = true
    setTimeout(() => {
      target.replaceChildren(...label)
      target.disabled = false
    }, 1600)
  } catch {
    const root = target.closest("dialog, main")
    const input = [...(root?.querySelectorAll("input[readonly]") ?? [])].find(
      (field) => field.value === value,
    )
    input?.select()
    throw new Error("Select the value and copy it manually.")
  }
}

dialog.addEventListener("cancel", (event) => {
  if (dialog.querySelector("form")?.inert) event.preventDefault()
})

dialog.addEventListener("close", () => {
  if (!dialog.open) dialog.replaceChildren()
})

export { $, dialog, preview, names, icon, esc, btn, providerName, notify, badge, modal, copyValue }
