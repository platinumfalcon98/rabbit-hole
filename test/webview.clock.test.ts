// Clock format: how times of day are written (12- or 24-hour), and how "auto"
// reads the operating system's own choice.
import { afterEach, describe, it } from "node:test"
import * as assert from "node:assert"
// @ts-ignore — esbuild alias to src/webview/format.ts
import { clock, clock12, clockSpan, hhmm, hhmmSpan, setClock12 } from "format"
// @ts-ignore — esbuild alias to src/webview/layout.ts
import { meridiemBands, tapeTicks, tickStep } from "layout"
// @ts-ignore — esbuild alias to src/shared/clockFormat.ts
import { gnomeIs12h, localeIs12h, macIs12h, posixLocale, regValue, resolveH12, windowsIs12h } from "clockFormat"

const at = (h: number, m: number): number => new Date(2026, 11, 12, h, m, 30).getTime()

afterEach(() => setClock12(false))

describe("clock times", () => {
  it("24-hour is the old text, zero-padded", () => {
    assert.strictEqual(clock(at(7, 5), false), "07:05")
    assert.strictEqual(clock(at(0, 0), false), "00:00")
    assert.strictEqual(clock(at(23, 59), false), "23:59")
  })

  it("12-hour has no leading zero and a lowercase am/pm", () => {
    assert.strictEqual(clock(at(7, 5), true), "7:05 am")
    assert.strictEqual(clock(at(14, 30), true), "2:30 pm")
    assert.strictEqual(clock(at(23, 59), true), "11:59 pm")
  })

  it("midnight is 12 am and noon is 12 pm", () => {
    assert.strictEqual(clock(at(0, 0), true), "12:00 am")
    assert.strictEqual(clock(at(0, 45), true), "12:45 am")
    assert.strictEqual(clock(at(12, 0), true), "12:00 pm")
    assert.strictEqual(clock(at(12, 59), true), "12:59 pm")
    assert.strictEqual(clock(at(13, 0), true), "1:00 pm")
  })

  it("follows the format set for the page when none is passed", () => {
    assert.strictEqual(clock12(), false)
    assert.strictEqual(clock(at(15, 0)), "15:00")
    setClock12(true)
    assert.strictEqual(clock12(), true)
    assert.strictEqual(clock(at(15, 0)), "3:00 pm")
    assert.strictEqual(hhmm(15 * 60), "3:00 pm")
  })
})

describe("minutes since midnight", () => {
  it("24-hour still rounds without reaching :60", () => {
    assert.strictEqual(hhmm(7 * 60 + 5, false), "07:05")
    assert.strictEqual(hhmm(59.6, false), "01:00")
    assert.strictEqual(hhmm(1440, false), "24:00")
  })

  it("12-hour rounds the same way and wraps both midnights to 12 am", () => {
    assert.strictEqual(hhmm(59.6, true), "1:00 am")
    assert.strictEqual(hhmm(0, true), "12:00 am")
    assert.strictEqual(hhmm(719.6, true), "12:00 pm")
    assert.strictEqual(hhmm(19 * 60, true), "7:00 pm")
    assert.strictEqual(hhmm(1440, true), "12:00 am")
  })
})

describe("spans of time", () => {
  it("24-hour spans are the two times, as before", () => {
    assert.strictEqual(clockSpan(at(8, 41), at(9, 58), false), "08:41–09:58")
    assert.strictEqual(hhmmSpan(420, 1140, false), "07:00–19:00")
  })

  it("12-hour spans say am/pm once when both ends share it", () => {
    assert.strictEqual(clockSpan(at(8, 41), at(9, 58), true), "8:41–9:58 am")
    assert.strictEqual(clockSpan(at(14, 2), at(14, 31), true), "2:02–2:31 pm")
    assert.strictEqual(clockSpan(at(10, 20), at(12, 5), true), "10:20 am–12:05 pm")
    assert.strictEqual(clockSpan(at(11, 59), at(12, 0), true), "11:59 am–12:00 pm")
    assert.strictEqual(hhmmSpan(420, 660, true), "7:00–11:00 am")
    assert.strictEqual(hhmmSpan(420, 1140, true), "7:00 am–7:00 pm")
  })

  it("never collapses across midnight", () => {
    const nextDay = new Date(2026, 11, 13, 1, 0).getTime()
    assert.strictEqual(clockSpan(at(0, 30), nextDay, true), "12:30 am–1:00 am")
    assert.strictEqual(hhmmSpan(0, 1440, true), "12:00 am–12:00 am")
    assert.strictEqual(hhmmSpan(60, 1440, true), "1:00 am–12:00 am")
  })

  it("follow the page's format by default", () => {
    setClock12(true)
    assert.strictEqual(clockSpan(at(8, 41), at(9, 58)), "8:41–9:58 am")
    assert.strictEqual(hhmmSpan(420, 1140), "7:00 am–7:00 pm")
  })
})

