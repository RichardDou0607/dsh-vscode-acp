/**
 * Controller — wires ProcessManager + AcpClient + SessionStore/Registry/PermissionPolicy +
 * IdeMcpServer + every attached webview. `extension.js` only registers VS Code surfaces and
 * forwards commands here; everything testable lives in the modules below.
 *
 * Runtime lifecycle:  resolve → spawn → connect → initialize → resume restored tabs → ready
 * On crash:           exit → reconnecting (banner) → spawn → connect → initialize → resume → ready
 * On deactivate:      stdin EOF (ProcessManager.stop) → sessions persist inside dsh
 */
import * as vscode from 'vscode'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { deletePersistedSession } from './session/persist.js'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { resolveRuntime, DEFAULT_PIN, compareVersions, parseVersion } from './runtime/resolver.js'
import { ProcessManager } from './runtime/process.js'
import { AcpClient } from './acp/client.js'
import { classifyError, userMessage, ERROR_KIND } from './acp/errors.js'
import { createTab, setUserMessage, applyUpdate, addPermission, resolvePermission, endTurn, failTurn, setDisconnected, setSession, setConfig, flattenConfigOptions, toolTitleOf, addQuestion, resolveQuestion, expireQuestion, setChangedFiles, setPendingConfig, clearPendingConfig, setAttachActiveFile } from './session/store.js'
import { buildPromptText } from './session/attach.js'
import { PermissionPolicy } from './session/permission.js'
import { SessionRegistry } from './session/registry.js'
import { startIdeMcpServer } from './ide-mcp/server.js'
import { createIdeTools } from './ide-mcp/tools.js'
import { DiffReviewManager } from './ide-mcp/diff-review.js'
import { WebviewBridge } from './webview/bridge.js'
import { createPatchCoalescer } from './webview/coalesce.js'
import { attachBridgeServer } from './bridge/server.js'
import { MESSAGES, createT, resolveLocale } from './i18n.js'
import { FROM_WEBVIEW, FROM_HOST, RUNTIME_STATE, TAB_STATUS, BANNER_ACTION, PERMISSION_MODE, BRIDGE, THEME } from './shared/protocol.js'
import { validateImages, IMAGE_MAX_COUNT } from './shared/images.js'
import { FILE_MAX_COUNT, FILE_INLINE_MAX_BYTES, isProbablyText } from './shared/attachments.js'
import { childEnv } from './runtime/env.js'

const STATE_KEY = 'dshAcp.registry'
const TITLES_KEY = 'dshAcp.sessionTitles'
/** Global (cross-workspace) index of every session the extension created or resumed: {sessionId → {cwd, title, updatedAt}}. */
const INDEX_KEY = 'dshAcp.sessionIndex'
/** Last model / effort list seen per runtime version — shown instantly while a session is being created. */
const CONFIG_CACHE_KEY = 'dshAcp.configCache'
const SESSION_CONNECTING_NOTICE_MS = 3_000
/** How long `/compact` may take before the tab reports a timeout (the runtime keeps going). */
const COMPACT_TIMEOUT_MS = 3 * 60_000
const TOKEN_KEY = 'dshAcp.ideMcpToken'
const ACCEPTED_KEY = 'dshAcp.acceptedChanges'
const DOCS_URL = 'https://github.com/deepseek-ai/deepseek-harness'
/** Per-platform "make `dsh` reachable" command for the install banner (the desktop app's bundled CLI). */
const INSTALL_COMMAND = Object.freeze({
  darwin: 'sudo ln -s "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" /usr/local/bin/dsh',
  linux: 'sudo ln -s "/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh" /usr/local/bin/dsh',
  // Windows desktop installs are per-user; the shim folder is the default location (unverified — the
  // `dshAcp.command` setting still wins if it differs).
  win32: 'setx PATH "%PATH%;%LOCALAPPDATA%\\Programs\\deepseek-harness\\resources\\runtime\\cli\\bin"',
})
/** `validateImages().reason` → host toast key. */
const IMAGE_REJECT_KEY = { type: 'toast.imageBadType', data: 'toast.imageBadData', 'too-large': 'toast.imageTooLarge', 'too-many': 'toast.tooManyImages' }
const execFileAsync = promisify(execFile)

