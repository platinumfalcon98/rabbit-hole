// Reading the operating system's 12/24-hour setting, with the commands faked.
import { describe, it } from "node:test"
import * as assert from "node:assert"
// @ts-ignore — esbuild alias to src/dashboard/systemClock.ts
import { SystemClock, detectSystemH12 } from "systemClock"

type Answers = Record<string, string | null>
// a fake runner: the stdout for "cmd arg arg…", null (failed / missing) for anything else
function runner(answers: Answers, seen: string[] = []) {
  return async (cmd: string, args: string[]): Promise<string | null> => {
    const key = [cmd, ...args].join(" ")
    seen.push(key)
    return answers[key] ?? null
  }
}

const REG = "reg query HKCU\\Control Panel\\International /v sShortTime"
const regOut = (v: string) => `\r\nHKEY_CURRENT_USER\\Control Panel\\International\r\n    sShortTime    REG_SZ    ${v}\r\n\r\n`

describe("the system clock, per platform", () => {
  it("Windows reads the short-time pattern, whatever the locale says", async () => {
    // en-GB is a 24-hour locale; the user chose h:mm tt in Region settings
    assert.strictEqual(await detectSystemH12("win32", {}, runner({ [REG]: regOut("h:mm tt") }), "en-GB"), true)
    assert.strictEqual(await detectSystemH12("win32", {}, runner({ [REG]: regOut("HH:mm") }), "en-US"), false)
  })

  it("Windows without a readable value falls back to the locale", async () => {
    assert.strictEqual(await detectSystemH12("win32", {}, runner({}), "en-US"), true)
    assert.strictEqual(await detectSystemH12("win32", {}, runner({ [REG]: "garbage" }), "en-GB"), false)
  })

  it("macOS: a forced setting wins, then the region", async () => {
    const f24 = "defaults read -g AppleICUForce24HourTime"
    const f12 = "defaults read -g AppleICUForce12HourTime"
    const loc = "defaults read -g AppleLocale"
    assert.strictEqual(await detectSystemH12("darwin", {}, runner({ [f24]: "1\n" }), "en-US"), false)
    assert.strictEqual(await detectSystemH12("darwin", {}, runner({ [f12]: "1\n" }), "en-GB"), true)
    assert.strictEqual(await detectSystemH12("darwin", {}, runner({ [loc]: "en_GB\n" }), "en-US"), false)
    assert.strictEqual(await detectSystemH12("darwin", {}, runner({ [loc]: "en_US@rg=gbzzzz\n" }), "en-US"), false)
    assert.strictEqual(await detectSystemH12("darwin", {}, runner({}), "en-US"), true)
  })

  it("Linux: GNOME's clock format, then LC_TIME and friends, then the default", async () => {
    const gs = "gsettings get org.gnome.desktop.interface clock-format"
    assert.strictEqual(await detectSystemH12("linux", { XDG_CURRENT_DESKTOP: "GNOME", LC_TIME: "en_US.UTF-8" }, runner({ [gs]: "'24h'\n" }), "en-US"), false)
    assert.strictEqual(await detectSystemH12("linux", { LC_TIME: "en_US.UTF-8" }, runner({}), "en-GB"), true)
    assert.strictEqual(await detectSystemH12("linux", { LANG: "C.UTF-8" }, runner({}), "en-US"), true)
  })

  it("Linux asks GNOME only on a GNOME-family desktop; elsewhere its schema default would win", async () => {
    const gs = "gsettings get org.gnome.desktop.interface clock-format"
    // gsettings answers the schema's '24h' default on KDE too, where nobody set it
    const answers = { [gs]: "'24h'\n" }
    assert.strictEqual(await detectSystemH12("linux", { XDG_CURRENT_DESKTOP: "KDE", LANG: "en_US.UTF-8" }, runner(answers), "en-GB"), true)
    assert.strictEqual(await detectSystemH12("linux", { XDG_CURRENT_DESKTOP: "ubuntu:GNOME", LANG: "en_US.UTF-8" }, runner(answers), "en-US"), false)
    const seen: string[] = []
    await detectSystemH12("linux", { XDG_CURRENT_DESKTOP: "XFCE" }, runner({}, seen), "en-US")
    assert.deepStrictEqual(seen, [])
  })

  it("Windows runs reg.exe from System32 when SystemRoot is known", async () => {
    const seen: string[] = []
    const full = "C:\\Windows\\System32\\reg.exe query HKCU\\Control Panel\\International /v sShortTime"
    assert.strictEqual(await detectSystemH12("win32", { SystemRoot: "C:\\Windows" }, runner({ [full]: regOut("h:mm tt") }, seen), "en-GB"), true)
    assert.deepStrictEqual(seen, [full])
  })

  it("a WSL window reads the Windows clock through interop; other remotes use VS Code's language", async () => {
    const wsl = "/mnt/c/Windows/System32/reg.exe query HKCU\\Control Panel\\International /v sShortTime"
    assert.strictEqual(await detectSystemH12("linux", { LANG: "C.UTF-8" }, runner({ [wsl]: regOut("h:mm tt") }), "en-GB", "wsl"), true)
    assert.strictEqual(await detectSystemH12("linux", { LANG: "C.UTF-8" }, runner({}), "en-GB", "wsl"), false)
    // over SSH the remote's GNOME or LANG says nothing about the user's own clock
    const seen: string[] = []
    const gs = "gsettings get org.gnome.desktop.interface clock-format"
    const env = { XDG_CURRENT_DESKTOP: "GNOME", LANG: "en_US.UTF-8" }
    assert.strictEqual(await detectSystemH12("linux", env, runner({ [gs]: "'12h'\n" }, seen), "en-GB", "ssh-remote"), false)
    assert.deepStrictEqual(seen, [])
  })

  it("a runner that throws is a failed read, never an error", async () => {
    const boom = async () => { throw new Error("spawn ENOENT") }
    assert.strictEqual(await detectSystemH12("win32", {}, boom, "en-US"), true)
    assert.strictEqual(await detectSystemH12("darwin", {}, boom, "en-GB"), false)
  })
})

describe("SystemClock", () => {
  it("in a remote window starts from, and falls back to, VS Code's display language", async () => {
    const c = new SystemClock("linux", {}, runner({}), "en-GB")
    assert.strictEqual(c.h12, false)
    c.setUi("ssh-remote", "en-US")
    assert.strictEqual(c.h12, true)
    await c.refresh()
    assert.strictEqual(c.h12, true)
  })

  it("starts from the locale, then says whether a refresh changed it", async () => {
    let pattern = "h:mm tt"
    const run = async (cmd: string, args: string[]) => ([cmd, ...args].join(" ") === REG ? regOut(pattern) : null)
    const c = new SystemClock("win32", {}, run, "en-GB")
    assert.strictEqual(c.h12, false)
    assert.strictEqual(await c.refresh(), true)
    assert.strictEqual(c.h12, true)
    assert.strictEqual(await c.refresh(), false)
    pattern = "HH:mm"
    assert.strictEqual(await c.refresh(), true)
    assert.strictEqual(c.h12, false)
  })

  it("concurrent refreshes share one read", async () => {
    const seen: string[] = []
    const c = new SystemClock("win32", {}, runner({ [REG]: regOut("h:mm tt") }, seen), "en-GB")
    await Promise.all([c.refresh(), c.refresh(), c.refresh()])
    assert.strictEqual(seen.length, 1)
  })
})