describe("tape hour ticks in 12-hour", () => {
  it("label the first hour and each change of am/pm, the rest bare", () => {
    const day = { startMin: 420, endMin: 1140, cells: 48, cellMin: 15 }
    assert.deepStrictEqual(tapeTicks(day, 48, true), ["7a", "8", "9", "10", "11", "12p", "1", "2", "3", "4", "5", "6"])
  })

  it("thinned ticks still mark the change, even when noon itself is skipped", () => {
    const night = { startMin: 0, endMin: 1440, cells: 24, cellMin: 60 }
    const t = tapeTicks(night, 24, true)
    assert.strictEqual(t.length, 24)
    assert.deepStrictEqual(t.filter(Boolean), ["12a", "2", "4", "6", "8", "10", "12p", "2", "4", "6", "8", "10"])
    const odd = { startMin: 420, endMin: 1380, cells: 24, cellMin: 40 }
    assert.deepStrictEqual(tapeTicks(odd, 24, true).filter(Boolean), ["7a", "9", "11", "1p", "3", "5", "7", "9"])
  })

  it("no label is wider than three characters", () => {
    for (let start = 0; start < 24; start++) {
      const t = tapeTicks({ startMin: start * 60, endMin: 1440, cells: 24, cellMin: 60 }, 24, true)
      assert.ok(t.every((s: string) => s.length <= 3), t.join(" "))
    }
  })

  it("24-hour ticks are unchanged, and follow the page's format by default", () => {
    const day = { startMin: 420, endMin: 1140, cells: 48, cellMin: 15 }
    assert.strictEqual(tapeTicks(day, 48, false)[0], "07")
    assert.strictEqual(tapeTicks(day, 48)[0], "07")
    setClock12(true)
    assert.strictEqual(tapeTicks(day, 48)[0], "7a")
  })
})

describe("tick spacing from the tape's width", () => {
  // 12 hours across the row; a character is 6.5 px; a label wants its width plus half a character
  it("every hour when there is room, sparser as the row narrows", () => {
    assert.strictEqual(tickStep(12, 600, 6.5, false), 1)
    assert.strictEqual(tickStep(12, 200, 6.5, false), 1)   // 16.7 px an hour fits "07" and a gap
    assert.strictEqual(tickStep(12, 180, 6.5, false), 2)
    assert.strictEqual(tickStep(12, 240, 6.5, true), 2)    // "12p" and a gap need 22.75 px
    assert.strictEqual(tickStep(12, 600, 6.5, true), 1)
    assert.strictEqual(tickStep(24, 150, 6.5, true), 4)
    assert.strictEqual(tickStep(24, 40, 6.5, true), 12)
  })

  it("a sparser step thins the labels and keeps am/pm on the ones shown", () => {
    const day = { startMin: 420, endMin: 1140, cells: 24, cellMin: 30 }
    assert.deepStrictEqual(tapeTicks(day, 24, true, 2).filter(Boolean), ["7a", "9", "11", "1p", "3", "5"])
    assert.deepStrictEqual(tapeTicks(day, 24, true, 3).filter(Boolean), ["7a", "10", "1p", "4"])
    assert.deepStrictEqual(tapeTicks(day, 24, false, 2).filter(Boolean), ["07", "09", "11", "13", "15", "17"])
    assert.strictEqual(tapeTicks(day, 24, true, 2).length, 12)
  })
})

