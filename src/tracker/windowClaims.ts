// Which VS Code window counts a folder's lines. Pure node — no vscode import —
// so it is tested directly.
//
// Every window runs its own tracker, and a window now also watches the
// repository's linked worktrees outside its workspace. Two windows can then see
// the same file: the main checkout's window watching `../repo-feature`, and a
// second window opened on `../repo-feature` itself (or on another worktree of
// the same repo, which watches it too). Both would credit the same edit to the
// shared globalState. So each window publishes a claim, one file per
// workspace (the same key as its ledger snapshot, so a reload rewrites it):
//
//   - a folder open in a live window is that window's; nobody else credits it
//   - a watched worktree is credited by the live window that started watching
//     earliest; the others absorb its changes so their ledgers stay current
//   - a root another window counted today answers "unknown" for the morning:
//     comparing its files against midnight would credit what that window
//     already credited, so only changes this window sees itself count

import * as fs from "fs"
import * as path from "path"
import { hashLine } from "./lineLedger"
import { isUnder, normalizePath } from "./pathRules"

export interface Claim {
  key: string
  pid: number
  day: string
  since: number      // when this window started; the earliest live watcher wins
  closed: boolean    // stopped cleanly — kept until the day ends for `sharedToday`
  folders: string[]  // normalised workspace folders
  watched: string[]  // normalised linked worktrees it watches
}

const READ_CACHE_MS = 2_000

export function claimKey(workspaceFolders: string[]): string {
  return hashLine([...workspaceFolders].sort().join("|")).toString(16)
}

// A pid can be reused after a crash, but a claim is only consulted the same day.
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM" // exists, not ours to signal
  }
}

const overlaps = (a: string, b: string) => a === b || isUnder(a, b) || isUnder(b, a)
const covers = (root: string, p: string) => root === p || isUnder(p, root)

export function isLive(c: Claim, alive: (pid: number) => boolean = pidAlive): boolean {
  return !c.closed && alive(c.pid)
}

// Should this window credit a change under the watched worktree `root`?
export function ownsWatched(rootRaw: string, me: { key: string; since: number }, others: Claim[], alive = pidAlive): boolean {
  const root = normalizePath(rootRaw)
  for (const o of others) {
    if (!isLive(o, alive)) continue
    if (o.folders.some(f => overlaps(f, root))) return false
    if (o.watched.includes(root) && (o.since < me.since || (o.since === me.since && o.key < me.key))) return false
  }
  return true
}

// Did another window count anything under this path today?
export function sharedToday(p: string, day: string, others: Claim[]): boolean {
  const key = normalizePath(p)
  return others.some(o => o.day === day && [...o.folders, ...o.watched].some(r => covers(r, key)))
}

export class WindowClaims {
  private readonly file: string
  private cache: { at: number; claims: Claim[] } | null = null

  constructor(private dir: string, readonly key: string, readonly since: number = Date.now()) {
    this.file = path.join(dir, `${key}.json`)
  }

  // Best-effort and synchronous, like the ledger snapshot: it also runs from stop().
  publish(day: string, folders: string[], watched: string[], closed = false): void {
    const claim: Claim = {
      key: this.key, pid: process.pid, day, since: this.since, closed,
      folders: folders.map(f => normalizePath(f)), watched: watched.map(w => normalizePath(w)),
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(claim))
      fs.renameSync(tmp, this.file)
    } catch {
      // best-effort: with no claim, other windows simply do not defer to this one
    }
  }

  // Other windows' claims for `day`, re-read at most every 2 s (measures call this).
  others(day: string, now = Date.now()): Claim[] {
    if (!this.cache || now - this.cache.at > READ_CACHE_MS) this.cache = { at: now, claims: this.read() }
    return this.cache.claims.filter(c => c.day === day)
  }

  // Claims from earlier days mean nothing; their windows' files are gone.
  prune(day: string): void {
    for (const c of this.read()) {
      if (c.day < day && c.key !== this.key) {
        try { fs.rmSync(path.join(this.dir, `${c.key}.json`), { force: true }) } catch { /* best-effort */ }
      }
    }
  }

  private read(): Claim[] {
    let names: string[]
    try { names = fs.readdirSync(this.dir) } catch { return [] }
    const out: Claim[] = []
    for (const name of names) {
      if (!name.endsWith(".json") || name === `${this.key}.json`) continue
      try {
        const c = JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")) as Claim
        if (typeof c.key === "string" && typeof c.pid === "number" && typeof c.day === "string" &&
            typeof c.since === "number" && Array.isArray(c.folders) && Array.isArray(c.watched)) out.push(c)
      } catch {
        // a claim being replaced, or corrupt: ignore it
      }
    }
    return out
  }
}
