// How times of day are written: 12- or 24-hour. Pure — no vscode, no node —
// so the webview, the host and the tests all share it. Reading the system's
// own setting (child processes) lives in src/dashboard/systemClock.ts.
import type { ClockFormat } from "./types"

export const CLOCK_FORMATS: readonly ClockFormat[] = ["auto", "12h", "24h"]

export const resolveH12 = (format: ClockFormat, systemH12: boolean): boolean =>
  format === "auto" ? systemH12 : format === "12h"

// Windows' short-time pattern (Region → Short time): H is the 24-hour hour,
// h the 12-hour one. Text in single quotes is literal ("HH'h'mm").
export function windowsIs12h(pattern: string): boolean | null {
  const bare = pattern.replace(/'[^']*'?/g, "")
  if (bare.includes("H")) return false
  if (bare.includes("h")) return true
  return null
}

// One value out of `reg query <key> /v <name>`: "    name    REG_SZ    value".
export function regValue(out: string, name: string): string | null {
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\S+)\s+REG_\w+\s+(.*?)\s*$/.exec(line)
    if (m && m[1] === name) return m[2]
  }
  return null
}

// macOS: System Settings → Date & Time → 24-hour time writes one of these two
// global preferences ("1" when set); with neither, the region decides.
export function macIs12h(force24: string | null, force12: string | null): boolean | null {
  if (force12?.trim() === "1") return true
  if (force24?.trim() === "1") return false
  return null
}

// GNOME: `gsettings get org.gnome.desktop.interface clock-format` prints '12h' or '24h'.
export function gnomeIs12h(out: string): boolean | null {
  const v = out.trim()
  if (v === "'12h'") return true
  if (v === "'24h'") return false
  return null
}

// The locale that decides time formatting on Linux, as a BCP 47 tag:
// "en_GB.UTF-8" → "en-GB". C and POSIX name no convention.
export function posixLocale(env: Record<string, string | undefined>): string | undefined {
  const raw = env.LC_ALL || env.LC_TIME || env.LANG
  if (!raw) return undefined
  const name = raw.split(/[.@]/)[0]
  if (!name || name === "C" || name === "POSIX") return undefined
  return name.replace(/_/g, "-")
}

// A locale's own convention; an unknown tag falls back to the runtime's default locale.
export function localeIs12h(locale: string | undefined): boolean {
  const cycle = (tag: string | undefined): string | undefined =>
    (new Intl.DateTimeFormat(tag, { hour: "numeric" }).resolvedOptions() as { hourCycle?: string }).hourCycle
  let c: string | undefined
  try { c = cycle(locale) } catch { c = cycle(undefined) }
  return c === "h11" || c === "h12"
}