describe("am/pm band under the 12-hour ticks", () => {
  const day = { startMin: 420, endMin: 1140, cells: 48, cellMin: 15 }

  it("splits the hour columns at noon", () => {
    assert.deepStrictEqual(meridiemBands(day), [{ half: "am", from: 0, span: 5 }, { half: "pm", from: 5, span: 7 }])
  })

  it("covers a whole day, and a window that starts after midnight's half", () => {
    const whole = { startMin: 0, endMin: 1440, cells: 24, cellMin: 60 }
    assert.deepStrictEqual(meridiemBands(whole), [{ half: "am", from: 0, span: 12 }, { half: "pm", from: 12, span: 12 }])
    const late = { startMin: 780, endMin: 1380, cells: 20, cellMin: 30 }
    assert.deepStrictEqual(meridiemBands(late), [{ half: "pm", from: 0, span: 10 }])
  })

  it("spans add up to the tick count, so the band lines up with the labels", () => {
    for (let start = 0; start < 24; start++) {
      const win = { startMin: start * 60, endMin: 1440, cells: 24, cellMin: 60 }
      const bands = meridiemBands(win)
      assert.strictEqual(bands.reduce((n: number, b: { span: number }) => n + b.span, 0), tapeTicks(win, 24, true).length)
    }
  })

  it("with the band shown, the labels drop their a/p", () => {
    assert.deepStrictEqual(tapeTicks(day, 48, true, 1, true), ["7", "8", "9", "10", "11", "12", "1", "2", "3", "4", "5", "6"])
    assert.deepStrictEqual(tapeTicks(day, 24, true, 2, true).filter(Boolean), ["7", "9", "11", "1", "3", "5"])
    assert.strictEqual(tapeTicks(day, 48, false, 1, true)[0], "07")   // 24-hour never has a band
  })
})

describe("which format applies", () => {
  it("12h and 24h are fixed; auto follows the system", () => {
    assert.strictEqual(resolveH12("12h", false), true)
    assert.strictEqual(resolveH12("24h", true), false)
    assert.strictEqual(resolveH12("auto", true), true)
    assert.strictEqual(resolveH12("auto", false), false)
  })
})

describe("reading the system's clock format", () => {
  it("Windows: the short-time pattern decides, quoted text ignored", () => {
    assert.strictEqual(windowsIs12h("h:mm tt"), true)
    assert.strictEqual(windowsIs12h("hh:mm tt"), true)
    assert.strictEqual(windowsIs12h("HH:mm"), false)
    assert.strictEqual(windowsIs12h("H:mm"), false)
    assert.strictEqual(windowsIs12h("tt hh:mm"), true)
    assert.strictEqual(windowsIs12h("HH'h'mm"), false)
    assert.strictEqual(windowsIs12h("'Heure' h:mm"), true)
    assert.strictEqual(windowsIs12h(""), null)
    assert.strictEqual(windowsIs12h("mm"), null)
  })

  it("Windows: a value is read out of reg query's output", () => {
    const out = "\r\nHKEY_CURRENT_USER\\Control Panel\\International\r\n    sShortTime    REG_SZ    h:mm tt\r\n\r\n"
    assert.strictEqual(regValue(out, "sShortTime"), "h:mm tt")
    assert.strictEqual(regValue("    sShortTime    REG_SZ    HH:mm\n", "sShortTime"), "HH:mm")
    assert.strictEqual(regValue("ERROR: The system was unable to find the specified registry key or value.", "sShortTime"), null)
  })

  it("macOS: the forced 24/12-hour preferences, else undecided", () => {
    assert.strictEqual(macIs12h("1", null), false)
    assert.strictEqual(macIs12h(null, "1"), true)
    assert.strictEqual(macIs12h("0", "1"), true)
    assert.strictEqual(macIs12h("0", "0"), null)
    assert.strictEqual(macIs12h(null, null), null)
  })

  it("GNOME: the clock-format key", () => {
    assert.strictEqual(gnomeIs12h("'12h'\n"), true)
    assert.strictEqual(gnomeIs12h("'24h'\n"), false)
    assert.strictEqual(gnomeIs12h("No such schema"), null)
  })

  it("a POSIX locale name becomes a BCP 47 tag; C and POSIX are no locale", () => {
    assert.strictEqual(posixLocale({ LC_TIME: "en_GB.UTF-8" }), "en-GB")
    assert.strictEqual(posixLocale({ LC_ALL: "en_US.UTF-8", LC_TIME: "de_DE.UTF-8" }), "en-US")
    assert.strictEqual(posixLocale({ LANG: "fr_CA@euro" }), "fr-CA")
    assert.strictEqual(posixLocale({ LANG: "C.UTF-8" }), undefined)
    assert.strictEqual(posixLocale({ LC_ALL: "POSIX" }), undefined)
    assert.strictEqual(posixLocale({}), undefined)
  })

  it("a locale's own convention is the fallback; a bad tag falls back to the default", () => {
    assert.strictEqual(localeIs12h("en-US"), true)
    assert.strictEqual(localeIs12h("en-GB"), false)
    assert.strictEqual(localeIs12h("de-DE"), false)
    assert.strictEqual(typeof localeIs12h("not a locale!!"), "boolean")
    assert.strictEqual(typeof localeIs12h(undefined), "boolean")
  })
})
