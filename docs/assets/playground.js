import { decide } from "./decision.js"
import { samples } from "./sample.js"

const name = document.querySelector("#route-name")
const catchAll = document.querySelector("#catchall")
const group = document.querySelector("#route-samples")
const decision = document.querySelector("#route-decision")
const reason = document.querySelector("#route-reason")

function show() {
  const result = decide(name.value, catchAll.checked)
  for (const button of group.children)
    button.setAttribute("aria-pressed", String(button.value === name.value.trim().toLowerCase()))
  name.setAttribute("aria-invalid", String(result.kind === "invalid"))
  decision.textContent = result.target
    ? "Forward to " + result.target + "@inbox.example"
    : result.kind === "invalid"
      ? "Check the address"
      : "Reject this message"
  decision.parentElement.dataset.outcome = result.target ? "forward" : "stop"
  reason.textContent = result.description
}
for (const sample of samples) {
  const button = document.createElement("button")
  button.type = "button"
  button.textContent = sample
  button.value = sample
  button.addEventListener("click", () => {
    name.value = sample
    show()
  })
  group.append(button)
}
document.querySelector("#route-reset").addEventListener("click", () => {
  name.value = name.defaultValue
  catchAll.checked = true
  show()
})
name.addEventListener("input", show)
catchAll.addEventListener("change", show)
show()
document.querySelector("#route-fallback").hidden = true
document.querySelector("#route-interactive").hidden = false
