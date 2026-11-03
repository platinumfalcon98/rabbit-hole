import { afterEach, beforeEach, describe, it } from "node:test"
import * as assert from "node:assert"
// @ts-ignore — esbuild alias to src/tracker/activityTracker.ts
import { ActivityTracker } from "tracker"

// The machine sleeps (lid shut, battery critical) with a session active. Timers
// don't run while it is suspended, so the first thing to run after wake — the
// 10 s tick, a late idle timer, a focus event — sees Date.now() jump by hours.
// Found 2026-11-03: 14:53 → 08:54 the next day recorded as one active interval,
// 9.4 h credited to the first day and 8.9 h to the second.

const MIN = 60_000
const IDLE = 60 * MIN // the vscodeWindow stub's idleThresholdMinutes
const realNow = Date.now
let now = 0

interface Calls {
  appended: any[]
  appendedTo: [any, string][]
  dayFor: [string, number, string][]
  day: [string, number][]
}
let calls: Calls

const storage: any = {
  updateLanguageTime: (l: string, ms: number) => calls.day.push([l, ms]),
  updateLanguageTimeForDate: (l: string, ms: number, d: string) => calls.dayFor.push([l, ms, d]),
  appendSession: (s: any) => calls.appended.push(structuredClone(s)),
  appendSessionToDate: (s: any, d: string) => calls.appendedTo.push([structuredClone(s), d]),
}

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo, d, h, mi).getTime()

// A focused tracker mid-session, last active at `lastActive` (idle timer armed then).
function activeSince(startedAt: number, lastActive: number): any {
  const t: any = new ActivityTracker({ subscriptions: [] } as any, storage)
  t.currentProjectId = "alpha"
  t.isWindowFocused = true
  t.currentSession = { id: "s1", startTime: startedAt, endTime: null, duration: 0, activeTime: 0 }
  t.isPaused = false
  t.activeIntervalStart = startedAt
  t.activeTimeAccumulated = 0
  t.languageCurrent = "go"
  t.languageIntervalStart = startedAt
  t.span.engage(lastActive)
  now = lastActive
  t.resetIdleTimer()
  return t
}

const done = (t: any) => { t.clearIdleTimer(); t.clearExpiryTimer() }
const written = () => [
  ...calls.appended.map(s => [s, "today"] as [any, string]),
  ...calls.appendedTo,
]
// Active ms written per date, last write of each session wins (writes are upserts by id).
function activeByDate(): Record<string, number> {
  const last = new Map<string, [any, string]>()
  for (const [s, d] of written()) last.set(`${s.id}@${d}`, [s, d])
  const out: Record<string, number> = {}
  for (const [s, d] of last.values()) out[d] = (out[d] ?? 0) + s.activeTime
  return out
}

beforeEach(() => {
  calls = { appended: [], appendedTo: [], dayFor: [], day: [] }
  Date.now = () => now
})
afterEach(() => { Date.now = realNow })

