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
  })
}
showDemo(Array.from(choices).find((link) => link.hash === location.hash) || choices[0])

const copy = document.querySelector(".terminal button")
if (navigator.clipboard) {
  copy.hidden = false
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(document.querySelector(".terminal code").textContent)
      copy.textContent = "Copied"
    } catch {
      copy.textContent = "Select the text to copy"
    }
    setTimeout(() => {
      copy.textContent = "Copy"
    }, 2500)
  })
}
