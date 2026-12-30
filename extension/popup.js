import { randomName, reviewUrl } from "./draft.js"
const dashboard = document.querySelector("#dashboard")
const domain = document.querySelector("#domain")
const address = document.querySelector("#address")
dashboard.value = localStorage.getItem("dashboard") ?? ""
domain.value = localStorage.getItem("domain") ?? ""
let name = randomName()
const mailDomain = () => domain.value.trim().toLowerCase()
function show() {
  address.value = name + "@" + (mailDomain() || "…")
}
domain.addEventListener("input", show)
document.querySelector("#shuffle").addEventListener("click", () => {
  name = randomName()
  show()
})
document.querySelector("form").addEventListener("submit", (event) => {
  event.preventDefault()
  const url = reviewUrl(dashboard.value.trim(), mailDomain(), name)
  if (!url) {
    document.querySelector("#status").textContent =
      "Enter the HTTPS dashboard origin without a path and a mail domain like example.com."
    return
  }
  localStorage.setItem("dashboard", new URL(url).origin)
  localStorage.setItem("domain", mailDomain())
  window.open(url, "_blank", "noopener,noreferrer")
})
show()
