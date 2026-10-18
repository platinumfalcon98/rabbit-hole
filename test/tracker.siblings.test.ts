// Linked worktrees outside the workspace — the 2026-10-18 report: agents worked
// all day in `../nxt-admin-*` checkouts made with `git worktree add`, the
// window had only the main checkout open, and the work reached main through
// `git pull`, which is suppressed. So nothing of it was counted.
import { after, before, describe, it } from "node:test"
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
// @ts-ignore — esbuild alias to src/tracker/activityTracker.ts
import { ActivityTracker } from "tracker"
// @ts-ignore — esbuild alias to src/tracker/windowClaims.ts
import { WindowClaims } from "claims"
import { TempRepo, yesterdayNoon } from "./helpers/gitRepo"

const v = vscode as any
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const DEBOUNCE_WAIT = 2400
const cleanups: (() => void)[] = []
after(() => cleanups.forEach(f => f()))

function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

function harness(repoDir: string) {
  const calls: { path: string; added: number; deleted: number }[] = []
  const storage: any = {
    registerProject: () => {}, setCurrentProject: () => {}, closeStaleSessions: () => {},
    appendSession: () => {}, appendSessionToDate: () => {}, updateLanguageTime: () => {}, updateLanguageTimeForDate: () => {},
    appendFileActivity: (f: any) => calls.push({ path: f.path, added: f.linesAdded, deleted: f.linesDeleted }),
  }
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "rabbithole-sib-"))
  cleanups.push(() => fs.rmSync(storageDir, { recursive: true, force: true }))
  v.__useDisk(repoDir)
  const make = () => {
    const t = new ActivityTracker({ subscriptions: [], globalStorageUri: { fsPath: storageDir } } as any, storage)
    t.start()
    return t
  }
  const total = (p: string) => calls.filter(c => c.path === p).reduce((s, c) => ({ added: s.added + c.added, deleted: s.deleted + c.deleted }), { added: 0, deleted: 0 })
  return { calls, make, total, storageDir }
}

// A repo with a.ts committed yesterday, and a sibling directory for a worktree.
function newRepo() {
  const r = new TempRepo()
  const sibling = r.dir + "-feat"
  cleanups.push(() => { r.cleanup(); fs.rmSync(sibling, { recursive: true, force: true }) })
  r.write("a.ts", "1\n2\n3\n")
  r.commitAll("y", yesterdayNoon())
  return { r, sibling }
}
const edit = async (p: string, content: string) => { fs.writeFileSync(p, content); v.__fireChange(p); await sleep(DEBOUNCE_WAIT) }

describe("an agent editing a sibling worktree", () => {
  const { r, sibling } = newRepo()
  let h: ReturnType<typeof harness>
  let mainAfterPull = { added: 0, deleted: 0 }
  before(async () => {
    r.git(["worktree", "add", "-q", "-b", "feat", sibling], yesterdayNoon())
    h = harness(r.dir)
    const t: any = h.make()
    await t.dayDone
    await edit(path.join(sibling, "a.ts"), "1\nTWO\n3\n4\n")
    // The work lands in main the way it did that day: committed there, then
    // fast-forwarded into the main checkout (HEAD moves: suppressed).
    r.git(["-C", sibling, "commit", "-q", "-am", "feat"], Date.now())
    r.git(["merge", "-q", "--ff-only", "feat"], Date.now())
    v.__fireChange(path.join(r.dir, ".git", "HEAD"))
    await edit(r.path("a.ts"), fs.readFileSync(r.path("a.ts"), "utf8"))
    mainAfterPull = h.total(r.path("a.ts"))
    t.stop()
  })
  it("is credited to the main checkout's file, against the worktree's morning content", () =>
    assert.deepStrictEqual(mainAfterPull, { added: 2, deleted: 1 }))
  it("nothing is recorded under the worktree's own path", () =>
    assert.deepStrictEqual(h.total(path.join(sibling, "a.ts")), { added: 0, deleted: 0 }))
})

describe("a worktree added while VS Code is open", () => {
  const { r, sibling } = newRepo()
  let h: ReturnType<typeof harness>
  before(async () => {
    h = harness(r.dir)
    const t: any = h.make()
    await t.dayDone
    r.git(["worktree", "add", "-q", "-b", "later", sibling], Date.now())
    v.__fireCreate(path.join(r.dir, ".git", "worktrees", path.basename(sibling), "gitdir"))
    // Discovery is debounced 2 s; wait for its result, not a fixed time.
    for (let waited = 0; t.siblings.size === 0 && waited < 15_000; waited += 100) await sleep(100)
    await t.discovery
    await edit(path.join(sibling, "a.ts"), "1\n2\n3\nnew\n")
    t.stop()
  })
  it("is found from .git/worktrees and its edits are credited", () =>
    assert.deepStrictEqual(h.total(r.path("a.ts")), { added: 1, deleted: 0 }))
})

