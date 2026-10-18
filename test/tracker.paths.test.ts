import { describe, it } from "node:test"
import * as assert from "node:assert"
// @ts-ignore — esbuild alias to src/tracker/pathRules.ts
import { isExcludedPath, isGitOpSignal, isGitPath, languageForFile, worktreeInfo, normalizePath, isUnder, registerWorktree, clearRegisteredWorktrees, isWorktreeListSignal } from "paths"

describe("registered (sibling) worktrees", () => {
  it("maps a sibling checkout file to the main checkout path, whatever its casing", () => {
    clearRegisteredWorktrees()
    registerWorktree("C:/Users/me/repo-feature", "c:\\Users\\me\\repo")
    assert.deepStrictEqual(worktreeInfo("c:\\Users\\me\\repo-feature\\src\\a.ts"), {
      root: "c:\\Users\\me\\repo-feature",
      gitFile: "c:\\Users\\me\\repo-feature\\.git",
      mainPath: "c:\\Users\\me\\repo\\src\\a.ts",
    })
  })
  it("a path sharing only a prefix is not inside it", () =>
    assert.strictEqual(worktreeInfo("c:\\Users\\me\\repo-feature-2\\a.ts"), null))
  it("the main checkout itself is not a worktree", () =>
    assert.strictEqual(worktreeInfo("c:\\Users\\me\\repo\\src\\a.ts"), null))
  it("exclusions are judged on the main-checkout path", () =>
    assert.strictEqual(isExcludedPath("c:\\Users\\me\\repo-feature\\node_modules\\x\\i.js"), true))
  it("the nearest registered root wins", () => {
    registerWorktree("/w/a", "/main")
    registerWorktree("/w/a/b", "/main2")
    assert.strictEqual(worktreeInfo("/w/a/b/f.ts")?.mainPath, "/main2/f.ts")
    clearRegisteredWorktrees()
  })
})

describe("isWorktreeListSignal", () => {
  it("a worktree's admin directory or gitdir file", () => {
    assert.strictEqual(isWorktreeListSignal("/repo/.git/worktrees/feat"), true)
    assert.strictEqual(isWorktreeListSignal("/repo/.git/worktrees/feat/gitdir"), true)
  })
  it("not its HEAD, index or logs (every commit touches those)", () => {
    assert.strictEqual(isWorktreeListSignal("/repo/.git/worktrees/feat/HEAD"), false)
    assert.strictEqual(isWorktreeListSignal("/repo/.git/worktrees/feat/logs/HEAD"), false)
    assert.strictEqual(isWorktreeListSignal("/repo/.git/HEAD"), false)
  })
})

describe("worktreeInfo", () => {
  it("maps a Claude Code worktree file to the main checkout path (posix)", () =>
    assert.deepStrictEqual(worktreeInfo("/repo/.claude/worktrees/wt1/src/a.ts"), {
      root: "/repo/.claude/worktrees/wt1",
      gitFile: "/repo/.claude/worktrees/wt1/.git",
      mainPath: "/repo/src/a.ts",
    }))
  it("maps a .worktrees file (Windows separators)", () =>
    assert.deepStrictEqual(worktreeInfo("c:\\Users\\me\\repo\\.worktrees\\pre-fix\\lib\\email.ts"), {
      root: "c:\\Users\\me\\repo\\.worktrees\\pre-fix",
      gitFile: "c:\\Users\\me\\repo\\.worktrees\\pre-fix\\.git",
      mainPath: "c:\\Users\\me\\repo\\lib\\email.ts",
    }))
  it("a main-checkout path is not a worktree", () =>
    assert.strictEqual(worktreeInfo("/repo/src/a.ts"), null))
  it("the worktree directory itself (no file below it) is not a worktree file", () =>
    assert.strictEqual(worktreeInfo("/repo/.worktrees/wt1"), null))
})

