const choices = document.querySelectorAll(".choices a")
function showDemo(selected) {
  for (const link of choices) {
    const panel = document.querySelector(link.hash)
    const current = selected === link
    link.setAttribute("aria-current", String(current))
    panel.hidden = !current
    if (!current) panel.querySelector("video").pause()
  }
}

for (const link of choices) {
  link.addEventListener("click", (event) => {
    event.preventDefault()
    showDemo(link)
    history.replaceState(null, "", link.hash)
  })
}
showDemo(Array.from(choices).find((link) => link.hash === location.hash) || choices[0])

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
