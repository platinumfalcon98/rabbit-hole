import { after, describe, it } from "node:test"
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
// @ts-ignore — esbuild alias to src/tracker/mirrorService.ts
import { writeJsonAtomic } from "mirror"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rabbithole-mirror-"))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

// Every window's extension host flushes the same day file; each serialises
// only its own writes. Overlapping writes stand in for two hosts.
describe("writeJsonAtomic with overlapping writers", () => {
  it("every write succeeds, the file is always whole, and no temp file is left", async () => {
    const file = path.join(dir, "2026-10-18.json")
    const big = (n: number) => ({ writer: n, rows: Array.from({ length: 5_000 }, (_, i) => ({ path: `c:\\p\\f${i}.ts`, n })) })
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, n) => writeJsonAtomic(file, big(n))))
    assert.deepStrictEqual(results.filter(r => r.status === "rejected").map(r => String((r as PromiseRejectedResult).reason)), [])
    const out = JSON.parse(fs.readFileSync(file, "utf8"))
    assert.strictEqual(out.rows.length, 5_000)
    assert.ok(out.rows.every((r: { n: number }) => r.n === out.writer), "rows from one writer only")
    assert.deepStrictEqual(fs.readdirSync(dir).filter(n => n.endsWith(".tmp")), [])
  })
})
