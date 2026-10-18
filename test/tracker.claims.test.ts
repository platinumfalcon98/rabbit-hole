import { after, describe, it } from "node:test"
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
// @ts-ignore — esbuild alias to src/tracker/windowClaims.ts
import { WindowClaims, claimKey, isLive, ownsWatched, pidAlive, sharedToday } from "claims"

const DAY = "2026-10-18"
const alive = () => true
const claim = (over: Record<string, unknown>) => ({
  key: "other", pid: 1, day: DAY, since: 100, closed: false, folders: [] as string[], watched: [] as string[], ...over,
})
const dirs: string[] = []
after(() => dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true })))
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "rabbithole-claims-")); dirs.push(d); return d }

describe("ownsWatched", () => {
  const me = { key: "me", since: 200 }
  it("nobody else: this window counts it", () => assert.strictEqual(ownsWatched("/w/feat", me, [], alive), true))
  it("a live window with the worktree open as a folder counts it", () =>
    assert.strictEqual(ownsWatched("/w/feat", me, [claim({ folders: ["/w/feat"] })], alive), false))
  it("so does one with a folder inside it, or around it", () => {
    assert.strictEqual(ownsWatched("/w/feat", me, [claim({ folders: ["/w/feat/sub"] })], alive), false)
    assert.strictEqual(ownsWatched("/w/feat", me, [claim({ folders: ["/w"] })], alive), false)
  })
  it("a folder that only shares a name prefix does not", () =>
    assert.strictEqual(ownsWatched("/w/feat", me, [claim({ folders: ["/w/feat-2"] })], alive), true))
  it("between two watchers, the one that started first", () => {
    assert.strictEqual(ownsWatched("/w/feat", me, [claim({ watched: ["/w/feat"], since: 100 })], alive), false)
    assert.strictEqual(ownsWatched("/w/feat", me, [claim({ watched: ["/w/feat"], since: 300 })], alive), true)
  })
  it("a tie goes to the smaller key, so exactly one window wins", () => {
    assert.strictEqual(ownsWatched("/w/feat", { key: "b", since: 1 }, [claim({ key: "a", since: 1, watched: ["/w/feat"] })], alive), false)
    assert.strictEqual(ownsWatched("/w/feat", { key: "a", since: 1 }, [claim({ key: "b", since: 1, watched: ["/w/feat"] })], alive), true)
  })
  it("a closed or dead window is not deferred to", () => {
    assert.strictEqual(ownsWatched("/w/feat", me, [claim({ folders: ["/w/feat"], closed: true })], alive), true)
    assert.strictEqual(ownsWatched("/w/feat", me, [claim({ folders: ["/w/feat"] })], () => false), true)
  })
})

describe("sharedToday", () => {
  it("a path under a root another window had today, open or watched, closed or not", () => {
    assert.strictEqual(sharedToday("/w/feat/a.ts", DAY, [claim({ folders: ["/w/feat"], closed: true })]), true)
    assert.strictEqual(sharedToday("/w/feat/a.ts", DAY, [claim({ watched: ["/w/feat"] })]), true)
  })
  it("not another day's, nor an unrelated root", () => {
    assert.strictEqual(sharedToday("/w/feat/a.ts", DAY, [claim({ folders: ["/w/feat"], day: "2026-10-17" })]), false)
    assert.strictEqual(sharedToday("/w/main/a.ts", DAY, [claim({ folders: ["/w/feat"] })]), false)
  })
})

describe("WindowClaims on disk", () => {
  it("publishes, reads others (not itself), and keeps a closed claim for the day", () => {
    const dir = tmp()
    const a = new WindowClaims(dir, "a", 10)
    const b = new WindowClaims(dir, "b", 20)
    a.publish(DAY, ["C:\\W\\Main"], ["C:\\W\\Feat"])
    b.publish(DAY, ["/w/x"], [], true)
    const seen = b.others(DAY)
    assert.strictEqual(seen.length, 1)
    assert.strictEqual(seen[0].key, "a")
    assert.strictEqual(seen[0].pid, process.pid)
    assert.deepStrictEqual(seen[0].watched, [process.platform === "linux" ? "c:/W/Feat" : "c:/w/feat"])
    assert.strictEqual(a.others(DAY)[0].closed, true)
    assert.strictEqual(a.others("2026-10-19").length, 0)
  })
  it("re-reads after the cache expires", () => {
    const dir = tmp()
    const a = new WindowClaims(dir, "a", 10)
    assert.strictEqual(a.others(DAY, 1_000).length, 0)
    new WindowClaims(dir, "b").publish(DAY, ["/w/x"], [])
    assert.strictEqual(a.others(DAY, 2_000).length, 0) // cached
    assert.strictEqual(a.others(DAY, 4_000).length, 1)
  })
  it("ignores corrupt and partial files", () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, "bad.json"), "{")
    fs.writeFileSync(path.join(dir, "half.json"), JSON.stringify({ key: "half" }))
    assert.deepStrictEqual(new WindowClaims(dir, "a").others(DAY), [])
  })
  it("prunes other windows' claims from earlier days", () => {
    const dir = tmp()
    new WindowClaims(dir, "old").publish("2026-10-17", ["/w/x"], [])
    new WindowClaims(dir, "new").publish(DAY, ["/w/y"], [])
    new WindowClaims(dir, "a").prune(DAY)
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ["new.json"])
  })
  it("the key does not depend on folder order", () =>
    assert.strictEqual(claimKey(["file:///b", "file:///a"]), claimKey(["file:///a", "file:///b"])))
  it("this process is alive; a closed claim is never live", () => {
    assert.strictEqual(pidAlive(process.pid), true)
    assert.strictEqual(isLive(claim({ pid: process.pid, closed: true })), false)
  })
})
