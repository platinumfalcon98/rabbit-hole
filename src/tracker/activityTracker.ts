import * as vscode from "vscode"
import * as nodeFs from "fs"
import * as nodePath from "path"
import { ActivitySession } from "../shared/types"
import { SESSION_EXPIRY_MS, getIdleThresholdMs } from "../shared/config"
import { StorageService, dateKey } from "./storageService"
import { detectProject, clearDetectionCache } from "./projectDetector"
import { LineDelta, LineHashes, LineLedger, LedgerSnapshot, hashLines } from "./lineLedger"
import { dropYesterday, keepYesterday, ledgerFile, loadLedger, loadYesterday, pruneLedgers, saveLedger, yesterdayFile } from "./ledgerStore"
import { captureFile, pruneCaptures } from "./captureStore"
import { Day, DayOutcome, startDay } from "./dayCapture"
import { Git } from "./gitBaseline"
import { lineNotes } from "./lineNotes"
import { AgentSpan, ENGAGE_GRACE_MS, changedLines } from "./agentSpan"
import {
  EXCLUDED_LANGUAGE_IDS, WorktreeInfo, isExcludedPath, isGitOpSignal, isGitPath, isUnder, isWorktreeListSignal, languageForFile,
  normalizePath, registerWorktree, worktreeInfo,
} from "./pathRules"
import { WindowClaims, claimKey, ownsWatched, sharedToday } from "./windowClaims"

// Language for a document open in an editor, or undefined if it should not be
// counted. The FileSystemWatcher path applies these same exclusions before
// recording; without this the editor path would silently credit time to
// generated files and to anything under node_modules/dist/out.
function trackableLanguage(doc: vscode.TextDocument): string | undefined {
  // Only documents backed by a real file on disk. VS Code opens virtual ones
  // for diff views, output panels, settings editors and untitled buffers, and
  // onDidChangeTextDocument fires for them exactly like any other document.
  //
  // The git extension's diff views are the case that made this necessary: they
  // use scheme "git" with a path of "<realfile>.git", so opening a diff
  // recorded churn against a file named "README.md.git" that has never existed.
  // Every such row also carried language "plaintext", which is what a
  // git-scheme document reports. The FileSystemWatcher path has always had this
  // check (see onWatcherEvent); the editor path never did.
  if (doc.uri.scheme !== "file") return undefined
  if (EXCLUDED_LANGUAGE_IDS.has(doc.languageId)) return undefined
  if (isExcludedPath(doc.uri.fsPath)) return undefined
  return doc.languageId
}

const MEASURE_DEBOUNCE_MS = 2_000      // let agents finish streaming writes; let typing pause
const GIT_OP_SUPPRESS_MS = 5_000       // ignore file churn around checkout/pull/merge
const PROGRAMMATIC_SCROLL_MS = 500     // a scroll this soon after an editor switch, an extension's cursor move or a document change is theirs, not the user's
const EXTERNAL_MAX_FILE_BYTES = 5 * 1024 * 1024
const CATCH_UP_MAX = 20_000
const CAPTURE_PRUNE_MS = 30 * 86_400_000 // other workspaces' captures
const DISCOVERY_DEBOUNCE_MS = 2_000    // `git worktree add` writes several files under .git/worktrees/<name>