describe("sleep with an active session", () => {
  it("the first tick after waking the next day credits only up to the idle deadline", () => {
    const start = at(2026, 10, 2, 14, 42)
    const t = activeSince(start, at(2026, 10, 2, 14, 53))
    now = at(2026, 10, 3, 8, 54)          // wake
    t.saveCheckpoint()
    done(t)
    const byDate = activeByDate()
    assert.strictEqual(byDate["2026-11-02"], 11 * MIN + IDLE)
    assert.strictEqual(byDate["today"] ?? 0, 0)
    assert.strictEqual(t.isPaused, true)
    const lang = calls.dayFor.filter(([, , d]) => d === "2026-11-02").reduce((s, [, ms]) => s + ms, 0)
    assert.strictEqual(lang + calls.day.reduce((s, [, ms]) => s + ms, 0), 11 * MIN + IDLE)
    assert.ok(calls.day.every(([, ms]) => ms === 0))
  })

  it("a focus event on waking opens a fresh session; yesterday's ends at its expiry", () => {
    const start = at(2026, 10, 2, 14, 42)
    const t = activeSince(start, at(2026, 10, 2, 14, 53))
    now = at(2026, 10, 3, 8, 54)
    t.onActivity()                       // window regains focus
    now += 2 * MIN
    t.saveCheckpoint()
    done(t)
    const byDate = activeByDate()
    assert.strictEqual(byDate["2026-11-02"], 11 * MIN + IDLE)
    assert.strictEqual(byDate["today"], 2 * MIN)
    const old = written().filter(([s]) => s.id === "s1").map(([s]) => s)
    assert.strictEqual(old[old.length - 1].endTime, at(2026, 10, 2, 14, 53) + IDLE + 60 * MIN)
    assert.notStrictEqual(t.currentSession.id, "s1")
    assert.strictEqual(t.currentSession.startTime, at(2026, 10, 3, 8, 54))
  })

  it("an idle timer firing late after a same-day sleep pauses at the deadline", () => {
    const start = at(2026, 10, 3, 10, 0)
    const t = activeSince(start, at(2026, 10, 3, 10, 20))
    now = at(2026, 10, 3, 12, 0)         // asleep past the deadline, then the overdue timer runs
    t.pauseSession()
    done(t)
    assert.strictEqual(t.currentSession.activeTime, 20 * MIN + IDLE)
    assert.deepStrictEqual(t.currentSession.intervals, [[start, at(2026, 10, 3, 10, 20) + IDLE]])
  })

  it("an editor switch on waking does not credit the gap to the old language", () => {
    const t = activeSince(at(2026, 10, 3, 10, 0), at(2026, 10, 3, 10, 0))
    t.resolveProjectForUri = () => "alpha"
    now = at(2026, 10, 3, 12, 0)
    const uri = { scheme: "file", fsPath: "/r/a.md", path: "/r/a.md", toString: () => "file:///r/a.md" }
    t.onEditorChange({ document: { uri, languageId: "markdown" } })
    now += 2 * MIN
    t.span.engage(now)
    t.saveCheckpoint()
    done(t)
    const sum = (l: string) => calls.day.filter(([x]) => x === l).reduce((s, [, ms]) => s + ms, 0)
    assert.strictEqual(sum("go"), IDLE)
    assert.strictEqual(sum("markdown"), 2 * MIN) // the resume credits the editor now in front
  })

  it("closing VS Code after waking ends the session at the deadline, not now", () => {
    const t = activeSince(at(2026, 10, 3, 10, 0), at(2026, 10, 3, 10, 10))
    now = at(2026, 10, 3, 13, 0)
    t.endSession()
    const last = calls.appended[calls.appended.length - 1]
    assert.strictEqual(last.activeTime, 10 * MIN + IDLE)
    assert.strictEqual(last.endTime, at(2026, 10, 3, 10, 10) + IDLE + 60 * MIN)
  })
})

describe("sleep with a paused session", () => {
  it("activity after more than the expiry starts a new session instead of resuming", () => {
    const t = activeSince(at(2026, 10, 2, 20, 0), at(2026, 10, 2, 20, 30))
    now = at(2026, 10, 2, 20, 31)
    t.isWindowFocused = false
    t.pauseSession()                     // blur, then the lid shuts
    t.isWindowFocused = true
    now = at(2026, 10, 3, 9, 0)
    t.onActivity()
    done(t)
    const old = written().filter(([s]) => s.id === "s1").map(([s, d]) => [s, d])
    const [last, date] = old[old.length - 1]
    assert.strictEqual(date, "2026-11-02")
    assert.strictEqual(last.endTime, at(2026, 10, 2, 21, 31))
    assert.strictEqual(last.activeTime, 31 * MIN)
    assert.strictEqual(t.currentSession.startTime, now)
  })
})

describe("awake: unchanged", () => {
  it("an idle timer on time pauses at now", () => {
    const start = at(2026, 10, 3, 10, 0)
    const t = activeSince(start, at(2026, 10, 3, 10, 20))
    now = at(2026, 10, 3, 10, 25)
    t.pauseSession()
    done(t)
    assert.strictEqual(t.currentSession.activeTime, 25 * MIN)
  })

  it("a checkpoint before the deadline credits up to now", () => {
    const start = at(2026, 10, 3, 10, 0)
    const t = activeSince(start, at(2026, 10, 3, 10, 20))
    now = at(2026, 10, 3, 10, 23)
    t.saveCheckpoint()
    done(t)
    assert.strictEqual(calls.appended[0].activeTime, 23 * MIN)
    assert.strictEqual(t.isPaused, false)
  })

  it("a paused session resumed within the expiry continues", () => {
    const t = activeSince(at(2026, 10, 3, 10, 0), at(2026, 10, 3, 10, 0))
    now = at(2026, 10, 3, 10, 5)
    t.pauseSession()
    now = at(2026, 10, 3, 10, 50)
    t.onActivity()
    done(t)
    assert.strictEqual(t.currentSession.id, "s1")
    assert.strictEqual(t.isPaused, false)
  })
})
