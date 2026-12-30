import { dialog, esc, icon, modal } from "./ui.js"
import { streamAnswer } from "./answers.js"

const examples = ["Which aliases are paused?", "What failed recently?", "How is DMARC doing?"]

export function ask({ domain, aliases, api, pages }) {
  const prompts = aliases.some((alias) => alias.expiresAt)
    ? [...examples, "Which aliases expire soon?"]
    : examples
  modal(
    "Ask OwnMX",
    `<div class="assistant">
    <p>Read-only answers for <strong>${esc(domain)}</strong>. Questions stay in this tab and disappear when you close this window.</p>
    <div class="prompts">${prompts.map((text) => `<button type="button">${text} ${icon("arrow", 15)}</button>`).join("")}</div>
    <div class="ask-field"><input aria-label="Question" placeholder="Ask about this domain…" maxlength="240" autocomplete="off" spellcheck="false" required>
    <button type="submit" class="primary">Ask</button></div>
    <div class="response" role="status" aria-atomic="true"></div>
    </div>`,
  )
  const form = dialog.querySelector("form")
  const input = form.querySelector("input")
  const output = form.querySelector(".response")
  const submit = form.querySelector('[type="submit"]')
  for (const button of form.querySelectorAll(".prompts button")) {
    button.addEventListener("click", () => {
      if (submit.disabled) return
      input.value = button.textContent.trim()
      form.requestSubmit()
    })
  }
  input.focus()
  form.addEventListener("submit", async (event) => {
    event.preventDefault()
    const question = input.value.trim()
    if (!question || submit.disabled) return
    submit.disabled = true
    input.readOnly = true
    output.textContent = "Checking…"
    try {
      for await (const part of streamAnswer(question, { domain, aliases, api })) {
        if (!form.isConnected || !dialog.open) return
        if (part.type === "data-status") output.textContent = part.data
        if (part.type !== "data-answer") continue
        const { page, text } = part.data
        output.textContent = text
        const link = document.createElement("a")
        link.href = "#" + page
        link.textContent = "Open " + pages[page].label
        link.addEventListener("click", () => dialog.close())
        output.append(link)
      }
    } catch {
      output.textContent = "Couldn’t show an answer. Try again or open the guide."
    } finally {
      submit.disabled = false
      input.readOnly = false
    }
  })
}
