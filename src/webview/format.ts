// Text and date formatting shared by every panel. Pure: no DOM, no vscode.
import { dayKey } from "./model"

export const MIN = 60_000
export const HOUR = 60 * MIN
export const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
export const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

export const pad2 = (n: number): string => String(n).padStart(2, "0")

// A "YYYY-MM-DD" key as a local date. new Date("YYYY-MM-DD") parses as UTC,
// which is the previous day everywhere west of Greenwich.
export function fromKey(key: string): Date {
  const [y, m, d] = key.split("-").map(Number)
  return new Date(y, m - 1, d)
}

export function addDaysKey(key: string, n: number): string {
  const d = fromKey(key)
  d.setDate(d.getDate() + n)
  return dayKey(d)
}

// Whole days from a to b, counted on UTC midnights so a 23- or 25-hour DST day is still one day.
export function dayDiff(a: string, b: string): number {
  const utc = (k: string) => {
    const [y, m, d] = k.split("-").map(Number)
    return Date.UTC(y, m - 1, d)
  }
  return Math.round((utc(b) - utc(a)) / 86_400_000)
}

// 0m, <1m, 45m, 1h05m, 3h40m
export function fmt(ms: number): string {
  if (ms <= 0) return "0m"
  const m = Math.round(ms / MIN)
  if (m === 0) return "<1m"
  return m >= 60 ? `${Math.floor(m / 60)}h${pad2(m % 60)}m` : `${m}m`
}

// Past ten hours the minutes are noise.
export const hours = (ms: number): string => (ms >= 10 * HOUR ? `${Math.round(ms / HOUR)}h` : fmt(ms))

// The page's clock format, from the settings message (rabbithole.clockFormat,
// "auto" resolved on the host). Module state, like a locale: every time of day
// on the page follows it, and the page redraws when it changes.
let twelve = false
export const setClock12 = (h12: boolean): void => { twelve = h12 }
export const clock12 = (): boolean => twelve

// 0–23 as a 12-hour hour: 0 and 12 are both 12.
export const hour12 = (h: number): number => (h % 12 === 0 ? 12 : h % 12)
export const meridiem = (h: number): "am" | "pm" => (h % 24 < 12 ? "am" : "pm")

function hm(h: number, m: number, h12: boolean): string {
  return h12 ? `${hour12(h)}:${pad2(m)} ${meridiem(h)}` : `${pad2(h)}:${pad2(m)}`
}

// Minutes since midnight as 07:05 or 7:05 am, rounded first so 59.6 is 01:00,
// never 00:60. The end of the day, 1440, is 24:00, or 12:00 am.
export function hhmm(minutes: number, h12 = twelve): string {
  const m = Math.round(minutes)
  const h = Math.floor(m / 60)
  return h12 ? hm(h % 24, m % 60, true) : hm(h, m % 60, false)
}

export function clock(unixMs: number, h12 = twelve): string {
  const d = new Date(unixMs)
  return hm(d.getHours(), d.getMinutes(), h12)
}

// "8:41–9:58 am": in 12-hour a span names am/pm once when both ends share it,
// so it stays close to the 24-hour width. sameHalf: same day, same am/pm.
function span(a: string, b: string, sameHalf: boolean, h12: boolean): string {
  return h12 && sameHalf ? `${a.slice(0, -3)}–${b}` : `${a}–${b}`
}

export function clockSpan(fromMs: number, toMs: number, h12 = twelve): string {
  const a = new Date(fromMs)
  const b = new Date(toMs)
  const same = a.toDateString() === b.toDateString() && meridiem(a.getHours()) === meridiem(b.getHours())
  return span(clock(fromMs, h12), clock(toMs, h12), same, h12)
}

// minutes since midnight; the end of the day (1440) is the next day's 12 am
export function hhmmSpan(fromMin: number, toMin: number, h12 = twelve): string {
  const half = (m: number) => Math.floor(Math.round(m) / 720)
  return span(hhmm(fromMin, h12), hhmm(toMin, h12), half(fromMin) === half(toMin), h12)
}

export function dstr(key: string): string {
  const d = fromKey(key)
  return `${WD[d.getDay()]} ${d.getDate()} ${MON[d.getMonth()]}`
}

// The lines card's title: what the header totals cover, and what each row is.
// A single day's card lists the seven days ending on it.
export function linesWhen(mode: "day" | "days" | "weeks", n: number, to: string, isToday: boolean): string {
  if (mode === "day") return isToday ? "today, and the past week" : `${dstr(to)}, and the week before`
  return `${n} days, by ${mode === "days" ? "day" : "week"}`
}

export function shortDate(key: string): string {
  const d = fromKey(key)
  return `${d.getDate()} ${MON[d.getMonth()]}`
}

export const weekday = (key: string): string => WD[fromKey(key).getDay()]
export const signed = (n: number): string => (n >= 0 ? `+${n}` : `−${Math.abs(n)}`)
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`
export const pct = (part: number, whole: number): number => (whole > 0 ? Math.round(part / whole * 100) : 0)

export function ago(then: number | undefined, now: number): string {
  if (then === undefined) return "never"
  const m = Math.floor((now - then) / MIN)
  if (m < 1) return "just now"
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ago`
  return `${plural(Math.floor(h / 24), "day")} ago`
}

// A recorded (absolute) file path as git would show it: relative to the project
// when it is inside it, otherwise its last three segments.
export function splitPath(path: string, root: string | undefined): { dir: string; name: string } {
  const p = path.replace(/\\/g, "/")
  const r = (root ?? "").replace(/\\/g, "/").replace(/\/+$/, "")
  const rel = r && p.toLowerCase().startsWith(r.toLowerCase() + "/")
    ? p.slice(r.length + 1)
    : p.split("/").filter(Boolean).slice(-3).join("/")
  const i = rel.lastIndexOf("/")
  return i < 0 ? { dir: "", name: rel } : { dir: rel.slice(0, i + 1), name: rel.slice(i + 1) }
}