function uuidSimple(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0
    const v = c === "x" ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

// The day `t` fell on when it is not the day of `now`, else undefined (today).
function pastDay(t: number, now: number): string | undefined {
  const d = dateKey(new Date(t))
  return d !== dateKey(new Date(now)) ? d : undefined
}

export class ActivityTracker {
  private currentSession: ActivitySession | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private expiryTimer: ReturnType<typeof setTimeout> | null = null
  private checkpointInterval: ReturnType<typeof setInterval> | null = null

  // Active time tracking
  private activeTimeAccumulated = 0  // ms from completed active intervals
  private activeIntervalStart = 0    // start of current active interval
  private isPaused = false           // true when idle/blur has paused the session
  private isWindowFocused = false    // blur pauses once; without this, later background events would resume
  // When the idle timer is due, and when the session paused. Timers don't run
  // while the machine sleeps, so after a wake the first event sees Date.now()
  // hours past the deadline; these let it end the work where it really ended
  // instead of crediting the whole sleep (2026-11-03: 18 h recorded overnight).
  private idleDeadline: number | null = null
  private pausedAt: number | null = null

  // Language time tracking
  private languageCurrent = ""
  private languageIntervalStart = 0
  private span = new AgentSpan()     // language time held while an agent works — see agentSpan.ts
  private lastProgrammatic = 0       // last editor switch / extension cursor move / document change

  private lastLanguage = ""

  // Line accounting (typing, agent edits, worktrees) — see lineLedger.ts
  private ledger = new LineLedger()
  private measureTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private seenAt = new Map<string, number>()   // path → when its pending change was first seen
  private measuring = new Map<number, number>() // in-flight measures → when their change was seen
  private measureIds = 0
  private pendingCreates = new Set<string>()
  private worktreeCopies = new Map<string, Set<string>>() // main-checkout path → worktree paths seen
  private lastGitOpTime = 0
  private ledgerPath: string | undefined   // today's snapshots on disk (see restoreLedger)
  private ledgerSaved = -1                 // ledger.changes() at the last save
  private day: Day | null = null           // today's morning store (see beginDay)
  private dayRoots: string[] = []          // the workspace folders today's capture covers
  private stopped = false                  // after stop(), nothing credits or touches the ledger
  private dayKey = ""
  private dayDone: Promise<void> = Promise.resolve() // capture + catch-up; tests await it
  private restoredPaths: string[] = []     // files in today's snapshot, re-measured by catch-up
  private gitMarks: Record<string, string> = {}
  private recoveryPending = new Set<string>()
  private recoveryPrepared: Day | null = null
  private ledgerMetadataSaved = ""
  private checkedWorktrees = new Set<string>()
  // Linked worktrees outside the workspace (`git worktree list`): watched like
  // workspace files, credited to the main checkout — see discoverWorktrees.
  private siblings = new Map<string, { root: string; watcher: vscode.Disposable }>() // normalised root →
  private discovery: Promise<void> = Promise.resolve()
  private discoveryTimer: ReturnType<typeof setTimeout> | null = null
  private claims: WindowClaims | null = null // which window counts a shared worktree — see windowClaims.ts
  private inflight = new Map<string, Promise<void>>() // one measure() per file at a time
  private gitInstance: Git | null = null

  // Project tracking
  private currentProjectId = ""
  private folderProjects = new Map<string, string>() // folder URI → projectId

  private readonly subscriptions: vscode.Disposable[] = []

  constructor(
    private context: vscode.ExtensionContext,
    private storage: StorageService
  ) {}

  get isActivelyTracking(): boolean {
    return this.currentSession !== null && !this.isPaused
  }

  start(): void {
    this.initProjects()
    this.storage.closeStaleSessions()
    // Before any priming or measuring: a restored morning photo must win over
    // the current content an open document would prime with.
    this.restoreLedger()
    this.initClaims()
    // The morning store answers first sightings; its catch-up measures what
    // changed while VS Code was closed. Started before priming: priming asks it.
    this.beginDay(new Date(), true)
    // Catch-up waits for it (see beginDay), so restored worktree paths map.
    this.discovery = this.discoverWorktrees()

    this.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument(e => this.onTextChange(e)),
      vscode.workspace.onDidOpenTextDocument(d => void this.primeDocument(d)),
      vscode.window.onDidChangeWindowState(s => this.onWindowState(s)),
      vscode.window.onDidChangeActiveTextEditor(e => this.onEditorChange(e)),
      vscode.window.onDidChangeActiveTerminal(() => this.onActivity()),
      vscode.window.onDidChangeTextEditorVisibleRanges(e => {
        // A reveal (an agent tool opening a diff), an editor switch or a
        // document reload scrolls too; only a scroll on its own is the user.
        if (e.textEditor === vscode.window.activeTextEditor &&
            Date.now() - this.lastProgrammatic > PROGRAMMATIC_SCROLL_MS) this.onEngagement()
        this.onActivity()
      }),
      vscode.window.onDidChangeTextEditorSelection(e => {
        // Only the user's own cursor moves. Extensions (agent tools revealing a
        // diff) move it with kind Command or none. Engagement only — a cursor
        // move is not activity, so active time is unchanged by this listener.
        if (e.kind === vscode.TextEditorSelectionChangeKind.Keyboard ||
            e.kind === vscode.TextEditorSelectionChangeKind.Mouse) this.onEngagement()
        else this.lastProgrammatic = Date.now()
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(e => this.onWorkspaceFoldersChange(e)),
    )
    this.initExternalWatcher()
    for (const d of vscode.workspace.textDocuments) void this.primeDocument(d)
    this.context.subscriptions.push(
      ...this.subscriptions,
      { dispose: () => this.stop() }
    )

    // Checkpoint every 10s so storage stays fresh for status bar / dashboard.
    // The snapshot save sits outside saveCheckpoint, which skips paused
    // sessions — exactly when a background agent is editing files.
    this.checkpointInterval = setInterval(() => {
      this.pauseIfIdlePast()
      this.checkDay()
      this.persistLedger()
      this.saveCheckpoint()
    }, 10_000)

    this.isWindowFocused = vscode.window.state.focused
    if (vscode.window.state.focused) {
      this.startSession()
    }
  }

  stop(): void {
    // Catch-up, waiting primes and in-flight measures must not credit after the
    // final persist below: after a reload they would be counted again.
    this.stopped = true
    if (this.checkpointInterval !== null) {
      clearInterval(this.checkpointInterval)
      this.checkpointInterval = null
    }
    for (const timer of this.measureTimers.values()) clearTimeout(timer)
    this.measureTimers.clear()
    this.seenAt.clear()
    if (this.discoveryTimer !== null) clearTimeout(this.discoveryTimer)
    this.discoveryTimer = null
    for (const s of this.siblings.values()) s.watcher.dispose()
    this.publishClaim(true)
    this.persistLedger()
    this.endSession()
    for (const d of this.subscriptions) d.dispose()
  }

  private initProjects(): void {
    const folders = vscode.workspace.workspaceFolders ?? []
    for (const folder of folders) {
      const meta = detectProject(folder)
      this.storage.registerProject(meta)
      this.folderProjects.set(folder.uri.toString(), meta.id)
    }
    // Primary project is the first folder (or stays empty if no folders)
    const primary = folders[0]
    if (primary) {
      const meta = detectProject(primary)
      this.currentProjectId = meta.id
      this.storage.setCurrentProject(meta.id)
    }
  }

  private resolveProjectForUri(uri: vscode.Uri): string {
    const folder = vscode.workspace.getWorkspaceFolder(uri)
    if (folder) {
      const key = folder.uri.toString()
      if (this.folderProjects.has(key)) return this.folderProjects.get(key)!
      // New folder not yet registered (edge case)
      const meta = detectProject(folder)
      this.storage.registerProject(meta)
      this.folderProjects.set(key, meta.id)
      return meta.id
    }
    // File outside any workspace folder — fall back to current project
    return this.currentProjectId
  }

  private onWorkspaceFoldersChange(e: vscode.WorkspaceFoldersChangeEvent): void {
    for (const folder of e.added) {
      const meta = detectProject(folder)
      this.storage.registerProject(meta)
      this.folderProjects.set(folder.uri.toString(), meta.id)
    }
    // Removed folders: keep historical data, just clean the in-memory map
    for (const folder of e.removed) {
      this.folderProjects.delete(folder.uri.toString())
    }
    this.scheduleDiscovery()
    // Update primary project if the active editor's project is no longer valid
    const activeEditor = vscode.window.activeTextEditor
    if (activeEditor) {
      const pid = this.resolveProjectForUri(activeEditor.document.uri)
      if (pid !== this.currentProjectId) {
        this.endSession()
        this.currentProjectId = pid
        this.storage.setCurrentProject(pid)
      }
    }
  }

  // `byAgent`: the activity is an agent's write, not the user — a session it
  // starts or resumes gets no grace, so its time is held for the agent at once.
  private onActivity(byAgent = false): void {
    // Background agents writing files (and disk rewrites of open documents) fire
    // activity events while the window is blurred; counting them would accrue
    // active time for a minimised editor. File/line stats are recorded separately.
    if (!this.isWindowFocused) return
    this.pauseIfIdlePast()
    this.clearIdleTimer()
    // Paused for longer than the expiry (the machine slept, so the expiry timer
    // never ran): that session is over; this activity opens a new one.
    if (this.currentSession && this.isPaused && this.pausedAt !== null &&
        Date.now() >= this.pausedAt + SESSION_EXPIRY_MS) {
      this.clearExpiryTimer()
      this.expireSession()
    }
    if (!this.currentSession) {
      this.startSession(byAgent)
      return
    }
    if (this.isPaused) {
      // Resume from pause — clear expiry, restart active + language intervals
      this.clearExpiryTimer()
      const now = Date.now()
      this.activeIntervalStart = now
      this.languageIntervalStart = now
      this.span.engage(byAgent ? now - ENGAGE_GRACE_MS : now)
      this.isPaused = false
    }
    this.resetIdleTimer()
  }

  // The user is in an editor: close any held span — it is credited by what the
  // agent edited once the measures of changes seen before now have run — then
  // start a new grace. Cheap per keystroke: nothing is flushed unless a span is
  // actually holding. Not activity: callers that are activity call onActivity.
  private onEngagement(): void {
    this.pauseIfIdlePast()
    if (!this.currentSession || this.isPaused || !this.isWindowFocused) return
    const now = Date.now()
    if (this.span.holding(now)) {
      this.splitAtMidnight()
      this.flushLanguageTime(now)
    }
    this.span.engage(now)
    this.settleSpan()
  }

  private onTextChange(e: vscode.TextDocumentChangeEvent): void {
    if (e.contentChanges.length === 0) return
    this.lastProgrammatic = Date.now()
    this.onActivity()
    const language = trackableLanguage(e.document)
    // Typing still counts as activity (above), but generated and excluded files
    // contribute no language time and no file stats.
    if (!language) return
    this.lastLanguage = language
    // Measured from the document text after a pause, never from contentChanges:
    // VS Code reports a reload from disk as ONE replace spanning the first to the
    // last changed line, which scored a two-line agent edit as thousands.
    this.scheduleMeasure(e.document.uri, language)
  }

  // A document opening (or a tab restored at start-up). A file the ledger has
  // not seen is asked of the morning store first: if its midnight content is
  // known, the file is measured (catch-up rules: no time) so a change made
  // today while it was unseen is credited instead of primed away, through
  // measure()'s own guards (git-op suppression, worktree merges, deletion,
  // per-file serialisation). Otherwise its content is its baseline, so its
  // first edit is measurable.
  private async primeDocument(doc: vscode.TextDocument): Promise<void> {
    const language = trackableLanguage(doc)
    if (!language || this.stopped) return
    this.checkDay()
    const path = doc.uri.fsPath
    if (this.pendingCreates.has(path)) return // a just-created file: let the create be counted
    const capture = this.day
    if (capture?.restarting && this.dayRoots.some(r => isUnder(path, r))) {
      this.prepareRecovery(capture, await capture.done)
      if (this.stopped) return
    }
    // Outside every capture folder and watched worktree the store can only say
    // "unknown": prime at once.
    const inCapture = !!capture && this.dayRoots.some(r => isUnder(path, r))
    const inStore = inCapture || (!!capture && !!this.siblingOf(path))
    let morning = this.ledger.has(path) || !inStore ? undefined : await this.morningFor(path)
    // A tab restored at start-up opens while the capture is still hashing; its
    // file, if dirty, is pending and answers "unknown". Priming it now would
    // make its closed-period edit the baseline, so ask again once the capture
    // has reached it. Edits in the meantime go through measure() as usual.
    if (!morning && inCapture && capture && !this.ledger.has(path)) {
      await capture.done.catch(() => undefined)
      if (this.day === capture && !this.ledger.has(path)) morning = await this.morningFor(path)
    }
    if (this.stopped) return
    this.checkDay()
    if (this.day !== capture) return this.primeDocument(doc)
    if (this.pendingCreates.has(path)) return // became a create while the store answered
    if (morning && !this.ledger.has(path)) {
      // Content equal to morning observes as a zero delta and tracks the file,
      // so no separate prime is needed.
      void this.runMeasure(doc.uri, language, true)
      return
    }
    this.ledger.prime(path, hashLines(doc.getText()), dateKey(new Date()))
  }

  private onWindowState(state: vscode.WindowState): void {
    // Must precede the dispatch below — onActivity() bails out on a stale false.
    this.isWindowFocused = state.focused
    if (!state.focused) {
      this.pauseSession()
    } else {
      this.onActivity()
    }
  }

  private onEditorChange(editor: vscode.TextEditor | undefined): void {
    this.pauseIfIdlePast()
    this.lastProgrammatic = Date.now()
    if (editor) {
      // Empty when the document is excluded — flushLanguageTime credits nothing
      // live for it; time past the grace is held and goes to an agent's edited
      // languages, or nowhere.
      const newLanguage = trackableLanguage(editor.document) ?? ""
      const newProjectId = this.resolveProjectForUri(editor.document.uri)

      if (newProjectId !== this.currentProjectId && this.currentProjectId !== "") {
        // Project changed — close current session, switch project, start fresh
        this.endSession()
        this.currentProjectId = newProjectId
        this.storage.setCurrentProject(newProjectId)
      } else if (newLanguage !== this.languageCurrent && this.currentSession) {
        // Paused: nothing to flush, but the resume below must credit the new
        // editor, not the one in front when the session paused.
        if (!this.isPaused) {
          this.splitAtMidnight() // pre-midnight time to yesterday, before the flush
          this.flushLanguageTime(Date.now())
        }
        this.languageCurrent = newLanguage
      }

      this.lastLanguage = newLanguage
      this.onActivity()
    }
  }

  private startSession(byAgent = false): void {
    if (this.currentSession) return
    if (!this.currentProjectId) return
    const now = Date.now()
    this.activeIntervalStart = now
    this.activeTimeAccumulated = 0
    this.isPaused = false
    this.pausedAt = null
    const activeDoc = vscode.window.activeTextEditor?.document
    const activeLang = activeDoc ? (trackableLanguage(activeDoc) ?? "") : this.lastLanguage
    this.languageCurrent = activeLang
    this.lastLanguage = activeLang
    this.languageIntervalStart = now
    this.span.engage(byAgent ? now - ENGAGE_GRACE_MS : now)
    this.currentSession = {
      id: uuidSimple(),
      startTime: now,
      endTime: null,
      duration: 0,
      activeTime: 0,
    }
    this.resetIdleTimer()
  }

  // Pause: freeze active time accumulation, start expiry countdown.
  // Called by idle timer firing OR window blur.
  private pauseSession(): void {
    this.clearIdleTimer()
    if (!this.currentSession || this.isPaused) return
    const now = Date.now()
    // Normally now. After a sleep, the idle deadline that passed while asleep:
    // the work stopped there, and the day it fell on gets it.
    const end = this.idleDeadline !== null && this.idleDeadline < now
      ? Math.max(this.idleDeadline, this.activeIntervalStart)
      : now
    this.splitAtMidnight(end)
    const date = pastDay(end, now)
    this.flushLanguageTime(end, date)
    this.span.close(end)
    // Asleep across midnight: no measures are pending from the old day to wait for.
    if (date) this.creditSpan(this.span.resolve(), date)
    else this.settleSpan()
    this.activeTimeAccumulated += end - this.activeIntervalStart
    this.closeInterval(end)
    this.isPaused = true
    this.pausedAt = end
    this.currentSession!.activeTime = this.activeTimeAccumulated
    this.writeSession(this.currentSession!, date)
    // After the full expiry period, close the session entirely
    this.expiryTimer = setTimeout(() => this.expireSession(), Math.max(0, end + SESSION_EXPIRY_MS - now))
  }

  // An active session whose idle deadline has passed without the idle timer
  // running — the machine slept. Pause it at the deadline before anything else
  // reads `now` as the end of the active interval.
  private pauseIfIdlePast(): void {
    if (this.currentSession && !this.isPaused && this.idleDeadline !== null && Date.now() > this.idleDeadline) {
      this.pauseSession()
    }
  }

  // When a paused session ends: now, or its expiry if that passed while asleep.
  private sessionEnd(now: number): number {
    return this.isPaused && this.pausedAt !== null ? Math.min(now, this.pausedAt + SESSION_EXPIRY_MS) : now
  }

  private writeSession(session: ActivitySession, date: string | undefined): void {
    if (date) this.storage.appendSessionToDate(session, date)
    else this.storage.appendSession(session)
  }

  // Expiry: session stayed idle for the full expiry duration — close it.
  // Next activity will open a fresh session.
  private expireSession(): void {
    if (!this.currentSession) return
    const now = Date.now()
    const end = this.sessionEnd(now)
    this.splitAtMidnight(end)
    const session = this.currentSession!
    session.endTime = end
    session.duration = end - session.startTime
    // activeTime already set: either flushed by pauseSession, or set by splitAtMidnight
    this.writeSession(session, pastDay(end, now))
    this.currentSession = null
    this.isPaused = false
    this.pausedAt = null
    this.activeTimeAccumulated = 0
  }

  // End: explicitly close an active or paused session (extension deactivate or project switch).
  private endSession(): void {
    this.pauseIfIdlePast()
    this.clearIdleTimer()
    this.clearExpiryTimer()
    if (!this.currentSession) return
    const now = Date.now()
    const end = this.sessionEnd(now)
    this.splitAtMidnight(end)
    const session = this.currentSession!
    session.endTime = end
    session.duration = end - session.startTime
    if (!this.isPaused) {
      this.flushLanguageTime(now)
      this.resolveSpan()
      this.activeTimeAccumulated += now - this.activeIntervalStart
      this.closeInterval(now)
    }
    session.activeTime = this.activeTimeAccumulated
    this.writeSession(session, pastDay(end, now))
    this.currentSession = null
    this.isPaused = false
    this.pausedAt = null
    this.activeTimeAccumulated = 0
  }

  // Drop the in-memory session WITHOUT writing it. Called when the user deletes
  // the data that session belongs to: endSession() would flush the very
  // activeTime they just cleared, and saveCheckpoint() re-creates today's log
  // from it within 10s — which is why clearing the currently-open project
  // appeared to clear past dates but not today. Already-written time is
  // untouched; this only ends the session, and the next activity opens a fresh one.
  discardCurrentSession(): void {
    this.clearIdleTimer()
    this.clearExpiryTimer()
    this.currentSession = null
    this.isPaused = false
    this.pausedAt = null
    this.idleDeadline = null
    this.activeTimeAccumulated = 0
    this.activeIntervalStart = 0
    this.languageCurrent = ""
    this.languageIntervalStart = 0
    this.span.reset()
  }

  // Write live activeTime + language time to storage so status bar / dashboard stays fresh.
  private saveCheckpoint(): void {
    this.pauseIfIdlePast()
    if (!this.currentSession || this.isPaused) return
    this.splitAtMidnight()
    const now = Date.now()
    this.flushLanguageTime(now)
    this.currentSession!.activeTime = this.activeTimeAccumulated + (now - this.activeIntervalStart)
    this.storage.appendSession(this.sessionSnapshot(now))
  }

  // The session as written mid-flight: its closed active intervals plus the open
  // one up to `now`. A copy, so the open interval never joins the closed list.
  private sessionSnapshot(now: number): ActivitySession {
    const s = this.currentSession!
    const open: [number, number][] = !this.isPaused && now > this.activeIntervalStart
      ? [[this.activeIntervalStart, now]]
      : []
    return { ...s, intervals: [...(s.intervals ?? []), ...open] }
  }

  // Record the active interval that just ended. The tape and target-met time
  // read these so idle stretches inside a session (a blur, the 60-minute expiry
  // tail) are not drawn as work.
  private closeInterval(now: number): void {
    if (!this.currentSession || now <= this.activeIntervalStart) return
    const list = this.currentSession.intervals ?? (this.currentSession.intervals = [])
    list.push([this.activeIntervalStart, now])
  }

  // If the current session started on a previous calendar day, close it at midnight
  // and open a fresh session for today. `now` is earlier than the clock when a
  // pause is dated back to an idle deadline that passed while the machine slept.
  private splitAtMidnight(now = Date.now()): void {
    if (!this.currentSession) return

    const todayStart = new Date(now)
    todayStart.setHours(0, 0, 0, 0)
    const midnight = todayStart.getTime()

    const sessionDay = new Date(this.currentSession.startTime)
    sessionDay.setHours(0, 0, 0, 0)
    if (sessionDay.getTime() >= midnight) return

    const sd = new Date(this.currentSession.startTime)
    const sessionDateStr = `${sd.getFullYear()}-${String(sd.getMonth() + 1).padStart(2, "0")}-${String(sd.getDate()).padStart(2, "0")}`

    if (!this.isPaused && this.languageIntervalStart !== 0 && this.languageIntervalStart < midnight) {
      const live = this.span.take(this.languageCurrent, this.languageIntervalStart, midnight)
      if (live > 0 && this.languageCurrent) {
        this.storage.updateLanguageTimeForDate(this.languageCurrent, live, sessionDateStr)
        this.creditSessionLanguage(this.languageCurrent, live)
      }
      this.languageIntervalStart = midnight
    }
    // Held time belongs to the day it was held on, and to the session closing
    // here. The open span's edits carry on: post-midnight time is the same turn.
    this.creditSpan(this.span.resolve(true), sessionDateStr)

    const activeBeforeMidnight = this.isPaused
      ? this.activeTimeAccumulated
      : this.activeTimeAccumulated + (this.activeIntervalStart < midnight
          ? midnight - this.activeIntervalStart
          : 0)

    const openBeforeMidnight: [number, number][] = !this.isPaused && this.activeIntervalStart < midnight
      ? [[this.activeIntervalStart, midnight]]
      : []
    this.storage.appendSessionToDate(
      {
        ...this.currentSession,
        endTime: midnight,
        duration: midnight - this.currentSession.startTime,
        activeTime: activeBeforeMidnight,
        intervals: [...(this.currentSession.intervals ?? []), ...openBeforeMidnight],
      },
      sessionDateStr
    )

    this.currentSession = {
      id: uuidSimple(),
      startTime: midnight,
      endTime: null,
      duration: 0,
      activeTime: 0,
    }
    this.activeTimeAccumulated = 0
    this.activeIntervalStart = Math.max(this.activeIntervalStart, midnight)
    if (!this.isPaused) {
      this.languageIntervalStart = Math.max(this.languageIntervalStart, midnight)
    }
  }

  // Credit elapsed time to the current language — on the day log and on the
  // open session — and advance the interval start. Both get the same ms from
  // the same call, so a session's languages always sum to what it added to the
  // day's language totals. With no usable editor the language is "": nothing
  // is credited live, but time past the grace is still held, so an agent's
  // edits can claim it (creditSpan never writes "").
  private flushLanguageTime(now: number, date?: string): void {
    if (this.languageIntervalStart === 0) return
    const live = this.span.take(this.languageCurrent, this.languageIntervalStart, now)
    if (live > 0 && this.languageCurrent) {
      if (date) this.storage.updateLanguageTimeForDate(this.languageCurrent, live, date)
      else this.storage.updateLanguageTime(this.languageCurrent, live)
      this.creditSessionLanguage(this.languageCurrent, live)
    }
    this.languageIntervalStart = now
  }

  // Credit every held span to today: the session is ending. Same ms to the day
  // and the open session, so a session's languages still sum to what it added.
  private resolveSpan(): void {
    this.creditSpan(this.span.resolve())
  }

  // A closed span is credited once no change seen before its end is still
  // waiting to be measured (debounce, git status), so the agent's last writes
  // weight it. Called when a span closes and after every measure.
  private settleSpan(): void {
    const until = this.span.closedUntil()
    if (until === null) return
    for (const at of this.seenAt.values()) if (at <= until) return
    for (const at of this.measuring.values()) if (at <= until) return
    this.creditSpan(this.span.settle())
  }

  // "" is time held with no usable editor: it goes to a language only if edits
  // claimed it (allocate shares it out); left over, it stays in the day total.
  private creditSpan(allocation: [string, number][], date?: string): void {
    for (const [language, ms] of allocation) {
      if (!language) continue
      if (date) this.storage.updateLanguageTimeForDate(language, ms, date)
      else this.storage.updateLanguageTime(language, ms)
      this.creditSessionLanguage(language, ms)
    }
  }

  private creditSessionLanguage(language: string, ms: number): void {
    if (!this.currentSession) return
    const langs = this.currentSession.languages ?? (this.currentSession.languages = {})
    langs[language] = (langs[language] ?? 0) + ms
  }

  // ── Line measurement ──────────────────────────────────────────────────────
  // Every content change — typing, an agent editing an open or unopened file,
  // a file appearing or disappearing — goes through one debounced measure(),
  // which diffs the file's current lines against its start-of-day content.
  // The watcher exists because onDidChangeTextDocument only fires for open
  // documents: agents (Claude Code, etc.) edit files without opening them.

  private initExternalWatcher(): void {
    const watcher = vscode.workspace.createFileSystemWatcher("**/*")
    this.subscriptions.push(
      watcher,
      watcher.onDidCreate(uri => this.onWatcherEvent(uri, true)),
      watcher.onDidChange(uri => this.onWatcherEvent(uri, false)),
      watcher.onDidDelete(uri => this.onWatcherEvent(uri, false)),
    )
  }

  private onWatcherEvent(uri: vscode.Uri, isCreate: boolean): void {
    if (uri.scheme !== "file") return
    if (isGitPath(uri.path)) {
      if (isGitOpSignal(uri.path)) this.lastGitOpTime = Date.now()
      if (isWorktreeListSignal(uri.path)) this.scheduleDiscovery()
      return
    }
    if (isExcludedPath(uri.fsPath)) return
    const language = languageForFile(uri.path.slice(uri.path.lastIndexOf("/") + 1))
    if (!language) return
    if (isCreate) this.pendingCreates.add(uri.fsPath)
    this.scheduleMeasure(uri, language)
  }

  private scheduleMeasure(uri: vscode.Uri, language: string): void {
    const key = uri.fsPath
    const existing = this.measureTimers.get(key)
    if (existing) clearTimeout(existing)
    if (!this.seenAt.has(key)) this.seenAt.set(key, Date.now())
    this.measureTimers.set(key, setTimeout(() => {
      this.measureTimers.delete(key)
      const seen = this.seenAt.get(key)
      this.seenAt.delete(key)
      void this.runMeasure(uri, language, false, seen)
    }, MEASURE_DEBOUNCE_MS))
  }

  // `seen`: when the change being measured was first seen — an agent edit
  // weights the span it happened in, not the one it was measured in.
  private async measure(uri: vscode.Uri, language: string, catchUp = false, seen?: number): Promise<void> {
    if (this.stopped) return
    this.checkDay()
    const day = this.day
    const dayKey = dateKey(new Date())
    const path = uri.fsPath
    if (day && (day.restarting || this.restoredPaths.length > 0) && this.dayRoots.some(r => isUnder(path, r))) {
      this.prepareRecovery(day, await day.done)
      if (this.stopped) return
      this.checkDay()
      if (this.day !== day) return this.measure(uri, language, catchUp, seen)
    }
    const isCreate = this.pendingCreates.delete(path)
    const uriStr = uri.toString()
    const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uriStr && !d.isClosed)
    // First sighting of a pre-existing file: its midnight content, if anything holds it.
    const morning = !isCreate && !this.ledger.has(path) ? await this.morningFor(path) : undefined

    let hashes: LineHashes
    let fromDisk: boolean // false only for unsaved typing in an open buffer
    if (doc) {
      const docLanguage = trackableLanguage(doc)
      if (!docLanguage) return
      language = docLanguage
      // VS Code keeps a deleted file's tab open ("(deleted)") with its old
      // text; measuring that buffer would never record the deletion, and a temp
      // file an agent created, you opened, and the agent deleted kept its lines.
      hashes = (await this.exists(path)) ? hashLines(doc.getText()) : []
      fromDisk = !doc.isDirty
    } else {
      const text = await this.readText(uri)
      if (text === null) return                                // too large or unreadable: skip, never "delete"
      if (text === undefined && !this.ledger.has(path) && !morning) return // deleted, never seen, morning unknown
      hashes = text === undefined ? [] : hashLines(text)
      fromDisk = true
    }

    const wt = worktreeInfo(path)
    if (wt) this.rememberWorktreeCopy(wt.mainPath, path)
    if (wt && day && !this.checkedWorktrees.has(normalizePath(wt.root))) {
      const repo = await day.store.repoFor(path).catch(() => null)
      if (this.stopped) return
      if (this.day !== day) return this.measure(uri, language, catchUp, seen)
      this.prepareRepoRecovery(wt.root, repo?.operation)
      this.checkedWorktrees.add(normalizePath(wt.root))
    }
    // A file appearing in a worktree starts as the main checkout's copy, so
    // `git worktree add` itself is not authorship.
    const seed = isCreate && wt ? await this.readHashes(wt.mainPath) : undefined
    const recovering = this.recoveryPending.has(normalizePath(path))
    // Another window counts this worktree: absorb, so this ledger stays current
    // and nothing is credited twice if that window closes.
    const suppress = recovering || this.deferred(path) || (fromDisk && await this.isNonAuthored(path, hashes, wt))

    if (this.stopped) return // stop() ran while this measure was reading
    this.checkDay()
    if (this.day !== day || dateKey(new Date()) !== dayKey) {
      // The awaits may cross midnight. Re-read both content and morning from
      // the new day without leaving this path's serialised measure chain.
      if (isCreate) this.pendingCreates.add(path)
      return this.measure(uri, language, catchUp, seen)
    }
    // The write that starts or resumes the session is the agent's first edit of
    // it: stamp it after the resume, or it would fall before the new span.
    let editAt = seen ?? Date.now()
    if (!doc && !suppress && !catchUp) {
      const idle = !this.currentSession || this.isPaused
      this.onActivity(true)
      if (idle && this.currentSession && !this.isPaused) editAt = Date.now()
    }

    const prev = this.ledger.lastOf(path)
    const delta = this.ledger.observe(path, hashes, { day: dayKey, isCreate, seed, suppress, morning })
    // An agent's edit for the language-time split: changed on disk, authored,
    // live, in the project whose time this is (another root's files would
    // credit this project with languages it has no lines in). A save of
    // content already measured as typing changes nothing; a first sighting
    // counts only if its morning content is known and differs (or it is a
    // create) — with morning unknown an edit and a touch look the same.
    if (fromDisk && !suppress && !catchUp && this.projectFor(uri) === this.currentProjectId) {
      const lines = prev ? changedLines(prev, hashes) : delta ? delta.added + delta.deleted : 0
      if (lines > 0) this.span.edit(language, lines, editAt)
    }
    this.recoveryPending.delete(normalizePath(path))
    if (!delta) return
    this.credit(uri, language, delta)
  }

  // A disk-originated change that nobody authored: a checkout/merge/rebase in
  // progress, a worktree being removed, or a worktree's work landing in the main
  // checkout (merge, cherry-pick, fast-forward) — already credited live.
  private async isNonAuthored(path: string, hashes: LineHashes, wt: WorktreeInfo | null): Promise<boolean> {
    if (Date.now() - this.lastGitOpTime < GIT_OP_SUPPRESS_MS + MEASURE_DEBOUNCE_MS) return true
    if (wt) return !(await this.exists(wt.gitFile))
    if (hashes.length === 0) return false
    for (const copy of this.worktreeCopies.get(path) ?? []) {
      // Only a copy that was actually worked on is evidence of a merge. After
      // `git worktree add` every untouched copy equals main's original content,
      // so matching it would mistake an ordinary revert (undo to clean, Discard
      // Changes, `git stash`) for a merge — and credit the redo twice.
      if (!this.ledger.wasEdited(copy)) continue
      const theirs = this.ledger.lastPresent(copy)
      if (theirs && theirs.length === hashes.length && theirs.every((x, i) => x === hashes[i])) return true
    }
    return false
  }

  // A worktree file belongs to the project of its main-checkout file: a sibling
  // checkout is outside every workspace folder.
  private projectFor(uri: vscode.Uri): string {
    const wt = worktreeInfo(uri.fsPath)
    return this.resolveProjectForUri(wt ? vscode.Uri.file(wt.mainPath) : uri)
  }

  // ── Linked worktrees outside the workspace ────────────────────────────────
  // An agent working in `../repo-feature` (a `git worktree add` sibling) edits
  // files no workspace watcher sees, and its work reaches the main checkout
  // only through a pull or merge, which is suppressed. So every linked
  // worktree of the workspace's repositories is watched, its files credited
  // under the main-checkout path (as `.worktrees/<name>` always was), and its
  // first sightings compared against its own baseline through the morning
  // store. Re-run when `.git/worktrees/<name>` appears or goes.

  private scheduleDiscovery(): void {
    if (this.stopped) return
    if (this.discoveryTimer !== null) clearTimeout(this.discoveryTimer)
    this.discoveryTimer = setTimeout(() => {
      this.discoveryTimer = null
      this.discovery = this.discovery.then(() => this.discoverWorktrees())
    }, DISCOVERY_DEBOUNCE_MS)
  }

  private async discoverWorktrees(): Promise<void> {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === "file").map(f => f.uri.fsPath)
    const same = (a: string, b: string) => normalizePath(a) === normalizePath(b)
    const found = new Map<string, string>() // normalised root → fsPath
    for (const folder of folders) {
      const list = await this.gitClient().worktrees(folder).catch(() => null)
      if (this.stopped) return
      const mainRaw = list?.main
      if (!list || !mainRaw) continue
      // The workspace folder's own spelling when it is the main checkout, so
      // worktree rows land on the same rows as edits made there.
      const main = folders.find(f => same(f, mainRaw)) ?? vscode.Uri.file(mainRaw).fsPath
      for (const p of list.linked) {
        const root = vscode.Uri.file(p).fsPath
        // Inside the workspace it is already watched (and the two layouts map it).
        if (folders.some(f => same(f, root) || isUnder(root, f) || isUnder(f, root))) continue
        if (!nodeFs.existsSync(root)) continue // prunable: deleted without `git worktree remove`
        registerWorktree(root, main)
        found.set(normalizePath(root), root)
      }
    }
    if (this.stopped) return
    for (const [key, s] of this.siblings) {
      if (found.has(key)) continue
      s.watcher.dispose()
      this.siblings.delete(key)
    }
    for (const [key, root] of found) {
      if (this.siblings.has(key)) continue
      this.siblings.set(key, { root, watcher: this.watch(root) })
      if (this.day) this.addSiblingFolder(this.day, root)
    }
    this.publishClaim()
  }

  private watch(root: string): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), "**/*"))
    const subs = [
      watcher,
      watcher.onDidCreate(uri => this.onWatcherEvent(uri, true)),
      watcher.onDidChange(uri => this.onWatcherEvent(uri, false)),
      watcher.onDidDelete(uri => this.onWatcherEvent(uri, false)),
    ]
    return { dispose: () => subs.forEach(d => d.dispose()) }
  }

  // A linked worktree has no day-start capture: its first sightings resolve
  // through its own B (its uncommitted work at midnight counts today, as in
  // accepted limit 2).
  private addSiblingFolder(day: Day, root: string): void {
    day.store.addFolder(root)
    day.store.folderReady(root, "git")
  }

  private siblingOf(path: string): string | undefined {
    const key = normalizePath(path)
    for (const [root, s] of this.siblings) if (key.startsWith(root + "/")) return s.root
    return undefined
  }

  private initClaims(): void {
    const dir = this.context.globalStorageUri?.fsPath
    const folders = vscode.workspace.workspaceFolders ?? []
    if (!dir || folders.length === 0) return
    this.claims = new WindowClaims(nodePath.join(dir, "windows"), claimKey(folders.map(f => f.uri.toString())))
    this.claims.prune(dateKey(new Date()))
  }

  private publishClaim(closed = false): void {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === "file").map(f => f.uri.fsPath)
    this.claims?.publish(this.dayKey, folders, [...this.siblings.values()].map(s => s.root), closed)
  }

  private deferred(path: string): boolean {
    const root = this.siblingOf(path)
    if (!root || !this.claims) return false
    return !ownsWatched(root, this.claims, this.claims.others(this.dayKey))
  }

  // Another window counted something under this path today (see windowClaims.ts).
  private sharedToday(path: string): boolean {
    return !!this.claims && sharedToday(path, this.dayKey, this.claims.others(this.dayKey))
  }

  private rememberWorktreeCopy(mainPath: string, worktreePath: string): void {
    let set = this.worktreeCopies.get(mainPath)
    if (!set) this.worktreeCopies.set(mainPath, (set = new Set()))
    set.add(worktreePath)
  }

  // Today's line snapshots survive a restart, so the first agent edit to each
  // unopened file after reopening VS Code is still measured. Only a snapshot
  // written today is used — comparing against an older one would credit days of
  // changes to today. Edits made today while VS Code was closed DO count: they
  // happened today.
  private restoreLedger(): void {
    const dir = this.context.globalStorageUri?.fsPath
    const folders = vscode.workspace.workspaceFolders ?? []
    if (!dir || folders.length === 0) return
    this.ledgerPath = ledgerFile(dir, folders.map(f => f.uri.toString()))
    const midnight = new Date()
    midnight.setHours(0, 0, 0, 0)
    keepYesterday(this.ledgerPath, dateKey(new Date(midnight.getTime() - 1)))
    pruneLedgers(this.ledgerPath, midnight.getTime())
    const snapshot = loadLedger(this.ledgerPath)
    if (this.ledger.restore(snapshot, dateKey(new Date()))) {
      const s = snapshot as LedgerSnapshot
      this.restoredPaths = Object.keys(s.files)
      if (s.gitMarks && typeof s.gitMarks === "object") {
        this.gitMarks = Object.fromEntries(Object.entries(s.gitMarks).filter(([, v]) => typeof v === "string").map(([k, v]) => [normalizePath(k), v]))
      }
      if (Array.isArray(s.recoveryPending)) this.recoveryPending = new Set(s.recoveryPending.filter(p => typeof p === "string").map(p => normalizePath(p)))
    }
    this.ledgerSaved = this.ledger.changes()
  }

  // A new day's morning store: load today's capture or take it, in the
  // background. At start-up it also recovers yesterday's snapshot and runs the
  // catch-up; at midnight neither is needed (seen files roll over in the ledger,
  // and the capture reads unseen files as they were at midnight).
  private beginDay(now: Date, startUp: boolean): void {
    this.dayKey = dateKey(now)
    this.checkedWorktrees.clear()
    if (!startUp) {
      this.gitMarks = {}
      // recoveryPending survives: the rollover makes base = bag(last), and a
      // pending entry's last is still the pre-operation content, so its first
      // new-day observe must still be suppressed.
      this.restoredPaths = []
    }
    const dir = this.context.globalStorageUri?.fsPath
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === "file")
    if (!dir || folders.length === 0) { this.day = null; return }
    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const keys = folders.map(f => f.uri.toString())
    // The renamed snapshot sits beside today's, whose name restoreLedger derived
    // from ALL workspace folders; recomputing it over file folders only would
    // miss it in a multi-root window with a virtual folder.
    const yFile = this.ledgerPath ? yesterdayFile(this.ledgerPath) : null
    pruneCaptures(nodePath.join(dir, "ledger"), Date.now() - CAPTURE_PRUNE_MS)
    this.dayRoots = folders.map(f => f.uri.fsPath)
    if (!startUp) this.publishClaim()
    const day = startDay(this.dayRoots, this.dayKey, midnight.getTime(), {
      git: this.gitClient(),
      jsonPath: captureFile(dir, keys),
      yesterday: startUp && yFile ? loadYesterday(yFile, dateKey(new Date(midnight.getTime() - 1))) : null,
      note: text => lineNotes.add(this.dayKey, text),
    })
    this.day = day
    for (const s of this.siblings.values()) this.addSiblingFolder(day, s.root)
    this.dayDone = day.done.then(async outcome => {
      this.prepareRecovery(day, outcome)
      if (outcome.saved && yFile) dropYesterday(yFile)
      if (!startUp) return
      await this.discovery // restored worktree paths must map before they are measured
      if (this.day === day && !this.stopped) await this.catchUp(outcome.changed, day)
    }).catch(() => {})
  }

  private prepareRecovery(day: Day, outcome: DayOutcome): void {
    if (this.day !== day || this.stopped || this.recoveryPrepared === day) return
    this.recoveryPrepared = day
    const marks = outcome.gitMarks ?? {}
    const tops = Object.keys(marks).sort((a, b) => b.length - a.length)
    for (const raw of this.restoredPaths) {
      if (worktreeInfo(raw)) continue // checked against its own reflog when measured
      const top = tops.find(t => isUnder(raw, t))
      if ((top && marks[top] !== this.gitMarks[top]) || outcome.uncertainRoots?.some(r => isUnder(raw, r))) {
        this.recoveryPending.add(normalizePath(raw))
      }
    }
    // Keep lazy worktree markers until their own repo is checked, not the main
    // repo's marker. Otherwise an ordinary worktree edit is suppressed on every restart.
    this.gitMarks = { ...this.gitMarks, ...marks }
    for (const top of outcome.uncertainRoots ?? []) delete this.gitMarks[normalizePath(top)]
  }

  private prepareRepoRecovery(topRaw: string, mark: string | undefined): void {
    const top = normalizePath(topRaw)
    if (!mark || this.gitMarks[top] !== mark) {
      for (const p of this.restoredPaths) if (isUnder(p, top)) this.recoveryPending.add(normalizePath(p))
    }
    if (mark) this.gitMarks[top] = mark
  }

  private checkDay(now = new Date()): void {
    if (this.dayKey && dateKey(now) !== this.dayKey) this.beginDay(now, false)
  }

  // VS Code's own git when its extension reports one, else git on PATH.
  private gitClient(): Git {
    if (!this.gitInstance) {
      let gitPath = "git"
      try {
        const ext = vscode.extensions.getExtension("vscode.git")
        const p = ext?.isActive ? ext.exports?.getAPI?.(1)?.git?.path : undefined
        if (typeof p === "string" && p) gitPath = p
      } catch { /* fall back to PATH */ }
      this.gitInstance = new Git(gitPath)
    }
    return this.gitInstance
  }

  private async morningFor(fsPath: string): Promise<LineHashes | undefined> {
    if (this.sharedToday(fsPath)) return undefined // what the other window saw, it credited
    try {
      const m = await this.day?.store.lookup(fsPath)
      return m && m !== "unknown" ? m : undefined
    } catch {
      return undefined // a failed lookup is "unknown": today's behaviour
    }
  }

  private credit(uri: vscode.Uri, language: string, delta: LineDelta): void {
    const wt = worktreeInfo(uri.fsPath)
    this.storage.appendFileActivity(
      {
        path: wt?.mainPath ?? uri.fsPath, // worktree work is credited to the main-checkout file
        language,
        linesAdded: delta.added,
        linesDeleted: delta.deleted,
        lastModified: Date.now(),
      },
      this.projectFor(uri)
    )
  }

  // Files that may have changed since midnight while VS Code was closed. Lines
  // count; time does not (measure skips onActivity for catch-up).
  private async catchUp(changed: string[], day: Day): Promise<void> {
    // Restored paths first: pending recoveries must run before the cap.
    const paths = new Set([...this.restoredPaths, ...changed])
    let n = 0
    for (const p of paths) {
      if (this.stopped || this.day !== day) return // stopped, or a new day began
      if (isExcludedPath(p) || this.sharedToday(p)) continue
      const language = languageForFile(nodePath.basename(p))
      if (!language) continue
      if (n++ >= CATCH_UP_MAX) {
        lineNotes.add(this.dayKey, "catch-up capped at 20,000 files; the rest count from their next edit")
        break
      }
      await this.runMeasure(vscode.Uri.file(p), language, true)
    }
  }

  // Measures of one file run one after another: two overlapping measures would
  // both see the file as unseen and both credit its first sighting.
  private runMeasure(uri: vscode.Uri, language: string, catchUp = false, seen?: number): Promise<void> {
    const key = uri.fsPath
    const id = ++this.measureIds
    if (seen !== undefined) this.measuring.set(id, seen)
    const run = (this.inflight.get(key) ?? Promise.resolve())
      .then(() => this.measure(uri, language, catchUp, seen))
      .catch(() => {})
    this.inflight.set(key, run)
    void run.then(() => {
      if (this.inflight.get(key) === run) this.inflight.delete(key)
      this.measuring.delete(id)
      if (!this.stopped) this.settleSpan()
    })
    return run
  }

  private persistLedger(): void {
    const metadata = JSON.stringify([this.gitMarks, [...this.recoveryPending]])
    if (!this.ledgerPath || (this.ledger.changes() === this.ledgerSaved && metadata === this.ledgerMetadataSaved)) return
    saveLedger(this.ledgerPath, { ...this.ledger.export(dateKey(new Date())), gitMarks: this.gitMarks, recoveryPending: [...this.recoveryPending] })
    this.ledgerSaved = this.ledger.changes()
    this.ledgerMetadataSaved = metadata
  }

  // undefined = the file does not exist; null = exists but too large/unreadable.
  private async readText(uri: vscode.Uri): Promise<string | undefined | null> {
    let size: number
    try {
      size = (await vscode.workspace.fs.stat(uri)).size
    } catch {
      return undefined
    }
    if (size > EXTERNAL_MAX_FILE_BYTES) return null
    try {
      return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8")
    } catch {
      return null
    }
  }

  private async readHashes(fsPath: string): Promise<LineHashes | undefined> {
    const text = await this.readText(vscode.Uri.file(fsPath))
    return typeof text === "string" ? hashLines(text) : undefined
  }

  private async exists(fsPath: string): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(fsPath))
      return true
    } catch {
      return false
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer()
    const ms = getIdleThresholdMs()
    this.idleDeadline = Date.now() + ms
    this.idleTimer = setTimeout(() => this.pauseSession(), ms)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = null
    }
  }
}
