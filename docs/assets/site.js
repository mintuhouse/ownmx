const choices = Array.from(document.querySelectorAll(".choices a"))
const share = document.querySelector(".share")
function showDemo() {
  const selected = choices.find((link) => link.hash === location.hash) || choices[0]
  share.textContent = "Copy demo link"
  for (const link of choices) {
    const panel = document.querySelector(link.hash)
    const current = selected === link
    link.setAttribute("aria-current", String(current))
    panel.hidden = !current
    if (!current) panel.querySelector("video").pause()
  }
  // A hidden fragment target can't scroll into view until its player is visible.
  if (selected.hash === location.hash) {
    document.querySelector(selected.hash).scrollIntoView({ block: "nearest" })
  }
}

window.addEventListener("hashchange", showDemo)
showDemo()
if (navigator.clipboard) {
  share.hidden = false
  share.addEventListener("click", async () => {
    const current = document.querySelector('.choices [aria-current="true"]')
    try {
      await navigator.clipboard.writeText(current.href)
      if (current.getAttribute("aria-current") === "true") share.textContent = "Link copied"
    } catch {
      if (current.getAttribute("aria-current") !== "true") return
      history.replaceState(null, "", current.hash)
      share.textContent = "Copy from address bar"
    }
  })
}

const modes = document.querySelector(".modes")
const buttons = modes.querySelectorAll("button")
const local = document.querySelector(".local a")
const copy = document.querySelector(".copy")
document.querySelector(".terminal > span").hidden = true
modes.hidden = false
for (const button of buttons) {
  button.addEventListener("click", () => {
    for (const item of buttons) item.setAttribute("aria-pressed", String(item === button))
    document.querySelector("#mode").textContent = button.value
    local.hash = button.value === "sample" ? "dmarc" : "domains"
    copy.textContent = "Copy"
  })
}

if (navigator.clipboard) {
  copy.hidden = false
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.querySelector(".terminal code").textContent)
      copy.textContent = "Copied"
    } catch {
      const selection = window.getSelection()
      selection.selectAllChildren(document.querySelector(".terminal code"))
      copy.textContent = "Selected"
    }
    setTimeout(() => {
      copy.textContent = "Copy"
    }, 2500)
  })
}
