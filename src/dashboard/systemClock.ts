// The operating system's 12/24-hour choice, for rabbithole.clockFormat "auto".
// Host only: it runs commands. The locale alone is not enough — Windows keeps
// the clock format as its own Region setting, so an en-GB user can (and this
// project's author does) run a 12-hour clock.
import { execFile } from "child_process"
import { gnomeIs12h, localeIs12h, macIs12h, posixLocale, regValue, windowsIs12h } from "../shared/clockFormat"

// stdout, or null when the command failed or doesn't exist
export type Run = (cmd: string, args: string[]) => Promise<string | null>

export const runCommand: Run = (cmd, args) => new Promise(resolve => {
  try {
    execFile(cmd, args, { timeout: 3000, windowsHide: true, encoding: "utf8" }, (err, stdout) => resolve(err ? null : stdout))
  } catch {
    resolve(null)
  }
})

const safe = async (run: Run, cmd: string, args: string[]): Promise<string | null> => {
  try { return await run(cmd, args) } catch { return null }
}

// macOS AppleLocale: "en_GB", or "en_US@rg=gbzzzz" when the format region was
// changed separately from the language — the region is what formats times.
function macLocale(raw: string): string | undefined {
  const v = raw.trim()
  if (!v) return undefined
  const [base, ext] = v.split("@")
  const lang = base.split("_")[0]
  const rg = /(?:^|;)rg=([a-z]{2})/i.exec(ext ?? "")?.[1]
  return rg ? `${lang}-${rg.toUpperCase()}` : base.replace(/_/g, "-")
}

const REG_ARGS = ["query", "HKCU\\Control Panel\\International", "/v", "sShortTime"]

async function windowsClock(run: Run, reg: string): Promise<boolean | null> {
  const out = await safe(run, reg, REG_ARGS)
  const pattern = out === null ? null : regValue(out, "sShortTime")
  return pattern === null ? null : windowsIs12h(pattern)
}

// GNOME and its relatives use org.gnome.desktop.interface. Elsewhere (KDE,
// XFCE…) the key is often installed but unset, and answers its '24h' default.
const GNOME_DESKTOPS = /\b(gnome|unity|ubuntu|budgie|pantheon)\b/i

// fallbackLocale: undefined means the runtime's own default locale.
// remote: vscode.env.remoteName. The extension runs in the workspace's host,
// so in a remote window this process is on another machine: WSL can still
// reach the Windows registry through interop; SSH and containers can't see
// the user's clock at all, so the fallback (VS Code's language) decides.
export async function detectSystemH12(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  run: Run,
  fallbackLocale?: string,
  remote?: string,
): Promise<boolean> {
  if (remote === "wsl") {
    const h12 = await windowsClock(run, "/mnt/c/Windows/System32/reg.exe")
    if (h12 !== null) return h12
  } else if (remote) {
    // nothing on this machine is the user's
  } else if (platform === "win32") {
    // the full path, so no reg.exe in the current folder is run instead
    const h12 = await windowsClock(run, env.SystemRoot ? `${env.SystemRoot}\\System32\\reg.exe` : "reg")
    if (h12 !== null) return h12
  } else if (platform === "darwin") {
    const [f24, f12] = await Promise.all([
      safe(run, "defaults", ["read", "-g", "AppleICUForce24HourTime"]),
      safe(run, "defaults", ["read", "-g", "AppleICUForce12HourTime"]),
    ])
    const forced = macIs12h(f24, f12)
    if (forced !== null) return forced
    const loc = await safe(run, "defaults", ["read", "-g", "AppleLocale"])
    const tag = loc === null ? undefined : macLocale(loc)
    if (tag) return localeIs12h(tag)
  } else {
    if (GNOME_DESKTOPS.test(env.XDG_CURRENT_DESKTOP ?? "")) {
      const out = await safe(run, "gsettings", ["get", "org.gnome.desktop.interface", "clock-format"])
      const h12 = out === null ? null : gnomeIs12h(out)
      if (h12 !== null) return h12
    }
    const tag = posixLocale(env)
    if (tag) return localeIs12h(tag)
  }
  return localeIs12h(fallbackLocale)
}

// The last answer, starting from the locale until the first read lands.
export class SystemClock {
  h12: boolean
  private pending: Promise<boolean> | null = null
  private remote: string | undefined

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly run: Run = runCommand,
    private fallbackLocale?: string,
  ) {
    this.h12 = localeIs12h(fallbackLocale)
  }

  // The window's remote (vscode.env.remoteName) and VS Code's display language,
  // which stands in for the user's locale when this host is another machine.
  setUi(remote: string | undefined, language: string): void {
    this.remote = remote
    if (!remote) return
    this.fallbackLocale = language
    this.h12 = localeIs12h(language)
  }

  // Resolves true when the answer changed. Overlapping calls share one read.
  refresh(): Promise<boolean> {
    if (!this.pending) {
      this.pending = detectSystemH12(this.platform, this.env, this.run, this.fallbackLocale, this.remote).then(h12 => {
        this.pending = null
        const changed = h12 !== this.h12
        this.h12 = h12
        return changed
      })
    }
    return this.pending
  }
}

export const systemClock = new SystemClock()
