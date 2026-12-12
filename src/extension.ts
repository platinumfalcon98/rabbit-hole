import * as vscode from "vscode"
import { StorageService, dateKey } from "./tracker/storageService"
import { ActivityTracker } from "./tracker/activityTracker"
import { DashboardPanel } from "./dashboard/dashboardPanel"
import { MiniPanel } from "./dashboard/miniPanel"
import { handleMessage, onConfigChanged, postYear, sendSettings } from "./dashboard/messageHandler"
import { buildLive } from "./dashboard/payloads"
import { handleMiniMessage, onMiniConfigChanged, postMini } from "./dashboard/miniHandler"
import { lineNotes } from "./tracker/lineNotes"
import { systemClock } from "./dashboard/systemClock"
import { MirrorService } from "./tracker/mirrorService"
import { getDailyTargetMs } from "./shared/config"
import { statusText } from "./shared/statusText"
import { WebviewMessage } from "./shared/types"

let mirror: MirrorService | null = null

export function activate(context: vscode.ExtensionContext): void {
  const storage = new StorageService(context)
  mirror = new MirrorService(context)
  storage.setMirror(mirror)
  mirror.start()

  const tracker = new ActivityTracker(context, storage)
  storage.setSessionDiscardHook(() => tracker.discardCurrentSession())

  tracker.start()
  // A note found after the dashboard opened (a capture hitting its cap a minute
  // in) is pushed straight away, not left for the next settings change.
  context.subscriptions.push(lineNotes.onChange(() => {
    if (DashboardPanel.currentPanel) sendSettings(storage, DashboardPanel.currentPanel)
  }))
  storage.updateStreak()
  storage.updateProjectStreak(storage.getCurrentProjectId())
  storage.refreshProjectStreaks()

  // Prompt for a daily target once, for anyone who has never chosen one. The
  // default moved 5 → 20 in v0.4.0, so this also covers existing installs whose
  // visible streak chain is about to recompute against the higher target.
  // `rabbithole:targetPrompted` is already true everywhere and cannot carry it.
  const hasMigrated = context.globalState.get<boolean>("rabbithole:targetDefaultMigrated")
  const inspected = vscode.workspace
    .getConfiguration("rabbithole")
    .inspect<number>("dailyTargetMinutes")
  const neverChosen = inspected?.globalValue === undefined
    && inspected?.workspaceValue === undefined
    && inspected?.workspaceFolderValue === undefined
  if (!hasMigrated && neverChosen) {
    context.globalState.update("rabbithole:targetDefaultMigrated", true)
    setTimeout(() => {
      vscode.window.showInputBox({
        title: "Rabbit Hole — Daily Coding Target",
        prompt: "Set your daily active-coding target. Days that reach it extend your streak.",
        placeHolder: "Minutes per day (default 20)",
        validateInput: v => {
          if (!v.trim()) return null
          const n = parseInt(v)
          return isNaN(n) || n < 1 || n > 1440 ? "Enter a number of minutes between 1 and 1440" : null
        },
      }).then(value => {
        if (!value?.trim()) return
        const mins = parseInt(value)
        if (!isNaN(mins) && mins >= 1 && mins <= 1440) {
          vscode.workspace
            .getConfiguration("rabbithole")
            .update("dailyTargetMinutes", mins, vscode.ConfigurationTarget.Global)
        }
      })
    }, 2000)
  }

  // Status bar item
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100)
  statusBar.command = "rabbithole.openDashboard"
  statusBar.tooltip = "Rabbit Hole — click to open dashboard"

  const refreshStatusBar = () => {
    statusBar.text = statusText(storage.getGlobalToday().activeTime, getDailyTargetMs())
    statusBar.color = tracker.isActivelyTracking ? "#22c55e" : undefined
  }

  refreshStatusBar()
  statusBar.show()
  context.subscriptions.push(statusBar)

  // The message handler is attached once, when the panel is created; attaching
  // it on every reveal handled each later message (exports, backups) twice.
  const openDashboard = (exportDialog = false): void => {
    const existing = DashboardPanel.currentPanel
    DashboardPanel.createOrShow(context)
    const panel = DashboardPanel.currentPanel
    if (!panel) return
    if (panel !== existing) panel.onMessage((msg: unknown) => handleMessage(msg as WebviewMessage, storage, panel))
    if (exportDialog) panel.openExportWhenReady()
  }

  // Activity Bar sidebar: it sends "ready" when it loads or is shown again
  const miniPanel: MiniPanel = new MiniPanel(context.extensionUri, msg =>
    handleMiniMessage(msg, storage, miniPanel, openDashboard))
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(MiniPanel.viewId, miniPanel))

  // The year grid ends today; when the date changes the open dashboard needs a new one.
  let yearDay = dateKey(new Date())

  // Live update interval — update streak, push to dashboard, refresh status bar & mini panel
  const interval = setInterval(() => {
    storage.updateStreak()
    storage.updateProjectStreak(storage.getCurrentProjectId())
    // the mirror publishes every project's cached streak, not just the open one's
    storage.refreshProjectStreaks()
    refreshStatusBar()
    if (miniPanel.visible) postMini(storage, miniPanel)
    if (DashboardPanel.currentPanel) {
      const panel = DashboardPanel.currentPanel
      panel.postMessage({ type: "live", ...buildLive(storage, new Date()) })
      const day = dateKey(new Date())
      if (day !== yearDay) {
        yearDay = day
        postYear(storage, panel)
      }
    }
  }, 10_000)

  // Settings edited in settings.json or the Settings UI (not just from the
  // dashboard) must reach the open webviews — the CRT settings especially.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (DashboardPanel.currentPanel) {
        onConfigChanged(section => e.affectsConfiguration(section), storage, DashboardPanel.currentPanel)
      }
      if (miniPanel.visible) onMiniConfigChanged(section => e.affectsConfiguration(section), storage, miniPanel)
    })
  )

  // rabbithole.clockFormat "auto" follows the system's 12/24-hour setting. It is
  // read at start-up and again when the window regains focus (the user may have
  // just changed it; one cheap command, at most every 5 s); open views redraw if it changed.
  systemClock.setUi(vscode.env.remoteName, vscode.env.language)
  let clockReadAt = 0
  const readSystemClock = (): void => {
    if (Date.now() - clockReadAt < 5_000) return
    clockReadAt = Date.now()
    systemClock.refresh().then(changed => {
      if (!changed) return
      if (DashboardPanel.currentPanel) sendSettings(storage, DashboardPanel.currentPanel)
      if (miniPanel.visible) sendSettings(storage, miniPanel)
    }, () => { /* detectSystemH12 never rejects; the locale answer stays */ })
  }
  readSystemClock()
  context.subscriptions.push(vscode.window.onDidChangeWindowState(st => { if (st.focused) readSystemClock() }))

  context.subscriptions.push(
    vscode.commands.registerCommand("rabbithole.openDashboard", () => openDashboard()),

    { dispose: () => clearInterval(interval) }
  )
}

export function deactivate(): Thenable<void> | undefined {
  // Returned so VS Code waits for the last debounced mirror write to land.
  const pending = mirror?.dispose()
  mirror = null
  return pending
}
