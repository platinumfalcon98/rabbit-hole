// Draws every share card variant (and, from Task 6, offers every report) from
// fixture data, for a visual check against docs/design/mockups/exports.html.
import { Span, exportData } from "../../src/webview/exportModel"
import { reportPdf } from "../../src/webview/reportPdf"
import { cardFontsReady, drawCard } from "../../src/webview/shareCard"
import { setClock12 } from "../../src/webview/format"
import { crowdedWorld, sampleWorld, world } from "../helpers/exportFixtures"

const sample = sampleWorld()
const empty = world({}, { ids: ["alpha"] })
const crowded = crowdedWorld()   // more languages than six colours: textured marks
export const CASES: [string, { year: any; range: any }, string, Span][] = [
  ["today, all projects", sample, "all", "today"],
  ["today, rabbit-hole", sample, "rabbit-hole", "today"],
  ["7d, all projects", sample, "all", "7d"],
  ["30d, rabbithole-cli", sample, "rabbithole-cli", "30d"],
  ["today, empty install", empty, "all", "today"],
  ["30d, empty install", empty, "all", "30d"],
  ["today, many languages", crowded, "all", "today"],
  ["7d, many languages", crowded, "all", "7d"],
]

async function main(): Promise<void> {
  // ?h12: times on the cards and reports in 12-hour
  setClock12(location.search.includes("h12"))
  await cardFontsReady()
  const host = document.getElementById("cards")!
  for (const [label, w, sel, span] of CASES) {
    if (span === "90d") continue
    const fig = document.createElement("figure")
    const canvas = document.createElement("canvas")
    drawCard(canvas, exportData(w.range, w.year, sel, span, Date.now()))
    const cap = document.createElement("figcaption")
    cap.textContent = label
    fig.append(canvas, cap)
    host.append(fig)
  }
  const reports = document.getElementById("reports")!
  for (const [label, w, sel] of CASES) {
    for (const span of ["today", "7d", "30d", "90d"] as Span[]) {
      const b = document.createElement("button")
      b.textContent = `report: ${label.split(",")[1].trim()}, ${span}`
      b.onclick = () => {
        const blob = new Blob([reportPdf(exportData(w.range, w.year, sel, span, Date.now()))], { type: "application/pdf" })
        window.open(URL.createObjectURL(blob))
      }
      reports.append(b)
    }
  }
}
void main()
