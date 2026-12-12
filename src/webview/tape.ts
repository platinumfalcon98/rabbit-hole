// The day tape: block glyphs across the day, one cell per few minutes, coloured
// by the cell's main language. For a range it is the average active day.
import type { ActivitySession } from "../shared/types"
import { $, el, onWidth } from "./dom"
import { clock12, fmt, hhmm, hhmmSpan } from "./format"
import { TAPE_GLYPHS, meridiemBands, tapeCellCount, tapeKey, tapeMaxCells, tapeTicks, tickStep } from "./layout"
import { TapeCell, tapeCells, tapeWindow } from "./model"
import { bindTip, tipLine, tipSub } from "./tooltip"

export interface TapeSource {
  sessions: ActivitySession[]   // what is drawn (narrowed to the focus)
  base: ActivitySession[]       // the unfocused sessions: they set the window and, for averages, the scale
  perDays: number               // 1 = a single day; more = the average active day of a range
  now: number
  color: (c: TapeCell) => string | null
  label: (c: TapeCell) => string | null
}

let src: TapeSource | null = null
let drawnFor = ""

export function setTape(next: TapeSource): void {
  src = next
  drawnFor = ""
  drawTape()
}

// The width of one character in the tick row's font (monospace).
function charPx(row: HTMLElement): number {
  const probe = el("span", null, "0".repeat(10))
  probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre"
  row.append(probe)
  const w = probe.getBoundingClientRect().width / 10
  probe.remove()
  return w || 6.5
}

// Redraws only when the cell budget or the tick spacing changes; between those
// the glyphs scale with the container (style.css).
function drawTape(): void {
  const width = $("tape-wrap").clientWidth
  if (!src || !width) return
  const maxCells = tapeMaxCells(width)
  const s = src
  const first = tapeWindow(s.base, 1, s.now)
  const row = $("ticks")
  // 12-hour draws the am/pm band, so its labels are bare numbers no wider than 24-hour's
  const h12 = clock12()
  const step = tickStep(Math.round((first.endMin - first.startMin) / 60), row.clientWidth || width, charPx(row), false)
  const drawKey = `${maxCells}:${step}:${h12}`
  if (drawKey === drawnFor) return
  drawnFor = drawKey
  const win = tapeWindow(s.base, tapeCellCount(first.endMin - first.startMin, maxCells), s.now)
  const average = s.perDays > 1
  const cells = tapeCells(s.sessions, win, s.now, { perDays: s.perDays, base: s.base })
  const tape = $("tape")
  tape.style.setProperty("--cells", String(win.cells))
  tape.setAttribute("aria-label", `Active time across the day in ${win.cellMin}-minute blocks, ${hhmmSpan(win.startMin, win.endMin).replace("–", " to ")}`)
  tape.replaceChildren(...cells.map(c => {
    const span = el("span", c.level ? null : "off", TAPE_GLYPHS[c.level])
    const color = c.level ? s.color(c) : null
    if (color) span.style.color = color
    const what = s.label(c)
    bindTip(span, () => (c.level
      ? [tipLine(`${fmt(c.ms)} active`, average ? `of ${win.cellMin}m, average day` : `of ${win.cellMin}m`), tipSub(hhmm(c.startMin) + (what ? ` · mostly ${what}` : ""))]
      : [tipSub(`${hhmm(c.startMin)} · idle`)]))
    return span
  }))
  const ticks = tapeTicks(win, maxCells, h12, step, true)
  row.style.gridTemplateColumns = `repeat(${ticks.length}, minmax(0, 1fr))`
  row.replaceChildren(...ticks.map(t => el("span", null, t)))
  drawBand(h12 ? meridiemBands(win) : [], ticks.length)
  const key = document.getElementById("tape-key")
  if (key) key.textContent = tapeKey(win, average)
}

// A thin strip under the hour labels, dim for am and a step brighter for pm,
// each half named once. Only in 12-hour: in 24-hour "14" already says afternoon.
function drawBand(bands: ReturnType<typeof meridiemBands>, cols: number): void {
  const band = document.getElementById("ampm")
  if (!band) return
  band.hidden = bands.length === 0
  band.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`
  band.replaceChildren(...bands.map(b => {
    const seg = el("div", b.half)
    seg.append(el("i"), el("span", null, b.half))
    seg.style.gridColumn = `${b.from + 1} / span ${b.span}`
    return seg
  }))
}

export function initTape(): void {
  onWidth($("tape-wrap"), drawTape)
  // tick spacing is measured in the font; a draw before Martian Mono loaded measured a fallback
  void document.fonts?.ready.then(() => { drawnFor = ""; drawTape() })
}
