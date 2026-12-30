// Use the IDs that Pages rendered, including any suffixes for repeated headings.
const main = document.querySelector("#main")
const sections = main.querySelectorAll("h2[id]")
if (sections.length > 2) {
  const contents = document.createElement("details")
  contents.className = "sections"
  const summary = document.createElement("summary")
  summary.textContent = "On this page"
  const links = document.createElement("div")
  for (const heading of sections) {
    const link = document.createElement("a")
    heading.tabIndex = -1
    link.href = "#" + encodeURIComponent(heading.id)
    link.textContent = heading.textContent
    links.append(link)
  }
  contents.append(summary, links)
  main.querySelector("h1").after(contents)
}

const labels = { sh: "Shell", json: "JSON", toml: "TOML" }
for (const [index, code] of main.querySelectorAll("pre > code").entries()) {
  const language = Object.keys(labels).find((key) => code.closest(".language-" + key))
  if (!language) continue
  // Exclude the code fence's trailing newline from the clipboard.
  const text = code.textContent.trimEnd()
  const lines = text.split("\n").length
  const bar = document.createElement("div")
  bar.className = "example"
  const label = document.createElement("span")
  label.textContent = labels[language] + (lines > 1 ? " · " + lines + " lines" : "")
  const button = document.createElement("button")
  button.type = "button"
  const action = navigator.clipboard ? "Copy" : "Select"
  button.textContent = action
  button.setAttribute("aria-label", action + " " + labels[language] + " example " + (index + 1))
  const status = document.createElement("span")
  status.setAttribute("role", "status")
  let timer
  button.addEventListener("click", async () => {
    clearTimeout(timer)
    try {
      await navigator.clipboard.writeText(text)
      status.textContent = "Copied"
    } catch {
      // The highlighter may put the trailing newline inside a nested span.
      code.textContent = text
      const selection = window.getSelection()
      selection?.selectAllChildren(code)
      status.textContent = selection?.toString() === text ? "Selected" : "Copy manually"
    }
    timer = setTimeout(() => {
      status.textContent = ""
    }, 2500)
  })
  bar.append(label, status, button)
  code.parentElement.before(bar)
}
