// A stand-in for VS Code's webview API that answers the sidebar from fixture data.
import { MIN, crowdedWorld, sampleWorld, todayLogs } from "../helpers/exportFixtures"
import { consistent } from "./showcase"

// ?many: more projects than the palette has colours
const w = location.search.includes("many") ? crowdedWorld() : consistent(sampleWorld())
const settings = {
  type: "settings", dailyTargetMs: 20 * MIN, dailyTargetMinutes: 20, idleThresholdMinutes: 5, storagePath: "/harness",
  crt: { mask: "slot", pitch: "fine", strength: 23, vignette: 35, effects: ["scanlines", "bloom"] },
  // ?clock=12h|24h|auto (default auto); "system" is 12-hour here
  clockFormat: new URLSearchParams(location.search).get("clock") ?? "auto",
  systemH12: true,
}
const send = (m: unknown) => setTimeout(() => window.postMessage(m, "*"), 30)

;(window as any).acquireVsCodeApi = () => ({
  postMessage: (m: any) => {
    console.log("[harness] sidebar →", m.type)
    if (m.type === "ready") {
      send(settings)
      send({ type: "mini", year: w.year, logs: todayLogs(w) })
    }
  },
})
