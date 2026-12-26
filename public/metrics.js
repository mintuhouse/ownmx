import { esc } from "./ui.js"

export function metric(label, count, key = "") {
  return `<div><dt data-event="${esc(key)}">${esc(label)}</dt><dd>${esc(count.toLocaleString())}</dd></div>`
}

const shortDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" })

// Chart.js maintains an instance registry and resize observers. Release both
// when navigation, sign-out, a domain switch or Refresh replaces this view.
class ReportChart extends HTMLElement {
  disconnectedCallback() {
    this.chart?.destroy()
  }
}
customElements.define("report-chart", ReportChart)

export async function drawChart(content, daily) {
  const plot = content.querySelector("report-chart")
  try {
    await import("./vendor/chart.umd.min.js")
    if (!plot.isConnected) return
    const style = getComputedStyle(plot)
    const color = (name) => style.getPropertyValue(name).trim()
    plot.chart = new window.Chart(plot.querySelector("canvas"), {
      type: "bar",
      data: {
        labels: daily.map((day) => shortDate.format(new Date(day.date))),
        datasets: [
          {
            label: "Passed",
            data: daily.map((day) => day.passed),
            backgroundColor: color("--blue"),
          },
          {
            label: "Failed",
            data: daily.map((day) => day.failed),
            backgroundColor: color("--failure"),
          },
        ],
      },
      options: {
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        datasets: { bar: { maxBarThickness: 48, borderRadius: 3 } },
        plugins: { legend: { display: false }, tooltip: { padding: 10, boxPadding: 5 } },
        scales: {
          x: {
            stacked: true,
            grid: { display: false },
            ticks: { maxRotation: 0, autoSkipPadding: 14 },
          },
          y: {
            stacked: true,
            beginAtZero: true,
            border: { display: false },
            grid: { color: color("--line") },
            ticks: { precision: 0, maxTicksLimit: 5 },
          },
        },
      },
    })
  } catch {
    if (!plot.isConnected) return
    plot.nextElementSibling.open = true
    plot.remove()
  }
}

export function alignmentOverview(daily, reportCount) {
  const passed = daily.reduce((sum, day) => sum + day.passed, 0)
  const failed = daily.reduce((sum, day) => sum + day.failed, 0)
  return `<section class="table alignment" aria-label="DMARC summary">
    <dl class="metrics">
      ${metric("Messages", passed + failed)}
      ${metric("DMARC passed", passed, "passed")}
      ${metric("DMARC failed", failed, "failed")}
      ${metric("Reports", reportCount)}
    </dl>
    <figure>
      <figcaption>Messages by report arrival <span>Report days only · UTC</span></figcaption>
      <report-chart><canvas role="img" aria-label="Daily DMARC results. Expand Daily counts for the values."></canvas></report-chart>
      <details><summary>Daily counts</summary>
        <table><thead><tr><th>Received (UTC)</th><th>Passed</th><th>Failed</th></tr></thead>
        <tbody>${daily
          .map(
            (day) =>
              `<tr><th scope="row">${esc(day.date)}</th><td>${day.passed.toLocaleString()}</td><td>${day.failed.toLocaleString()}</td></tr>`,
          )
          .join("")}</tbody>
        </table>
      </details>
    </figure></section>`
}