describe("isExcludedPath", () => {
  it(".claude is still excluded outside worktrees", () =>
    assert.strictEqual(isExcludedPath("/repo/.claude/settings.local.json"), true))
  it("files inside a .claude worktree are NOT excluded", () =>
    assert.strictEqual(isExcludedPath("/repo/.claude/worktrees/wt1/src/a.ts"), false))
  it("a worktree's own node_modules is still excluded", () =>
    assert.strictEqual(isExcludedPath("/repo/.claude/worktrees/wt1/node_modules/x/i.js"), true))
  it("dot-prefixed build output is excluded (test/.out)", () =>
    assert.strictEqual(isExcludedPath("/repo/test/.out/import.js"), true))
  for (const dir of [".output", ".turbo", ".cache", ".parcel-cache", ".svelte-kit", ".vercel"])
    it(`${dir}/ is excluded`, () => assert.strictEqual(isExcludedPath(`/repo/${dir}/x.json`), true))
  it("next-env.d.ts is excluded", () =>
    assert.strictEqual(isExcludedPath("/repo/next-env.d.ts"), true))
  it("ordinary source and gitignored docs still count", () => {
    assert.strictEqual(isExcludedPath("/repo/src/a.ts"), false)
    assert.strictEqual(isExcludedPath("/repo/docs/LOGBOOK.md"), false)
    assert.strictEqual(isExcludedPath("/repo/.env.local"), false)
  })
  it("lockfiles and minified files stay excluded", () => {
    assert.strictEqual(isExcludedPath("/repo/package-lock.json"), true)
    assert.strictEqual(isExcludedPath("/repo/web/app.min.js"), true)
  })
})

describe("git signals", () => {
  it("anything under .git is a git path, including a worktree's .git file", () => {
    assert.strictEqual(isGitPath("/repo/.git/index"), true)
    assert.strictEqual(isGitPath("/repo/.claude/worktrees/wt1/.git"), true)
    assert.strictEqual(isGitPath("/repo/src/a.ts"), false)
  })
  for (const f of ["HEAD", "ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"])
    it(`.git/${f} signals a history-moving op`, () => assert.strictEqual(isGitOpSignal(`/repo/.git/${f}`), true))
  it("a linked worktree's HEAD signals too", () =>
    assert.strictEqual(isGitOpSignal("/repo/.git/worktrees/wt1/HEAD"), true))
  it("logs/HEAD and refs do not (plain commits must not suppress)", () => {
    assert.strictEqual(isGitOpSignal("/repo/.git/logs/HEAD"), false)
    assert.strictEqual(isGitOpSignal("/repo/.git/worktrees/wt1/logs/HEAD"), false)
    assert.strictEqual(isGitOpSignal("/repo/.git/refs/heads/main"), false)
    assert.strictEqual(isGitOpSignal("/repo/.git/index"), false)
  })
})

describe("languageForFile", () => {
  it("extension and basename maps still work", () => {
    assert.strictEqual(languageForFile("a.ts"), "typescript")
    assert.strictEqual(languageForFile("Dockerfile"), "dockerfile")
    assert.strictEqual(languageForFile("noext"), undefined)
  })
})

describe("normalizePath", () => {
  it("flips separators and lower-cases the drive letter", () =>
    assert.strictEqual(normalizePath("C:\\Repo\\src\\A.ts", "linux"), "c:/Repo/src/A.ts"))
  it("case-folds on Windows and macOS", () => {
    assert.strictEqual(normalizePath("C:\\Repo\\A.ts", "win32"), "c:/repo/a.ts")
    assert.strictEqual(normalizePath("/Users/X/A.ts", "darwin"), "/users/x/a.ts")
  })
  it("keeps case on Linux", () => assert.strictEqual(normalizePath("/home/X/A.ts", "linux"), "/home/X/A.ts"))
  it("drops a trailing slash but keeps a drive root", () => {
    assert.strictEqual(normalizePath("c:/repo/", "linux"), "c:/repo")
    assert.strictEqual(normalizePath("c:/", "linux"), "c:/")
  })
  it("git's spelling and VS Code's spelling of one file agree on Windows", () =>
    assert.strictEqual(normalizePath("C:/Users/shb/r/a.ts", "win32"), normalizePath("c:\\Users\\shb\\r\\a.ts", "win32")))
  it("isUnder is strict and segment-aware", () => {
    assert.ok(isUnder("c:\\repo\\src\\a.ts", "C:/Repo", "win32"))
    assert.ok(!isUnder("c:/repo2/a.ts", "c:/repo", "win32"))
    assert.ok(!isUnder("c:/repo", "c:/repo", "win32"))
  })
})

describe(".vscode-test is excluded", () => {
  it("VS Code's downloaded test copy never counts", () =>
    assert.strictEqual(isExcludedPath("/repo/.vscode-test/vscode-win32/resources/app/out/main.js"), true))
})