export class Controller {
  constructor({ log, secrets, workspaceState, globalState, command = process.execPath }) {
    this.log = log
    this.secrets = secrets
    this.workspaceState = workspaceState
    this.globalState = globalState
    /** UI language: `dshAcp.uiLanguage` (auto → VS Code's display language); log lines stay English. */
    this.locale = resolveLocale(vscode.workspace.getConfiguration('dshAcp').get('uiLanguage'), vscode.env.language)
    this.t = createT(this.locale)
    this.events = new EventEmitter()
    this.registry = new SessionRegistry()
    this.tabs = new Map()
    this.bridges = new Set()
    this.policy = new PermissionPolicy({ mode: PERMISSION_MODE.ASK })
    this.titles = new Map(Object.entries(globalState.get(TITLES_KEY) ?? {}))
    this.index = new Map(Object.entries(globalState.get(INDEX_KEY) ?? {}))
    /** runtime version → flattened configOptions (recent last). */
    // Lists cached by earlier versions kept the runtime's provider-grouped shape; flatten once on load
    // (idempotent) so the cached pickers always show model names.
    this.configCache = new Map(Object.entries(globalState.get(CONFIG_CACHE_KEY) ?? {}).map(([v, o]) => [v, Array.isArray(o) ? flattenConfigOptions(o) : o]))
    /** Active editor file for attachments: { path, line, hasSelection, lines, bytes } | null. */
    this.activeFile = null
    /** Sessions being created eagerly, by tabId (see #ensureSession). */
    this.creating = new Map()
    /** In-flight `/compact` requests: requestId → { tabId, resolve, timer }. */
    this.compacting = new Map()
    this.pm = null
    this.acp = null
    this.mcp = null
    /** Companion sidecar (PLAN Phase 4): null until the IDE MCP server exists. */
    this.bridge = null
    this.resolved = null
    this.starting = null
    this.stopping = false
    this.runtime = { state: RUNTIME_STATE.UNRESOLVED, attempt: 0, version: null, source: null, banner: null, bridge: 'unavailable' }
    /** Paths written by accepted openDiff proposals (PLAN Phase 2 task 4); workspace-scoped like the registry. */
    this.accepted = new Set(workspaceState.get(ACCEPTED_KEY) ?? [])
    /** Created in #start() so a stop() → start() cycle (runtime re-resolution) gets a fresh one. */
    this.diffReview = null
    /** One `patch` per tab per tick, however many updates arrived (long-session performance). */
    this.patches = createPatchCoalescer({ post: (tabId) => this.#postTab(tabId) })
    this._onDidChangeSessions = new vscode.EventEmitter()
    this.onDidChangeSessions = this._onDidChangeSessions.event
    this._onDidChangeAccepted = new vscode.EventEmitter()
    this.onDidChangeAccepted = this._onDidChangeAccepted.event
    this.settings = () => this.#readSettings()
    this.activeFileSubs = [
      vscode.window.onDidChangeActiveTextEditor(() => this.#pushActiveFile()),
      vscode.window.onDidChangeTextEditorSelection((e) => { if (e.textEditor === vscode.window.activeTextEditor) this.#pushActiveFile() }),
    ]
    this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('dshAcp.traceProtocol')) this.log.setTracing(this.settings().traceProtocol)
      if (e.affectsConfiguration('dshAcp.theme')) this.#broadcastSnapshot()
      if (e.affectsConfiguration('dshAcp.uiLanguage')) {
        const next = resolveLocale(vscode.workspace.getConfiguration('dshAcp').get('uiLanguage'), vscode.env.language)
        if (next !== this.locale) { this.locale = next; this.t = createT(next); this.#broadcastSnapshot() }
      }
      if (!e.affectsConfiguration('dshAcp.permissionMode')) return
      const mode = this.settings().permissionMode
      this.policy.setMode(mode)
      if (mode === PERMISSION_MODE.AUTO) this.#setRuntime({ banner: { kind: 'warn', text: this.t('runtime.autoApprove') } })
      else if (this.runtime.banner?.text === this.t('runtime.autoApprove')) this.#setRuntime({ banner: null })
      this.#broadcastSnapshot()
    })
  }

  // ───────────────────────── settings / paths ─────────────────────────

  #readSettings() {
    const c = vscode.workspace.getConfiguration('dshAcp')
    return {
      command: c.get('command') ?? '',
      profile: c.get('profile') ?? 'acp',
      pinVersion: c.get('pinVersion') ?? DEFAULT_PIN,
      permissionMode: c.get('permissionMode') ?? PERMISSION_MODE.ASK,
      ideMcpPort: c.get('ideMcpPort') ?? 47_321,
      traceProtocol: c.get('traceProtocol') ?? false,
      uiLanguage: c.get('uiLanguage') ?? 'auto',
      theme: c.get('theme') ?? THEME.AUTO,
      attachFileContent: c.get('attachFileContent') ?? true,
      attachFileContentMaxLines: c.get('attachFileContentMaxLines') ?? 400,
      attachOpenFile: c.get('attachOpenFile') ?? true,
      attachSelection: c.get('attachSelection') ?? true,
    }
  }

  get workspaceCwd() {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir()
  }

  // ───────────────────────── lifecycle ─────────────────────────

  async start() {
    if (this.starting) return this.starting
    this.stopping = false
    this.starting = this.#start().finally(() => { this.starting = null })
    return this.starting
  }

  async #start() {
    const settings = this.settings()
    this.policy.setMode(settings.permissionMode)
    this.#setRuntime({ state: RUNTIME_STATE.UNRESOLVED, banner: null, attempt: 0 })

    this.registry.restore(this.workspaceState.get(STATE_KEY))
    for (const entry of this.registry.list()) {
      const prev = this.tabs.get(entry.tabId)
      const tab = createTab({ tabId: entry.tabId, cwd: entry.cwd || this.workspaceCwd, title: entry.title })
      // In-memory-only choices survive a (re)start: a model/effort queued before the session existed and
      // the per-tab "attach current file" switch are not part of the persisted registry.
      const keep = { ...(prev?.pendingConfig && Object.keys(prev.pendingConfig).length ? { pendingConfig: prev.pendingConfig } : {}), ...(prev && prev.attachActiveFile === false ? { attachActiveFile: false } : {}) }
      this.tabs.set(entry.tabId, entry.sessionId ? { ...tab, ...keep, sessionId: entry.sessionId, status: TAB_STATUS.DISCONNECTED } : { ...tab, ...keep })
    }
    // Opening a folder gives you a ready session instead of an empty state (feedback #3). The runtime
    // session is created by #ensureSession as soon as the runtime is ready.
    if (this.registry.list().length === 0) this.newSession()

    this.#setRuntime({ state: RUNTIME_STATE.STARTING })
    if (!this.diffReview) this.diffReview = new DiffReviewManager({ log: this.log, onAccepted: (abs) => this.#recordAccepted(abs) })
    this.resolved = await resolveRuntime({ command: settings.command, pinVersion: settings.pinVersion })
    if (!this.resolved.command) {
      const tried = this.resolved.attempts.map((a) => `${a.source}: ${a.reason}`).join(' · ')
      this.log.error(`no dsh runtime found (${tried})`)
      this.#setRuntime({ state: RUNTIME_STATE.FAILED, version: null, source: null, banner: { kind: 'error', text: this.t('runtime.notFound'), actions: [{ id: BANNER_ACTION.INSTALL, label: this.t('banner.install') }, { id: BANNER_ACTION.NPX, label: this.t('banner.npx') }] } })
      this.#broadcastSnapshot()
      return
    }
    this.log.info(`runtime ${this.resolved.version} via ${this.resolved.source}: ${this.resolved.command.path} ${this.resolved.command.args.join(' ')}`)

    // IDE MCP server (D-8): token persisted so restored sessions keep a valid bearer after a host restart.
    let token = await this.secrets.get(TOKEN_KEY)
    if (!token) { token = randomUUID(); await this.secrets.store(TOKEN_KEY, token) }
    if (this.mcp) { await this.mcp.close().catch(() => {}); this.mcp = null }
    this.mcp = await startIdeMcpServer({ port: settings.ideMcpPort, token, tools: this.#ideTools(), log: this.log })
    if (this.bridge) { await this.bridge.close().catch(() => {}); this.bridge = null }
    this.bridge = attachBridgeServer(this.mcp.server, {
      token,
      log: this.log,
      onQuestion: (msg) => this.#onBridgeQuestion(msg),
      onQuestionExpired: (msg) => this.#onBridgeQuestionExpired(msg),
      onChanges: (msg) => this.#onBridgeChanges(msg),
      onCompacted: (msg) => this.#onCompacted(msg),
      onConnection: () => this.#refreshBridgeState(),
      onDisconnect: () => this.#refreshBridgeState(),
    })
    this.#refreshBridgeState()
    this.log.info(`bridge listening on ${this.bridge.url} (companion questions/changes)`)

    this.acp = new AcpClient({ log: this.log, name: 'dsh-vscode-acp' })
    this.acp.onUpdate = (params) => this.#onUpdate(params)
    this.acp.onPermission = (params) => this.#onPermission(params)
    // A crashed child closes the SDK stream *before* its 'exit' event reaches ProcessManager; give
    // that path a tick so only "process alive but protocol died" (e.g. a parse error) lands here.
    this.acp.on('closed', () => {
      setTimeout(() => {
        if (this.stopping || !this.pm || this.acp.connected) return
        if (this.pm.state === 'running') { this.log.warn('ACP connection closed while the runtime is alive → restarting it'); this.pm.reconnect() }
      }, 150)
    })

    this.pm = new ProcessManager({
      command: { ...this.resolved.command, args: [...this.resolved.command.args, '--profile', settings.profile] },
      cwd: this.workspaceCwd,
      log: this.log,
      // The companion plugin dials back on these; they never appear in the ACP stream or on disk.
      env: childEnv({ [BRIDGE.ENV_URL]: this.bridge.url, [BRIDGE.ENV_TOKEN]: token }),
    })
    this.pm.on('stream', ({ input, output, attempt }) => {
      this.#setRuntime({ state: attempt === 0 ? RUNTIME_STATE.STARTING : RUNTIME_STATE.RECONNECTING, attempt })
      this.acp.connect({ input, output })
      this.#initialize()
    })
    this.pm.on('exit', (info) => {
      if (info.reason !== 'crash') return
      this.policy.cancelAll()
      // Every bound tab is unusable until the runtime is back and the session is resumed.
      for (const [id, tab] of this.tabs) if (tab.sessionId) this.tabs.set(id, setDisconnected(tab))
      this.#setRuntime({ state: RUNTIME_STATE.RECONNECTING, banner: { kind: 'warn', text: info.error ? this.t('runtime.startFailed', { error: info.error }) : this.t('runtime.exited', { code: info.code ?? 'null', signal: info.signal ? `, ${info.signal}` : '' }), actions: [{ id: BANNER_ACTION.LOGS, label: this.t('banner.logs') }] } })
      this.#broadcastSnapshot()
    })
    this.pm.on('reconnect-scheduled', ({ attempt }) => { this.#setRuntime({ attempt }); this.#broadcastRuntime() })
    this.pm.on('stopped', () => { this.#setRuntime({ state: RUNTIME_STATE.STOPPED }); this.#broadcastRuntime() })
    this.pm.on('pollution-warning', ({ count }) => { this.#setRuntime({ banner: { kind: 'warn', text: this.t('runtime.polluted', { count }), actions: [{ id: BANNER_ACTION.LOGS, label: this.t('banner.logs') }] } }); this.#broadcastRuntime() })

    this.pm.start()
    // Resolve on success OR on an initialization failure so callers never hang on a broken runtime.
    await new Promise((resolve) => { this.acp.once('ready', resolve); this.acp.once('init-failed', resolve) })
  }

  async #initialize() {
    try {
      const features = await this.acp.initialize()
      const settings = this.settings()
      const banner = []
      if (settings.permissionMode === PERMISSION_MODE.AUTO) banner.unshift(this.t('runtime.autoApprove'))
      const pinned = parseVersion(settings.pinVersion)
      if (this.resolved?.version && pinned && compareVersions(parseVersion(this.resolved.version), pinned) < 0) banner.push(this.t('runtime.pinNotice', { version: this.resolved.version, pin: settings.pinVersion }))
      if (this.mcp?.fellBack) banner.push(this.t('runtime.mcpPortFallback', { port: settings.ideMcpPort, actual: this.mcp.port }))
      for (const w of features.warnings) banner.push(w)
      // Not READY yet: every restored session must be resumed first, otherwise a prompt sent on
      // READY would race `session/resume` and get "unknown session" from the runtime.
      this.#setRuntime({ version: this.resolved.version, source: this.resolved.source, banner: banner.length ? { kind: 'warn', text: banner.join(' '), actions: [{ id: BANNER_ACTION.LOGS, label: this.t('banner.logs') }] } : null })
      if (features.prompt.image === false) this.log.info('runtime reports no image support in this profile (paste-image is text-only)')
      await this.#resumeRestoredTabs(features)
      if (!features.session.resume) this.#markUnresumableTabs()
      await this.#refreshSessions()
      this.#setRuntime({ state: RUNTIME_STATE.READY })
      this.#broadcastSnapshot()
      // Tabs opened (or restored without a session) while the runtime was starting get their session now —
      // this is what makes the model / effort pickers load instead of staying empty.
      for (const [id, t] of this.tabs) if (!t.sessionId && !this.creating.has(id)) void this.#ensureSession(id)
    } catch (error) {
      const e = classifyError(error)
      this.log.error(`initialize failed: ${e.kind} ${e.message}`)
      this.#setRuntime({ state: RUNTIME_STATE.FAILED, banner: { kind: 'error', text: this.t('runtime.initFailed', { message: userMessage(e, this.t) }), actions: [{ id: BANNER_ACTION.RECONNECT, label: this.t('banner.reconnect') }, { id: BANNER_ACTION.LOGS, label: this.t('banner.logs') }] } })
      this.#broadcastSnapshot()
      this.acp.emit('init-failed', e)
    }
  }

  /** A stock v1 runtime cannot resume: say so on every bound tab instead of leaving it "disconnected" forever. */
  #markUnresumableTabs() {
    for (const [id, tab] of this.tabs) {
      if (tab.sessionId && tab.status === TAB_STATUS.DISCONNECTED) {
        this.tabs.set(id, { ...tab, status: TAB_STATUS.ERROR, error: this.t('tab.cannotResume') })
        this.registry.setInFlight(id, false)
      }
    }
    this.#persist()
  }

  /** D-7: after (re)connecting, resume every tab that has a sessionId; flag interrupted turns. */
  async #resumeRestoredTabs(features) {
    if (!features.session.resume) return
    // Every persisted session with its real cwd, once: lets a tab whose folder moved resume in the
    // session's own directory (dsh-acp refuses a cwd mismatch), and is null when listing is unavailable.
    const persisted = features.session.list ? await this.#listPersistedSessions() : null
    for (const [tabId, tab] of this.tabs) {
      if (!tab.sessionId) continue
      const cwd = persisted?.get(tab.sessionId) ?? tab.cwd ?? this.workspaceCwd
      try {
        const resumedOptions = await this.acp.resumeSession({ sessionId: tab.sessionId, cwd, mcpServers: this.#ideMcpServers() })
        // First open of a window: the resumed session's model/effort list is what fills the pickers.
        if (resumedOptions?.length) { this.tabs.set(tabId, setConfig(this.tabs.get(tabId) ?? tab, resumedOptions)); this.#cacheConfig(resumedOptions) }
        const wasInFlight = this.registry.tabs.get(tabId)?.inFlight
        this.registry.setInFlight(tabId, false)
        this.#rememberSession(tab.sessionId, { cwd, title: tab.title })
        const notice = wasInFlight
          ? this.t('tab.interrupted')
          : (tab.items.length ? this.t('tab.reconnected') : this.t('tab.resumedNotice'))
        // Keep whatever history this tab already shows; only the status and notice change.
        this.tabs.set(tabId, { ...tab, cwd, status: TAB_STATUS.IDLE, inFlight: false, error: null, notice })
      } catch (error) {
        const e = classifyError(error)
        this.log.warn(`resume ${tab.sessionId?.slice(0, 8)} failed: ${e.kind} ${e.message}`)
        if (e.kind === ERROR_KIND.NOT_RESUMABLE) { this.tabs.set(tabId, this.#recoverUnresumable(tabId, tab)); this.registry.setInFlight(tabId, false); continue }
        this.tabs.set(tabId, failTurn({ ...tab, inFlight: false }, userMessage(e, this.t)))
        this.registry.setInFlight(tabId, false)
      }
    }
    this.#persistIndex()
    this.#persist()
  }

  /** Every session the runtime has on disk: Map<sessionId, cwd>. Tolerant — null when the store cannot be read. */
  async #listPersistedSessions() {
    try {
      return new Map((await this.acp.listSessions({})).map((s) => [s.sessionId, s.cwd]))
    } catch (error) {
      this.log.debug(`session/list (all) failed: ${classifyError(error).message}`)
      return null
    }
  }

  /**
   * A restored or picked session the runtime cannot resume — its persisted files are gone (e.g. "Clear
   * history" ran in another window, which deletes every folder's sessions but can only close that
   * window's tabs) or it is a subagent's. Forget the stale id everywhere, keep the tab as a FRESH session
   * with an explanatory notice (the caller creates it through #ensureSession); never an error tab.
   */
  #recoverUnresumable(tabId, tab) {
    const stale = tab.sessionId
    if (stale) { this.index.delete(stale); this.titles.delete(stale); this.registry.bind(tabId, null) }
    this.registry.setInFlight(tabId, false)
    this.registry.setTitle(tabId, this.t('tab.newSession'))
    const fresh = { ...createTab({ tabId, cwd: tab.cwd || this.workspaceCwd, title: this.t('tab.newSession') }), notice: this.t('tab.notResumableRecovered', { id: String(stale ?? '').slice(0, 8) }) }
    this.log.warn(`session ${String(stale).slice(0, 8)} is not resumable → fresh session for tab ${tabId.slice(0, 8)}`)
    return fresh
  }

  #persistIndex() {
    this.globalState.update(INDEX_KEY, Object.fromEntries(this.index)).catch((e) => this.log.warn(`persist session index failed: ${e.message}`))
    this.globalState.update(TITLES_KEY, Object.fromEntries(this.titles)).catch((e) => this.log.warn(`persist titles failed: ${e.message}`))
  }

  async stop() {
    this.stopping = true
    this.policy.cancelAll()
    for (const [requestId, p] of [...this.compacting]) { clearTimeout(p.timer); this.compacting.delete(requestId); p.resolve(false) }
    await this.pm?.stop()
    await this.mcp?.close().catch(() => {})
    this.mcp = null
    this.acp?.close()
    await this.bridge?.close().catch(() => {})
    this.bridge = null
    this.diffReview?.dispose()
    this.diffReview = null
  }

  /** Extension deactivation: stop() plus release of constructor-time listeners. */
  async dispose() {
    await this.stop()
    this.configSub?.dispose()
    for (const d of this.activeFileSubs ?? []) d.dispose()
  }

  async reconnect() {
    this.log.info('manual reconnect')
    this.#setRuntime({ state: RUNTIME_STATE.STARTING, banner: null })
    this.#broadcastRuntime()
    if (this.pm) this.pm.reconnect()
    else await this.start()
  }

  // ───────────────────────── Companion bridge (Phase 4) ─────────────────────────

  #tabForSession(sessionId) {
    const entry = sessionId ? this.registry.bySession(sessionId) : null
    return entry ? this.tabs.get(entry.tabId) : undefined
  }

  #onBridgeQuestion(msg) {
    const tab = this.#tabForSession(msg.sessionId)
    if (!tab) {
      // Nobody owns this session here (e.g. a session opened elsewhere): answer with an empty batch
      // so the agent is not left waiting, and let the runtime surface it as an unanswered question.
      this.log.warn(`bridge: question ${msg.requestId} for unknown session ${String(msg.sessionId).slice(0, 8)} → empty answer`)
      this.bridge.answer(msg.requestId, (msg.questions ?? []).map((q) => ({ id: q.id, selected: [] })))
      return
    }
    this.tabs.set(tab.tabId, addQuestion(tab, msg))
    this.registry.setInFlight(tab.tabId, true)
    this.#broadcastTab(tab.tabId)
  }

  #onBridgeQuestionExpired(msg) {
    const tab = this.#tabForSession(msg.sessionId)
    if (!tab) return
    this.tabs.set(tab.tabId, expireQuestion(tab, msg.requestId))
    this.#broadcastTab(tab.tabId)
  }

  #onBridgeChanges(msg) {
    const tab = this.#tabForSession(msg.sessionId)
    if (!tab) return
    this.tabs.set(tab.tabId, setChangedFiles(tab, msg))
    this.#broadcastTab(tab.tabId)
  }

  /** Webview → companion: `answers` is `[{ id, selected: string[], custom? }]`, one per question. */
  answerQuestion(tabId, requestId, answers) {
    const tab = this.#tab(tabId)
    const question = tab?.questions.find((q) => q.requestId === requestId && q.status === 'open')
    if (!tab || !question) return false
    const clean = (Array.isArray(answers) ? answers : []).map((a) => ({ id: String(a?.id ?? ''), selected: Array.isArray(a?.selected) ? a.selected.map(String) : [], ...(a?.custom ? { custom: String(a.custom) } : {}) }))
    const sent = this.bridge?.answer(requestId, clean) ?? 0
    if (!sent) this.#toast('warn', this.t('toast.answerNotDelivered'))
    this.tabs.set(tabId, resolveQuestion(tab, requestId, clean))
    this.#broadcastTab(tabId)
    return sent > 0
  }

  // ───────────────────────── IDE tools (Phase 2) ─────────────────────────

  /** The IDE MCP server as an ACP `mcpServers` entry — for `session/new` AND `session/resume` (D-8). */
  #ideMcpServers() {
    if (!(this.acp?.features?.mcp.http) || !this.mcp) return []
    return [{ type: 'http', name: 'vscode', url: this.mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${this.mcp.token}` }] }]
  }

  #ideTools() {
    return createIdeTools({
      log: this.log,
      roots: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      cwd: () => this.workspaceCwd,
      asRelativePath: (p) => this.#relative(p),
      getDiagnostics: (uri) => vscode.languages.getDiagnostics(uri),
      getOpenEditors: () => {
        if (!this.settings().attachOpenFile) return null
        const active = vscode.window.activeTextEditor
        const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
        return vscode.window.visibleTextEditors
          .map((e) => ({ e, abs: e.document.uri.fsPath }))
          .filter(({ abs }) => roots.some((r) => abs === r || abs.startsWith(r + sep)))
          .map(({ e, abs }) => ({ path: this.#relative(abs), line: e.selection.active.line + 1, isActive: e === active, isSelected: !e.selection.isEmpty }))
      },
      openDiff: (args) => this.diffReview.open(args),
      diffResult: (tabName) => this.diffReview.resultByName(tabName),
      closeTab: (tabName) => this.diffReview.closeByName(tabName),
      closeAllDiffTabs: () => this.diffReview.closeAll(),
      openFile: async ({ abs, line, column }) => {
        const doc = await vscode.workspace.openTextDocument(abs)
        const l = Math.max(0, (line ?? 1) - 1), c = Math.max(0, (column ?? 1) - 1)
        await vscode.window.showTextDocument(doc, { preview: true, selection: line ? new vscode.Range(l, c, l, c) : undefined })
        return `OPENED ${this.#relative(abs)}${line ? `:${line}` : ''}`
      },
    })
  }

  #recordAccepted(abs) {
    this.accepted.add(abs)
    this.workspaceState.update(ACCEPTED_KEY, [...this.accepted]).catch((e) => this.log.warn(`persist accepted changes failed: ${e.message}`))
    this._onDidChangeAccepted.fire(undefined)
  }

  /** Repository root for `dir` via the built-in git extension, falling back to the git CLI. */
  async #gitTopLevel(dir) {
    try {
      const gitExt = vscode.extensions.getExtension('vscode.git')
      if (gitExt?.isActive) {
        const api = gitExt.exports.getAPI(1)
        const repo = api.repositories.find((r) => dir === r.rootUri.fsPath || dir.startsWith(r.rootUri.fsPath + sep))
        if (repo) return repo.rootUri.fsPath
      }
    } catch (error) { this.log.debug(`git extension lookup failed: ${error.message}`) }
    try { return (await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, timeout: 5_000 })).stdout.trim() || null }
    catch (error) { this.log.debug(`git rev-parse failed for ${dir}: ${error.message}`); return null }
  }

  /** "Review Session Changes": read-only diff of everything accepted through openDiff (Phase 2 task 4). */
  async reviewChanges() {
    const paths = [...this.accepted]
    if (!paths.length) { vscode.window.showInformationMessage(this.t('review.empty')); return }
    const sections = []
    for (const root of (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)) {
      const inside = paths.filter((p) => p === root || p.startsWith(root + sep))
      if (!inside.length) continue
      const repoRoot = await this.#gitTopLevel(root)
      // Paths in the review are spelled git-style with `/` on every platform (git's own output below is;
      // `relative()` would yield `spike\workspace\README.md` on Windows). Git accepts `/` pathspecs on Windows.
      const slashes = (p) => p.split(sep).join('/')
      if (!repoRoot) { sections.push(`# ${this.t('review.notRepo', { root })}\n${this.t('review.acceptedFiles')}\n${inside.map((p) => '- ' + slashes(relative(root, p))).join('\n')}\n`); continue }
      const rel = inside.map((p) => slashes(relative(repoRoot, p)))
      const run = (args) => execFileAsync('git', ['--no-pager', ...args, '--', ...rel], { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024, timeout: 20_000 })
        .then((r) => r.stdout, (error) => { this.log.debug(`git ${args[0]} failed: ${error.message}`); return '' })
      const [status, diff, untracked] = await Promise.all([run(['status', '--porcelain']), run(['diff', '--no-color', 'HEAD']), run(['ls-files', '--others', '--exclude-standard'])])
      const label = relative(root, repoRoot)
      const body = [status ? `${this.t('review.status')}\n${status}` : '', diff ? `${this.t('review.diff')}\n${diff}` : '', untracked ? `${this.t('review.untracked')}\n${untracked}` : '']
        .filter(Boolean).join('\n\n') || this.t('review.noDiff')
      sections.push([`# ${label.startsWith('..') ? repoRoot : (label || root)}`, `${this.t('review.acceptedFiles')}\n${rel.map((p) => '- ' + p).join('\n')}`, body].join('\n\n') + '\n')
    }
    const doc = await vscode.workspace.openTextDocument({ language: 'diff', content: `${this.t('review.docTitle', { count: paths.length })}\n${paths.map((p) => '#   ' + p).join('\n')}\n\n${sections.join('\n')}` })
    await vscode.window.showTextDocument(doc, { preview: true })
    return doc
  }

  /** `vscode://<publisher>.dsh-vscode-acp/open?prompt=&session=` (Phase 2 task 5). */
  async handleDeepLink(uri) {
    if (uri.path.replace(/^\//, '') !== 'open') return false
    const q = new URLSearchParams(uri.query)
    const prompt = q.get('prompt')?.trim()
    const session = q.get('session')?.trim()
    const tabId = session ? await this.resumeSession(session) : this.newSession()
    if (prompt) void this.sendPrompt(tabId, prompt) // never block the URI handler on a whole turn
    this.events.emit('didChangeTabs')
    return true
  }

  // ───────────────────────── tabs ─────────────────────────

  #tab(tabId) { return this.tabs.get(tabId) }
  #activeTab() { return this.tabs.get(this.registry.activeTabId) }

  newSession() {
    const tabId = randomUUID()
    this.registry.open({ tabId, cwd: this.workspaceCwd, title: this.t('tab.newSession') })
    this.tabs.set(tabId, createTab({ tabId, cwd: this.workspaceCwd, title: this.t('tab.newSession') }))
    this.#persist(); this.#broadcastSnapshot()
    this.events.emit('didChangeTabs')
    // Create the runtime session right away so model / reasoning pickers have options before the
    // first message (feedback #1). Failures surface on the tab; the next prompt retries.
    void this.#ensureSession(tabId)
    return tabId
  }

  /** Create the runtime session for a tab that has none yet (idempotent, concurrent-safe). */
  async #ensureSession(tabId) {
    const tab = this.tabs.get(tabId)
    if (!tab) return null
    if (tab.sessionId) return tab
    if (this.runtime.state !== RUNTIME_STATE.READY || !this.acp?.connected) return tab
    const inflight = this.creating.get(tabId)
    if (inflight) return inflight
    const pending = (async () => {
      // Tell the user what is happening when the runtime is slow to answer (model catalog fetch, MCP mount).
      const noticeTimer = setTimeout(() => {
        const l = this.tabs.get(tabId)
        if (l && !l.sessionId) { this.tabs.set(tabId, { ...l, notice: this.t('session.connecting') }); this.#broadcastTab(tabId) }
      }, SESSION_CONNECTING_NOTICE_MS)
      noticeTimer.unref?.()
      try {
        const created = await this.acp.newSession({ cwd: tab.cwd, mcpServers: this.#ideMcpServers() })
        const latest = this.tabs.get(tabId)
        if (!latest || latest.sessionId) return latest ?? null
        // Only our own "connecting…" line is cleared here; a host notice the tab already carries (e.g. the
        // recovery note after an unresumable session) stays until the next user message.
        const next = setSession({ ...latest, notice: latest.notice === this.t('session.connecting') ? null : latest.notice, status: TAB_STATUS.IDLE, error: null }, created)
        this.tabs.set(tabId, next)
        this.registry.bind(tabId, created.sessionId)
        this.#rememberSession(created.sessionId, { cwd: tab.cwd, title: next.title })
        this.#cacheConfig(created.configOptions)
        this.#persist(); this.#broadcastTab(tabId); this.#refreshSessions()
        // Model / effort picked while the session was still being created are applied now. The runtime
        // may ignore set_config_option sent right after session/new (observed: echoes the old value), so
        // verify the echoed currentValue and retry with backoff instead of trusting the first call.
        const queued = Object.entries(next.pendingConfig ?? {})
        for (const [configId, value] of queued) void this.#applyConfigWithRetry(tabId, configId, value)
        return this.tabs.get(tabId) ?? next
      } catch (error) {
        const e = classifyError(error)
        this.log.warn(`session/new failed for tab ${tabId.slice(0, 8)}: ${e.kind} ${e.message}`)
        const latest = this.tabs.get(tabId)
        if (latest && !latest.sessionId) this.tabs.set(tabId, { ...latest, status: TAB_STATUS.ERROR, error: userMessage(e, this.t), notice: null })
        this.#broadcastTab(tabId)
        return latest ?? null
      } finally {
        clearTimeout(noticeTimer)
        this.creating.delete(tabId)
      }
    })()
    this.creating.set(tabId, pending)
    return pending
  }

  #cacheConfig(configOptions) {
    if (!Array.isArray(configOptions) || !configOptions.length) return
    const version = this.resolved?.version ?? 'unknown'
    // Cache the FLATTENED list (same shape as tab.config.options): the runtime's raw configOptions
    // are grouped by provider, and the webview would otherwise show provider names as models.
    this.configCache.set(version, flattenConfigOptions(configOptions))
    // Keep only the two most recent runtimes' lists.
    const entries = [...this.configCache.entries()].slice(-2)
    this.configCache = new Map(entries)
    this.globalState.update(CONFIG_CACHE_KEY, Object.fromEntries(entries)).catch((e) => this.log.warn(`persist config cache failed: ${e.message}`))
  }

  /** setConfigOption with verification: retry (backoff) until the runtime echoes the requested value. */
  async #applyConfigWithRetry(tabId, configId, value, { attempts = 13, baseDelayMs = 250 } = {}) {
    const started = Date.now()
    for (let attempt = 0; attempt < attempts; attempt++) {
      const tab = this.#tab(tabId)
      if (!tab?.sessionId) return false
      try {
        const options = await this.acp.setConfigOption({ sessionId: tab.sessionId, configId, value })
        const fresh = this.#tab(tabId) ?? tab
        const nextTab = options ? setConfig(fresh, options) : fresh
        this.tabs.set(tabId, nextTab)
        this.#broadcastTab(tabId)
        const echoed = nextTab.config.options.find((o) => o.id === configId)?.currentValue
        if (String(echoed) === String(value)) {
          // Verified by the runtime: the queued choice is now real.
          this.tabs.set(tabId, { ...this.#tab(tabId), pendingConfig: { ...(this.#tab(tabId).pendingConfig ?? {}), [configId]: undefined } })
          const cleaned = this.#tab(tabId)
          this.tabs.set(tabId, clearPendingConfig({ ...cleaned, pendingConfig: Object.fromEntries(Object.entries(cleaned.pendingConfig).filter(([, v]) => v !== undefined)) }))
          this.#broadcastTab(tabId)
          this.log.info(`config ${configId}=${value} applied after ${Date.now() - started} ms (${attempt + 1} attempt(s))`)
          return true
        }
      } catch (error) {
        const e = classifyError(error)
        this.log.warn(`set_config ${configId} attempt ${attempt + 1} failed: ${e.kind} ${e.message}`)
      }
      // Quadratic backoff: 0.25, 1, 2.25, 4, … s → ~30 s in total.
      await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1) * (attempt + 1)))
    }
    this.log.warn(`set_config ${configId} gave up after ${attempts} attempts; the queued choice stays pending`)
    return false
  }

  /** Record a session in the cross-workspace index so it stays discoverable from any folder (feedback #2). */
  #rememberSession(sessionId, { cwd, title } = {}) {
    if (!sessionId) return
    const prev = this.index.get(sessionId) ?? {}
    this.index.set(sessionId, { cwd: cwd ?? prev.cwd ?? this.workspaceCwd, title: title ?? prev.title ?? this.t('tab.resumed'), updatedAt: Date.now() })
    this.globalState.update(INDEX_KEY, Object.fromEntries(this.index)).catch((e) => this.log.warn(`persist session index failed: ${e.message}`))
  }

  /** Open a tab for a server-side session (resume on demand when the runtime is ready). The session's own cwd wins. */
  async resumeSession(sessionId, { cwd, title } = {}) {
    const existing = this.registry.bySession(sessionId)
    if (existing) { this.registry.setActive(existing.tabId); this.#broadcastSnapshot(); return existing.tabId }
    const tabId = randomUUID()
    const sessionCwd = cwd || this.index.get(sessionId)?.cwd || this.workspaceCwd
    const resumedTitle = title || this.titles.get(sessionId) || this.index.get(sessionId)?.title || this.t('tab.resumed')
    this.registry.open({ tabId, cwd: sessionCwd, title: resumedTitle })
    this.registry.bind(tabId, sessionId)
    this.#rememberSession(sessionId, { cwd: sessionCwd, title: resumedTitle })
    const tab = { ...createTab({ tabId, cwd: sessionCwd, title: resumedTitle }), sessionId, notice: this.t('tab.resuming') }
    this.tabs.set(tabId, tab)
    if (this.runtime.state === RUNTIME_STATE.READY && this.acp?.features?.session.resume) {
      try {
        // The session's real directory wins over the index (a folder may have moved since it was recorded).
        const persistedCwd = this.acp.features.session.list ? (await this.#listPersistedSessions())?.get(sessionId) : undefined
        const resumeCwd = persistedCwd ?? sessionCwd
        const resumedOptions = await this.acp.resumeSession({ sessionId, cwd: resumeCwd, mcpServers: this.#ideMcpServers() })
        const resumedTab = { ...tab, status: TAB_STATUS.IDLE, notice: this.t('tab.resumedNotice') }
        this.tabs.set(tabId, resumedOptions?.length ? setConfig(resumedTab, resumedOptions) : { ...resumedTab, cwd: resumeCwd })
        if (resumedOptions?.length) this.#cacheConfig(resumedOptions)
      } catch (error) {
        const e = classifyError(error)
        if (e.kind === ERROR_KIND.NOT_RESUMABLE) {
          // The history entry points at files that are gone: forget it and keep the tab as a fresh session.
          this.tabs.set(tabId, this.#recoverUnresumable(tabId, this.tabs.get(tabId) ?? tab))
          this.#toast('warn', this.t('toast.sessionNotResumable'))
          void this.#ensureSession(tabId)
        } else {
          this.tabs.set(tabId, failTurn({ ...tab, inFlight: false }, userMessage(e, this.t)))
        }
      }
    }
    this.#persist(); this.#persistIndex(); this.#broadcastSnapshot(); this.#refreshSessions()
    this.events.emit('didChangeTabs')
    return tabId
  }

  async closeSession(tabId) {
    const tab = this.tabs.get(tabId)
    this.policy.cancelAll(tab?.sessionId ?? null)
    if (tab?.inFlight) this.acp?.notifyCancel({ sessionId: tab.sessionId })
    if (tab?.sessionId && this.acp?.features?.session.close) {
      try { await this.acp.closeSession({ sessionId: tab.sessionId }) } catch (error) { const e = classifyError(error); if (e.kind !== ERROR_KIND.NOT_FOUND) this.log.warn(`close session: ${e.message}`) }
    }
    this.registry.close(tabId)
    this.tabs.delete(tabId)
    this.#persist(); this.#broadcast({ type: FROM_HOST.CLOSED, tabId }); this.#broadcastSnapshot(); this.#refreshSessions()
    this.events.emit('didChangeTabs')
  }

  setActiveTab(tabId) { if (this.registry.setActive(tabId)) { this.#persist(); this.#broadcast({ type: FROM_HOST.ACTIVE_TAB, tabId }) } }

  /**
   * Delete a session from history: close its tab (and the runtime handle), forget title/index entry,
   * remove the persisted directory under DSH_HOME/sessions. Returns what happened.
   */
  async deleteSession(sessionId) {
    if (!sessionId) return { deleted: false }
    const open = this.registry.bySession(sessionId)
    const cwd = open?.cwd ?? this.index.get(sessionId)?.cwd ?? this.workspaceCwd
    if (open?.tabId) await this.closeSession(open.tabId)
    this.index.delete(sessionId)
    this.titles.delete(sessionId)
    const fileRemoved = deletePersistedSession({ cwd, sessionId })
    await Promise.all([this.globalState.update(INDEX_KEY, Object.fromEntries(this.index)), this.globalState.update(TITLES_KEY, Object.fromEntries(this.titles))])
    this.#persist(); this.#broadcastSnapshot(); this.#refreshSessions()
    this.events.emit('didChangeTabs')
    return { deleted: true, sessionId, fileRemoved }
  }

  /** Delete every session this extension created/resumed (the history picker's contents). */
  async deleteAllSessions() {
    const ids = new Set([...this.index.keys(), ...[...this.tabs.values()].map((t) => t.sessionId).filter(Boolean)])
    // Everything the picker shows: also the runtime's own list for this workspace (sessions created
    // elsewhere, e.g. by a test window, that were never indexed by this extension).
    if (this.acp?.features?.session.list) {
      try { for (const s of await this.acp.listSessions({ cwd: this.workspaceCwd })) { ids.add(s.sessionId); if (!this.index.has(s.sessionId)) this.index.set(s.sessionId, { cwd: s.cwd || this.workspaceCwd, title: s.title ?? s.sessionId, updatedAt: null }) } } catch (error) { this.log.debug(`session/list during clear: ${classifyError(error).message}`) }
    }
    let removed = 0, files = 0
    for (const sessionId of ids) { const r = await this.deleteSession(sessionId); if (r.deleted) { removed++; if (r.fileRemoved) files++ } }
    return { deleted: removed, files }
  }

  /** One-time cleanup requested through `dshAcp.purgeHistoryOnStartup`; resets the setting afterwards. */
  async purgeHistory() {
    const result = await this.deleteAllSessions()
    this.log.info(`history purged: ${result.deleted} session(s), ${result.files} persisted dir(s) removed`)
    await vscode.workspace.getConfiguration('dshAcp').update('purgeHistoryOnStartup', false, vscode.ConfigurationTarget.Global)
    return result
  }

  // ───────────────────────── prompts ─────────────────────────

  /** Active editor as an attachment candidate: { path, line, hasSelection, lines, bytes } | null (outside workspace → null). */
  #readActiveFile() {
    const editor = vscode.window.activeTextEditor
    if (!editor) return null
    const fsPath = editor.document.uri.fsPath
    if (this.#relative(fsPath) === fsPath) return null
    const text = editor.document.getText()
    const sel = editor.selection
    return { path: this.#relative(fsPath), line: sel.active.line + 1, hasSelection: !sel.isEmpty, selectionLines: sel.isEmpty ? 0 : sel.end.line - sel.start.line + 1, lines: editor.document.lineCount, bytes: text.length }
  }

  #pushActiveFile() {
    const next = this.#readActiveFile()
    const same = (a, b) => a === b || (a && b && a.path === b.path && a.line === b.line && a.hasSelection === b.hasSelection)
    if (same(this.activeFile, next)) return
    this.activeFile = next
    this.#broadcast({ type: FROM_HOST.ACTIVE_FILE, activeFile: next })
  }

  /** Current editor context for attachments (D-11). The open file's content is inlined when small enough. */
  editorContext(tab = null) {
    const settings = this.settings()
    const editor = vscode.window.activeTextEditor
    if (!editor) return { openFile: null, selection: null }
    const fsPath = editor.document.uri.fsPath
    const inWorkspace = this.#relative(fsPath) !== fsPath || fsPath.startsWith(this.workspaceCwd)
    if (!inWorkspace) return { openFile: null, selection: null }
    const rel = this.#relative(fsPath)
    const sel = editor.selection
    const wantFile = settings.attachOpenFile && (!tab || tab.attachActiveFile !== false)
    const doc = editor.document
    const text = doc.getText()
    const small = doc.lineCount <= settings.attachFileContentMaxLines && text.length <= 32_000
    const openFile = wantFile ? { path: rel, line: sel.active.line + 1, content: settings.attachFileContent && small ? text : null } : null
    const selection = settings.attachSelection ? { path: rel, startLine: sel.start.line + 1, endLine: sel.end.line + 1, startColumn: sel.start.character + 1, text: sel.isEmpty ? '' : doc.getText(sel) } : null
    return { openFile, selection }
  }

  async sendPrompt(tabId, text, images = [], files = []) {
    const tab = this.#tab(tabId)
    if (!tab) return
    if (this.runtime.state !== RUNTIME_STATE.READY || !this.acp?.connected) { this.#toast('warn', this.t('toast.runtimeNotConnected')); return }
    if (tab.inFlight) { this.#toast('warn', this.t('toast.turnRunning')); return }
    const textBody = String(text ?? '').trim()
    const picked = Array.isArray(files) ? files.filter((f) => typeof f?.path === 'string' && f.path.trim()) : []
    if (picked.length > FILE_MAX_COUNT) { this.#toast('warn', this.t('toast.tooManyFiles', { n: FILE_MAX_COUNT })); return }
    // Images are validated before anything else: a rejected image must not even create the session.
    let imgs = []
    if (Array.isArray(images) && images.length) {
      const checked = validateImages(images)
      if (!checked.ok) { this.#toast('warn', this.t(IMAGE_REJECT_KEY[checked.reason] ?? 'toast.imageRejected', { name: checked.name, n: IMAGE_MAX_COUNT })); return }
      imgs = checked.images
      // `promptCapabilities.image` is decided by the runtime at initialize from the profile's default
      // model (dsh-acp: supportsAcpImagePrompts); a block sent anyway is refused with "not advertised".
      if (!this.acp.features?.prompt?.image) { this.#toast('warn', this.t('toast.imagesUnsupported')); return }
    }
    if (!textBody && !imgs.length && !picked.length) return
    // Picked files are read before anything is sent: workspace-relative, readable, and inlined only
    // when they are small text (binary or large files travel by path and the agent reads them itself).
    const extraFiles = []
    for (const file of picked) {
      const rel = this.#pickedPath(file.path)
      if (!rel) { this.#toast('warn', this.t('toast.fileOutsideWorkspace', { name: basename(file.path) })); return }
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(vscode.Uri.file(this.workspaceCwd), rel))
        const text = isProbablyText(bytes) ? new TextDecoder().decode(bytes) : null
        const small = text !== null && text.length <= FILE_INLINE_MAX_BYTES && text.split('\n').length <= this.settings().attachFileContentMaxLines
        extraFiles.push({ path: rel, content: this.settings().attachFileContent && small ? text : null })
      } catch (error) {
        this.#toast('warn', this.t('toast.fileUnreadable', { name: basename(rel), message: error.message }))
        return
      }
    }
    try {
      const ensured = await this.#ensureSession(tabId)
      let current = ensured ?? tab
      if (!current.sessionId) { this.#toast('warn', this.t('toast.runtimeNotConnected')); return }
      // Safety net: a queued model/effort the runtime has not confirmed yet is applied before the prompt.
      const queuedNow = Object.entries(current.pendingConfig ?? {})
      if (queuedNow.length && current.sessionId) { await this.#applyConfigWithRetry(tabId, queuedNow[0][0], queuedNow[0][1], { attempts: 1 }); current = this.#tab(tabId) ?? current }
      const ctx = this.editorContext(current)
      const fullText = buildPromptText(textBody, { ...ctx, extraFiles })
      const attachments = []
      if (ctx.selection?.text) attachments.push({ kind: 'selection', path: ctx.selection.path, lines: ctx.selection.endLine - ctx.selection.startLine + 1 })
      if (ctx.openFile) attachments.push({ kind: 'file', path: ctx.openFile.path, lines: null })
      for (const file of extraFiles) attachments.push({ kind: 'file', path: file.path, lines: null })
      for (const img of imgs) attachments.push({ kind: 'image', path: img.name, lines: null })
      current = setUserMessage(current, textBody, attachments)
      if (current.title !== tab.title) { this.titles.set(current.sessionId, current.title); this.registry.setTitle(tabId, current.title); await this.globalState.update(TITLES_KEY, Object.fromEntries(this.titles)); this.#rememberSession(current.sessionId, { title: current.title }) }
      this.registry.setInFlight(tabId, true)
      this.tabs.set(tabId, current)
      this.#persist(); this.#broadcastTab(tabId); this.#refreshSessions()

      const sessionId = current.sessionId
      const result = await this.acp.prompt({ sessionId, text: fullText, images: imgs })
      const after = this.tabs.get(tabId)
      if (after && after.sessionId === sessionId) { this.tabs.set(tabId, endTurn(after, result.stopReason)); this.registry.setInFlight(tabId, false); this.#persist(); this.#broadcastTab(tabId) }
    } catch (error) {
      const e = classifyError(error)
      this.log.error(`prompt failed: ${e.kind} ${e.message}`)
      const after = this.tabs.get(tabId)
      if (after) {
        this.tabs.set(tabId, e.kind === ERROR_KIND.DISCONNECTED ? setDisconnected(after) : failTurn(after, userMessage(e, this.t)))
        this.registry.setInFlight(tabId, false)
        this.#persist(); this.#broadcastTab(tabId)
      }
    }
  }

  async stopTurn(tabId) {
    const tab = this.#tab(tabId)
    if (!tab?.inFlight) return false
    this.policy.cancelAll(tab.sessionId)
    return this.acp?.notifyCancel({ sessionId: tab.sessionId }) ?? false
  }

  #onUpdate(params) {
    const entry = this.registry.bySession(params.sessionId)
    if (!entry) return
    const tab = this.tabs.get(entry.tabId)
    if (!tab) return
    this.tabs.set(entry.tabId, applyUpdate(tab, params))
    this.#broadcastTab(entry.tabId)
  }

  async #onPermission(params) {
    const entry = this.registry.bySession(params.sessionId)
    const tab = entry ? this.tabs.get(entry.tabId) : null
    const toolCallId = params.toolCall?.toolCallId ?? null
    const title = (tab && toolTitleOf(tab, toolCallId)) || params.toolCall?.title || 'Tool'
    if (entry && tab) { this.tabs.set(entry.tabId, addPermission(tab, params)); this.#broadcastTab(entry.tabId) }
    const decision = await this.policy.decide({ requestId: params.requestId, sessionId: params.sessionId, title, options: params.options ?? [] })
    if (entry && tab) { const t = this.tabs.get(entry.tabId); if (t) { this.tabs.set(entry.tabId, resolvePermission(t, params.requestId)); this.#broadcastTab(entry.tabId) } }
    return decision
  }

  async answerPermission(tabId, requestId, optionId, rememberKind) {
    const tab = this.#tab(tabId)
    if (!tab) return
    this.policy.answer({ requestId, optionId, rememberKind })
    const t = this.tabs.get(tabId)
    if (t) { this.tabs.set(tabId, resolvePermission(t, requestId)); this.#broadcastTab(tabId) }
  }

  async setConfig(tabId, configId, value) {
    const tab = this.#tab(tabId)
    if (!tab) return
    if (!tab.sessionId) {
      // Session still being created: remember the choice; #ensureSession applies it right after.
      this.tabs.set(tabId, setPendingConfig(tab, configId, value))
      this.#broadcastTab(tabId)
      void this.#ensureSession(tabId)
      return
    }
    try {
      const options = await this.acp.setConfigOption({ sessionId: tab.sessionId, configId, value })
      if (options) this.tabs.set(tabId, setConfig(tab, options))
      else this.tabs.set(tabId, { ...tab, config: { ...tab.config, [configId === 'model' ? 'model' : 'effort']: String(value) } })
      this.#broadcastTab(tabId)
    } catch (error) { const e = classifyError(error); this.log.warn(`set_config ${configId} failed: ${e.kind} ${e.message}`); this.#toast('error', userMessage(e, this.t)) }
  }

  /** Composer "权限" picker: persist `dshAcp.permissionMode`; the config listener applies it (policy, banner, snapshot). */
  async setPermissionMode(mode) {
    if (!Object.values(PERMISSION_MODE).includes(mode)) return false
    await vscode.workspace.getConfiguration('dshAcp').update('permissionMode', mode, vscode.ConfigurationTarget.Global)
    return true
  }

  /**
   * `/compact`: condense the session's older history now. ACP has no compact method, so the request
   * travels over the companion bridge and the plugin runs the runtime's own seam
   * (`compaction.compactNow`, the one the desktop's `/compact` command uses). Resolves true when the
   * runtime reported success; the outcome text lands on the tab as a notice either way.
   */
  async compact(tabId) {
    const tab = this.#tab(tabId)
    if (!tab) return false
    if (!this.bridge?.connected) { this.#toast('warn', this.t('toast.compactUnavailable')); return false }
    if (!tab.sessionId) { this.#toast('warn', this.t('toast.compactNoSession')); return false }
    if (tab.inFlight) { this.#toast('warn', this.t('toast.compactBusy')); return false }
    const requestId = randomUUID()
    this.tabs.set(tabId, { ...tab, notice: this.t('tab.compacting') })
    this.#broadcastTab(tabId)
    if (!this.bridge.compact(requestId, tab.sessionId)) { this.#toast('warn', this.t('toast.compactUnavailable')); return false }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.compacting.delete(requestId)
        const current = this.#tab(tabId)
        if (current) { this.tabs.set(tabId, { ...current, notice: this.t('tab.compactTimeout') }); this.#broadcastTab(tabId) }
        resolve(false)
      }, COMPACT_TIMEOUT_MS)
      timer.unref?.()
      this.compacting.set(requestId, { tabId, resolve, timer })
    })
  }

  /** Companion answered a `compact`: turn the result into a tab notice (host-localized). */
  #onCompacted(msg) {
    const pending = this.compacting.get(msg.requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.compacting.delete(msg.requestId)
    const tab = this.#tab(pending.tabId)
    if (tab) {
      const known = Object.keys(MESSAGES[this.locale] ?? {}).concat(Object.keys(MESSAGES.en))
      const failureKey = known.includes(`tab.compactFailed.${msg.code}`) ? `tab.compactFailed.${msg.code}` : 'tab.compactFailed.generic'
      const notice = !msg.ok
        ? this.t(failureKey, { message: msg.message ?? '' })
        : msg.empty ? this.t('tab.compactEmpty') : this.t('tab.compacted', { items: msg.items ?? 0, tokens: msg.tokens ?? 0 })
      this.tabs.set(pending.tabId, { ...tab, notice })
      this.#broadcastTab(pending.tabId)
    }
    pending.resolve(Boolean(msg.ok))
  }

  /** ➕ → "添加文件…": a workspace-scoped multi-select. The answer becomes chips in the composer (`pickedFiles`). */
  async pickFiles(tabId) {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      title: this.t('files.pickTitle'),
      openLabel: this.t('files.pickLabel'),
      defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
    })
    if (!uris?.length) return
    const paths = []
    for (const uri of uris) {
      const abs = uri.fsPath
      const rel = this.#pickedPath(abs)
      if (!rel) { this.#toast('warn', this.t('toast.fileOutsideWorkspace', { name: basename(abs) })); continue }
      let bytes = 0
      try { bytes = (await vscode.workspace.fs.stat(uri)).size ?? 0 } catch { bytes = 0 }
      paths.push({ path: rel, name: basename(abs), bytes })
    }
    if (paths.length) this.#broadcast({ type: FROM_HOST.PICKED_FILES, tabId, paths })
  }

  /** A picked path (absolute or workspace-relative) → workspace-relative, or null when it escapes the workspace folder. */
  #pickedPath(input) {
    const abs = resolve(this.workspaceCwd, String(input))
    const rel = this.#relative(abs)
    if (!rel || isAbsolute(rel) || rel === abs || rel.startsWith('..')) return null
    return rel
  }

  // ───────────────────────── sessions list ─────────────────────────

  /** Session list for the history picker: open tabs ∪ global index (every folder) ∪ the runtime's list for this cwd. */
  async #refreshSessions() {
    // History entries whose files are gone (cleared from another window) drop out of the index first,
    // so they leave the picker now instead of surfacing as "not resumable" when picked. The runtime does
    // not list sessions that are open in this process, so open tabs are exempt.
    if (this.acp?.features?.session.list) {
      try {
        const persisted = await this.#listPersistedSessions()
        if (persisted) {
          const open = new Set(this.registry.list().map((t) => t.sessionId))
          let dropped = 0
          for (const [sessionId] of this.index) if (!open.has(sessionId) && !persisted.has(sessionId)) { this.index.delete(sessionId); this.titles.delete(sessionId); dropped++ }
          if (dropped) { this.log.info(`history: dropped ${dropped} indexed session(s) that are no longer on disk`); this.#persistIndex() }
        }
      } catch (error) { this.log.debug(`session/list (all) failed: ${classifyError(error).message}`) }
    }
    const sessions = []
    const push = (entry) => { if (!sessions.some((x) => x.sessionId === entry.sessionId)) sessions.push(entry) }
    for (const t of this.registry.list()) if (t.sessionId) push({ sessionId: t.sessionId, cwd: t.cwd, folder: basename(t.cwd || this.workspaceCwd), title: t.title, open: true, updatedAt: this.index.get(t.sessionId)?.updatedAt ?? null })
    for (const [sessionId, meta] of this.index) push({ sessionId, cwd: meta.cwd, folder: basename(meta.cwd || this.workspaceCwd), title: meta.title || `${sessionId.slice(0, 8)}…`, open: false, updatedAt: meta.updatedAt ?? null })
    if (this.acp?.features?.session.list) {
      try {
        for (const s of await this.acp.listSessions({ cwd: this.workspaceCwd })) push({ sessionId: s.sessionId, cwd: s.cwd || this.workspaceCwd, folder: basename(s.cwd || this.workspaceCwd), title: this.titles.get(s.sessionId) ?? `${s.sessionId.slice(0, 8)}…`, open: false, updatedAt: null })
      } catch (error) { this.log.debug(`session/list failed: ${classifyError(error).message}`) }
    }
    sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    this.sessions = sessions
    this.#broadcast({ type: FROM_HOST.SESSIONS, sessions })
    this._onDidChangeSessions.fire(undefined)
  }

  // ───────────────────────── webview plumbing ─────────────────────────

  attachWebview(webview, extensionUri) {
    const bridge = new WebviewBridge({ webview, extensionUri, onMessage: (msg) => this.handleWebviewMessage(bridge, msg), onError: (error) => this.log.error(`webview message handler failed: ${error.message}`) })
    this.bridges.add(bridge)
    return {
      bridge,
      dispose: () => { this.bridges.delete(bridge); bridge.dispose() },
    }
  }

  /** One webview → host message (docs/webview-protocol.md §Webview → host). Public so tests can drive it. */
  async handleWebviewMessage(bridge, msg) {
    switch (msg.type) {
      // The editor VS Code restored on startup predates this controller: no editor event has fired yet,
      // so the first snapshot must read the active editor itself (feedback: "刚打开时当前文件没进会话框").
      case FROM_WEBVIEW.READY: this.#pushActiveFile(); this.#send(bridge, this.#snapshot()); break
      case FROM_WEBVIEW.PROMPT: this.sendPrompt(msg.tabId, String(msg.text ?? ''), Array.isArray(msg.images) ? msg.images : [], Array.isArray(msg.files) ? msg.files : []); break
      case FROM_WEBVIEW.CANCEL: this.stopTurn(msg.tabId); break
      case FROM_WEBVIEW.PERMISSION: this.answerPermission(msg.tabId, msg.requestId, msg.optionId, Boolean(msg.rememberKind)); break
      case FROM_WEBVIEW.NEW_SESSION: this.newSession(); break
      case FROM_WEBVIEW.RESUME_SESSION: this.resumeSession(msg.sessionId); break
      case FROM_WEBVIEW.CLOSE_SESSION: this.closeSession(msg.tabId); break
      case FROM_WEBVIEW.SET_ACTIVE_TAB: this.setActiveTab(msg.tabId); break
      case FROM_WEBVIEW.SET_CONFIG: this.setConfig(msg.tabId, msg.configId, msg.value); break
      case FROM_WEBVIEW.OPEN_FILE: this.#openFile(msg.path, msg.line); break
      case FROM_WEBVIEW.ANSWER_QUESTION: this.answerQuestion(msg.tabId, msg.requestId, msg.answers); break
      case FROM_WEBVIEW.SET_THEME: this.setTheme(msg.theme); break
      case FROM_WEBVIEW.SET_PERMISSION_MODE: this.setPermissionMode(msg.mode); break
      case FROM_WEBVIEW.PICK_FILES: this.pickFiles(msg.tabId); break
      case FROM_WEBVIEW.COMPACT: this.compact(msg.tabId); break
      case FROM_WEBVIEW.DELETE_SESSION: this.deleteSession(msg.sessionId).catch((e) => this.#toast('error', userMessage(classifyError(e), this.t))); break
      case FROM_WEBVIEW.DELETE_ALL_SESSIONS: this.deleteAllSessions().then(() => this.#toast('info', this.t('history.cleared'))).catch((e) => this.#toast('error', userMessage(classifyError(e), this.t))); break
      case FROM_WEBVIEW.SET_ATTACH_ACTIVE_FILE: { const t = this.#tab(msg.tabId); if (t) { this.tabs.set(msg.tabId, setAttachActiveFile(t, msg.attach)); this.#broadcastTab(msg.tabId) } break }
      case FROM_WEBVIEW.REFRESH_SESSIONS: this.#refreshSessions(); break
      case 'bannerAction': this.#bannerAction(msg.id); break
      default: this.log.debug(`ignoring webview message type ${msg.type}`)
    }
  }

  async #bannerAction(id) {
    if (id === BANNER_ACTION.LOGS) this.showLogs()
    else if (id === BANNER_ACTION.RECONNECT) this.reconnect()
    else if (id === BANNER_ACTION.INSTALL) {
      const pick = await vscode.window.showInformationMessage(this.t('install.info'), this.t('install.copy'), this.t('install.docs'))
      if (pick === this.t('install.docs')) vscode.env.openExternal(vscode.Uri.parse(DOCS_URL))
      if (pick === this.t('install.copy')) { vscode.env.clipboard.writeText(INSTALL_COMMAND[process.platform] ?? INSTALL_COMMAND.linux); this.#toast('info', process.platform === 'win32' ? this.t('toast.copiedWin') : this.t('toast.copied')) }
    } else if (id === BANNER_ACTION.NPX) {
      const settings = this.settings()
      await vscode.workspace.getConfiguration('dshAcp').update('command', `npx --yes @deepseek-ai/dsh@${settings.pinVersion}`, vscode.ConfigurationTarget.Global)
      this.#toast('info', this.t('toast.npxSet', { version: settings.pinVersion }))
      this.reconnect()
    }
  }

  async #openFile(path, line) {
    try {
      const abs = isAbsolute(path) ? path : vscode.Uri.joinPath(vscode.Uri.file(this.workspaceCwd), path).fsPath
      const doc = await vscode.workspace.openTextDocument(abs)
      const sel = line ? new vscode.Range(Math.max(0, line - 1), 0, Math.max(0, line - 1), 0) : undefined
      await vscode.window.showTextDocument(doc, { preview: true, selection: sel })
    } catch (error) { this.#toast('warn', this.t('toast.openFileFailed', { path, message: error.message })) }
  }

  showLogs() { this.log.show?.() }

  /** Persist `dshAcp.theme` (auto | dark | light); the webview re-renders from the next snapshot. */
  async setTheme(theme) {
    const next = [THEME.AUTO, THEME.DARK, THEME.LIGHT].includes(theme) ? theme : THEME.AUTO
    await vscode.workspace.getConfiguration('dshAcp').update('theme', next, vscode.ConfigurationTarget.Global)
    this.#broadcastSnapshot()
    return next
  }

  #relative(p) {
    try { const r = relative(this.workspaceCwd, p); return r && !r.startsWith('..') && !isAbsolute(r) ? r : p } catch { return p }
  }

  // ───────────────────────── broadcasting ─────────────────────────

  #snapshot() {
    return { type: FROM_HOST.SNAPSHOT, runtime: this.runtime, tabs: [...this.tabs.values()], activeTabId: this.registry.activeTabId, sessions: this.sessions ?? [], settings: { locale: this.locale, theme: this.settings().theme, permissionMode: this.policy.mode, attachOpenFile: this.settings().attachOpenFile, attachSelection: this.settings().attachSelection, cachedConfigOptions: this.configCache.get(this.resolved?.version ?? '') ?? null, activeFile: this.activeFile, imagePrompts: this.acp?.features?.prompt?.image === true } }
  }

  #broadcast(msg) { for (const b of this.bridges) b.post(msg).catch((e) => this.log.debug(`postMessage failed: ${e.message}`)) }
  #send(bridge, msg) { bridge.post(msg).catch((e) => this.log.debug(`postMessage failed: ${e.message}`)) }
  #broadcastSnapshot() { this.patches.flush(); this.#broadcast(this.#snapshot()) }
  #postTab(tabId) { const tab = this.tabs.get(tabId); if (tab) this.#broadcast({ type: FROM_HOST.PATCH, tab }) }
  #broadcastTab(tabId) { this.patches.touch(tabId) }
  #broadcastRuntime() { this.#broadcast({ type: FROM_HOST.RUNTIME, runtime: this.runtime }) }
  #toast(level, text) { this.#broadcast({ type: FROM_HOST.TOAST, level, text }); if (level === 'error') vscode.window.showErrorMessage(text) }

  #setRuntime(patch) { this.runtime = { ...this.runtime, ...patch }; this.#broadcastRuntime() }

  #refreshBridgeState() {
    const next = !this.bridge ? 'unavailable' : this.bridge.connected ? 'connected' : 'disconnected'
    if (this.runtime.bridge !== next) this.#setRuntime({ bridge: next })
  }

  #persist() { this.workspaceState.update(STATE_KEY, this.registry.serialize()).catch((e) => this.log.warn(`persist failed: ${e.message}`)) }
}