describe("a worktree open in its own window", () => {
  const { r, sibling } = newRepo()
  let h: ReturnType<typeof harness>
  let beforeOpen = { added: 0, deleted: 0 }
  let whileOpen = { added: 0, deleted: 0 }
  before(async () => {
    r.git(["worktree", "add", "-q", "-b", "feat", sibling], yesterdayNoon())
    h = harness(r.dir)
    const t: any = h.make()
    await t.dayDone
    await edit(path.join(sibling, "a.ts"), "1\nTWO\n3\n")
    beforeOpen = h.total(r.path("a.ts"))
    // Another live window (this process's pid) opens the worktree as a folder.
    const other = new WindowClaims(path.join(h.storageDir, "windows"), "other", 0)
    other.publish(today(), [sibling], [])
    await sleep(2_100) // claims are re-read every 2 s
    await edit(path.join(sibling, "a.ts"), "1\nTWO\n3\nthree\n")
    whileOpen = h.total(r.path("a.ts"))
    // That window closes. This one counts the worktree again, but only what it
    // sees change from here: the other window credited its own stretch.
    other.publish(today(), [sibling], [], true)
    await sleep(2_100)
    await edit(path.join(sibling, "a.ts"), "1\nTWO\n3\nthree\n4\n")
    t.stop()
  })
  it("counts it until then", () => assert.deepStrictEqual(beforeOpen, { added: 1, deleted: 1 }))
  it("leaves it to that window while it is open", () => assert.deepStrictEqual(whileOpen, { added: 1, deleted: 1 }))
  it("after it closes, only later changes count — none twice", () =>
    assert.deepStrictEqual(h.total(r.path("a.ts")), { added: 2, deleted: 1 }))
})

describe("a worktree another window counted earlier today", () => {
  const { r, sibling } = newRepo()
  let h: ReturnType<typeof harness>
  let first = { added: 0, deleted: 0 }
  before(async () => {
    r.git(["worktree", "add", "-q", "-b", "feat", sibling], yesterdayNoon())
    h = harness(r.dir)
    // A window on the worktree ran this morning and has closed: it credited
    // what changed while it was open.
    new WindowClaims(path.join(h.storageDir, "windows"), "other", 0).publish(today(), [sibling], [], true)
    fs.writeFileSync(path.join(sibling, "a.ts"), "1\nTWO\n3\n") // its edit, already credited by it
    const t: any = h.make()
    await t.dayDone
    await edit(path.join(sibling, "a.ts"), "1\nTWO\n3\n4\n")
    first = h.total(r.path("a.ts"))
    await edit(path.join(sibling, "a.ts"), "1\nTWO\n3\n4\n5\n")
    t.stop()
  })
  it("its first sighting here is not compared against midnight", () => assert.deepStrictEqual(first, { added: 0, deleted: 0 }))
  it("later changes count", () => assert.deepStrictEqual(h.total(r.path("a.ts")), { added: 1, deleted: 0 }))
})

describe("this window's own claim", () => {
  const { r, sibling } = newRepo()
  let claim: any
  let closed: any
  before(async () => {
    r.git(["worktree", "add", "-q", "-b", "feat", sibling], yesterdayNoon())
    const h = harness(r.dir)
    const t: any = h.make()
    await t.dayDone
    const read = () => {
      const dir = path.join(h.storageDir, "windows")
      const name = fs.existsSync(dir) ? fs.readdirSync(dir).find(n => n.endsWith(".json")) : undefined
      return name ? JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) : {}
    }
    claim = read()
    t.stop()
    closed = read()
  })
  it("lists its folder and the worktree it watches", () => {
    assert.strictEqual(claim.folders.length, 1)
    assert.strictEqual(claim.watched.length, 1)
    assert.ok(claim.watched[0].endsWith(path.basename(sibling).toLowerCase()) || claim.watched[0].endsWith(path.basename(sibling)))
    assert.strictEqual(claim.closed, false)
  })
  it("is marked closed on stop", () => assert.strictEqual(closed.closed, true))
})
