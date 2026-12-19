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
import { isAbsolute, relative, sep } from 'node:path'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { resolveRuntime, DEFAULT_PIN, compareVersions, parseVersion } from './runtime/resolver.js'
import { ProcessManager } from './runtime/process.js'
import { AcpClient } from './acp/client.js'
import { classifyError, userMessage, ERROR_KIND } from './acp/errors.js'
import { createTab, setUserMessage, applyUpdate, addPermission, resolvePermission, endTurn, failTurn, setDisconnected, setSession, setConfig, toolTitleOf, addQuestion, resolveQuestion, expireQuestion, setChangedFiles } from './session/store.js'
import { buildPromptText } from './session/attach.js'
import { PermissionPolicy } from './session/permission.js'
import { SessionRegistry } from './session/registry.js'
import { startIdeMcpServer } from './ide-mcp/server.js'
import { createIdeTools } from './ide-mcp/tools.js'
import { DiffReviewManager } from './ide-mcp/diff-review.js'
import { WebviewBridge } from './webview/bridge.js'
import { createPatchCoalescer } from './webview/coalesce.js'
import { attachBridgeServer } from './bridge/server.js'
import { FROM_WEBVIEW, FROM_HOST, RUNTIME_STATE, TAB_STATUS, BANNER_ACTION, PERMISSION_MODE, BRIDGE } from './shared/protocol.js'
import { childEnv } from './runtime/env.js'

const STATE_KEY = 'dshAcp.registry'
const TITLES_KEY = 'dshAcp.sessionTitles'
const TOKEN_KEY = 'dshAcp.ideMcpToken'
const ACCEPTED_KEY = 'dshAcp.acceptedChanges'
const DOCS_URL = 'https://github.com/deepseek-ai/deepseek-harness'
const execFileAsync = promisify(execFile)
const AUTO_BANNER = 'Auto-approve is ON: every sandbox escalation is allowed without asking (dshAcp.permissionMode = auto).'

export class Controller {
  constructor({ log, secrets, workspaceState, globalState, command = process.execPath }) {
    this.log = log
    this.secrets = secrets
    this.workspaceState = workspaceState
    this.globalState = globalState
    this.events = new EventEmitter()
    this.registry = new SessionRegistry()
    this.tabs = new Map()
    this.bridges = new Set()
    this.policy = new PermissionPolicy({ mode: PERMISSION_MODE.ASK })
    this.titles = new Map(Object.entries(globalState.get(TITLES_KEY) ?? {}))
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
    this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('dshAcp.traceProtocol')) this.log.setTracing(this.settings().traceProtocol)
      if (!e.affectsConfiguration('dshAcp.permissionMode')) return
      const mode = this.settings().permissionMode
      this.policy.setMode(mode)
      if (mode === PERMISSION_MODE.AUTO) this.#setRuntime({ banner: { kind: 'warn', text: AUTO_BANNER } })
      else if (this.runtime.banner?.text === AUTO_BANNER) this.#setRuntime({ banner: null })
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
      const tab = createTab({ tabId: entry.tabId, cwd: entry.cwd || this.workspaceCwd, title: entry.title })
      this.tabs.set(entry.tabId, entry.sessionId ? { ...tab, sessionId: entry.sessionId, status: TAB_STATUS.DISCONNECTED } : tab)
    }

    this.#setRuntime({ state: RUNTIME_STATE.STARTING })
    if (!this.diffReview) this.diffReview = new DiffReviewManager({ log: this.log, onAccepted: (abs) => this.#recordAccepted(abs) })
    this.resolved = await resolveRuntime({ command: settings.command, pinVersion: settings.pinVersion })
    if (!this.resolved.command) {
      const tried = this.resolved.attempts.map((a) => `${a.source}: ${a.reason}`).join(' · ')
      this.log.error(`no dsh runtime found (${tried})`)
      this.#setRuntime({ state: RUNTIME_STATE.FAILED, version: null, source: null, banner: { kind: 'error', text: 'DSH runtime not found. Install the `dsh` command from the desktop app (menu → 管理 dsh 命令) or set `dshAcp.command`.', actions: [{ id: BANNER_ACTION.INSTALL, label: 'How to install' }, { id: BANNER_ACTION.NPX, label: 'Retry with npx' }] } })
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
      this.#setRuntime({ state: RUNTIME_STATE.RECONNECTING, banner: { kind: 'warn', text: info.error ? `Runtime failed to start: ${info.error}. Retrying…` : `Runtime exited (code ${info.code ?? 'null'}${info.signal ? `, ${info.signal}` : ''}). Reconnecting…`, actions: [{ id: BANNER_ACTION.LOGS, label: 'Show logs' }] } })
      this.#broadcastSnapshot()
    })
    this.pm.on('reconnect-scheduled', ({ attempt }) => { this.#setRuntime({ attempt }); this.#broadcastRuntime() })
    this.pm.on('stopped', () => { this.#setRuntime({ state: RUNTIME_STATE.STOPPED }); this.#broadcastRuntime() })
    this.pm.on('pollution-warning', ({ count }) => { this.#setRuntime({ banner: { kind: 'warn', text: `Runtime output is polluted (${count}+ non-JSON lines on stdout were dropped). Tools or plugins may be misbehaving.`, actions: [{ id: BANNER_ACTION.LOGS, label: 'Show logs' }] } }); this.#broadcastRuntime() })

    this.pm.start()
    // Resolve on success OR on an initialization failure so callers never hang on a broken runtime.
    await new Promise((resolve) => { this.acp.once('ready', resolve); this.acp.once('init-failed', resolve) })
  }

  async #initialize() {
    try {
      const features = await this.acp.initialize()
      const settings = this.settings()
      const banner = []
      if (settings.permissionMode === PERMISSION_MODE.AUTO) banner.unshift(AUTO_BANNER)
      const pinned = parseVersion(settings.pinVersion)
      if (this.resolved?.version && pinned && compareVersions(parseVersion(this.resolved.version), pinned) < 0) banner.push(`Running dsh ${this.resolved.version}; ${settings.pinVersion} is the version this build was verified against.`)
      if (this.mcp?.fellBack) banner.push(`IDE tools port ${settings.ideMcpPort} was busy; using ${this.mcp.port}. Sessions restored from an earlier window may have lost IDE tools.`)
      for (const w of features.warnings) banner.push(w)
      // Not READY yet: every restored session must be resumed first, otherwise a prompt sent on
      // READY would race `session/resume` and get "unknown session" from the runtime.
      this.#setRuntime({ version: this.resolved.version, source: this.resolved.source, banner: banner.length ? { kind: 'warn', text: banner.join(' '), actions: [{ id: BANNER_ACTION.LOGS, label: 'Show logs' }] } : null })
      if (features.prompt.image === false) this.log.info('runtime reports no image support in this profile (paste-image is text-only)')
      await this.#resumeRestoredTabs(features)
      if (!features.session.resume) this.#markUnresumableTabs()
      await this.#refreshSessions()
      this.#setRuntime({ state: RUNTIME_STATE.READY })
      this.#broadcastSnapshot()
    } catch (error) {
      const e = classifyError(error)
      this.log.error(`initialize failed: ${e.kind} ${e.message}`)
      this.#setRuntime({ state: RUNTIME_STATE.FAILED, banner: { kind: 'error', text: `Could not initialize the DSH runtime: ${userMessage(e)}`, actions: [{ id: BANNER_ACTION.RECONNECT, label: 'Reconnect' }, { id: BANNER_ACTION.LOGS, label: 'Show logs' }] } })
      this.#broadcastSnapshot()
      this.acp.emit('init-failed', e)
    }
  }

  /** A stock v1 runtime cannot resume: say so on every bound tab instead of leaving it "disconnected" forever. */
  #markUnresumableTabs() {
    for (const [id, tab] of this.tabs) {
      if (tab.sessionId && tab.status === TAB_STATUS.DISCONNECTED) {
        this.tabs.set(id, { ...tab, status: TAB_STATUS.ERROR, error: 'This runtime cannot resume sessions (session/resume is unsupported). Start a new session to continue here; the transcript stays in ~/.dsh.' })
        this.registry.setInFlight(id, false)
      }
    }
    this.#persist()
  }

  /** D-7: after (re)connecting, resume every tab that has a sessionId; flag interrupted turns. */
  async #resumeRestoredTabs(features) {
    if (!features.session.resume) return
    for (const [tabId, tab] of this.tabs) {
      if (!tab.sessionId) continue
      try {
        await this.acp.resumeSession({ sessionId: tab.sessionId, cwd: tab.cwd || this.workspaceCwd, mcpServers: this.#ideMcpServers() })
        const wasInFlight = this.registry.tabs.get(tabId)?.inFlight
        this.registry.setInFlight(tabId, false)
        const notice = wasInFlight
          ? 'Reconnected. The previous step was interrupted — send a message to continue.'
          : (tab.items.length ? 'Reconnected.' : 'Session resumed. Earlier messages are not replayed by ACP; they remain in the desktop app\'s transcript.')
        // Keep whatever history this tab already shows; only the status and notice change.
        this.tabs.set(tabId, { ...tab, status: TAB_STATUS.IDLE, inFlight: false, error: null, notice })
      } catch (error) {
        const e = classifyError(error)
        this.log.warn(`resume ${tab.sessionId?.slice(0, 8)} failed: ${e.kind} ${e.message}`)
        this.tabs.set(tabId, failTurn({ ...tab, inFlight: false }, userMessage(e)))
        this.registry.setInFlight(tabId, false)
      }
    }
    this.#persist()
  }

  async stop() {
    this.stopping = true
    this.policy.cancelAll()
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
    if (!sent) this.#toast('warn', 'The runtime is not connected to the extension bridge; the answer was not delivered.')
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
    if (!paths.length) { vscode.window.showInformationMessage('DSH: no accepted changes in this workspace yet.'); return }
    const sections = []
    for (const root of (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)) {
      const inside = paths.filter((p) => p === root || p.startsWith(root + sep))
      if (!inside.length) continue
      const repoRoot = await this.#gitTopLevel(root)
      if (!repoRoot) { sections.push(`# ${root} (not a git repository)\nAccepted files:\n${inside.map((p) => '- ' + relative(root, p)).join('\n')}\n`); continue }
      const rel = inside.map((p) => relative(repoRoot, p))
      const run = (args) => execFileAsync('git', ['--no-pager', ...args, '--', ...rel], { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024, timeout: 20_000 })
        .then((r) => r.stdout, (error) => { this.log.debug(`git ${args[0]} failed: ${error.message}`); return '' })
      const [status, diff, untracked] = await Promise.all([run(['status', '--porcelain']), run(['diff', '--no-color', 'HEAD']), run(['ls-files', '--others', '--exclude-standard'])])
      const label = relative(root, repoRoot)
      const body = [status ? `Working tree status:\n${status}` : '', diff ? `Diff against HEAD:\n${diff}` : '', untracked ? `New (untracked) files:\n${untracked}` : '']
        .filter(Boolean).join('\n\n') || 'No git differences reported for these files (unchanged, git-ignored, or outside the index).'
      sections.push([`# ${label.startsWith('..') ? repoRoot : (label || root)}`, `Accepted files:\n${rel.map((p) => '- ' + p).join('\n')}`, body].join('\n\n') + '\n')
    }
    const doc = await vscode.workspace.openTextDocument({ language: 'diff', content: `# DSH session changes — accepted through openDiff (${paths.length} file(s))\n${paths.map((p) => '#   ' + p).join('\n')}\n\n${sections.join('\n')}` })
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
    this.registry.open({ tabId, cwd: this.workspaceCwd })
    this.tabs.set(tabId, createTab({ tabId, cwd: this.workspaceCwd }))
    this.#persist(); this.#broadcastSnapshot()
    this.events.emit('didChangeTabs')
    return tabId
  }

  /** Open a tab for a server-side session (resume on demand when the runtime is ready). */
  async resumeSession(sessionId, { cwd, title } = {}) {
    const existing = this.registry.bySession(sessionId)
    if (existing) { this.registry.setActive(existing.tabId); this.#broadcastSnapshot(); return existing.tabId }
    const tabId = randomUUID()
    this.registry.open({ tabId, cwd: cwd || this.workspaceCwd, title: title || this.titles.get(sessionId) || 'Resumed session' })
    this.registry.bind(tabId, sessionId)
    const tab = { ...createTab({ tabId, cwd: cwd || this.workspaceCwd, title: title || this.titles.get(sessionId) || 'Resumed session' }), sessionId, notice: 'Resuming…' }
    this.tabs.set(tabId, tab)
    if (this.runtime.state === RUNTIME_STATE.READY && this.acp?.features?.session.resume) {
      try {
        await this.acp.resumeSession({ sessionId, cwd: tab.cwd, mcpServers: this.#ideMcpServers() })
        this.tabs.set(tabId, { ...tab, status: TAB_STATUS.IDLE, notice: 'Session resumed. Earlier messages are not replayed by ACP; they remain in the desktop app\'s transcript.' })
      } catch (error) {
        this.tabs.set(tabId, failTurn({ ...tab, inFlight: false }, userMessage(classifyError(error))))
      }
    }
    this.#persist(); this.#broadcastSnapshot(); this.#refreshSessions()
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

  // ───────────────────────── prompts ─────────────────────────

  /** Current editor context for attachments (D-11). Returns null when the editor is outside the workspace. */
  editorContext() {
    const settings = this.settings()
    const editor = vscode.window.activeTextEditor
    if (!editor) return { openFile: null, selection: null }
    const fsPath = editor.document.uri.fsPath
    const inWorkspace = this.#relative(fsPath) !== fsPath || fsPath.startsWith(this.workspaceCwd)
    if (!inWorkspace) return { openFile: null, selection: null }
    const sel = editor.selection
    const openFile = { path: this.#relative(fsPath), line: sel.active.line + 1 }
    const selection = { path: this.#relative(fsPath), startLine: sel.start.line + 1, endLine: sel.end.line + 1, startColumn: sel.start.character + 1, text: sel.isEmpty ? '' : editor.document.getText(sel) }
    return { openFile: settings.attachOpenFile ? openFile : null, selection: settings.attachSelection ? selection : null }
  }

  async sendPrompt(tabId, text) {
    const tab = this.#tab(tabId)
    if (!tab) return
    if (this.runtime.state !== RUNTIME_STATE.READY || !this.acp?.connected) { this.#toast('warn', 'The DSH runtime is not connected yet.'); return }
    if (tab.inFlight) { this.#toast('warn', 'A turn is already running in this session.'); return }
    try {
      let current = tab
      if (!current.sessionId) {
        const created = await this.acp.newSession({ cwd: current.cwd, mcpServers: this.#ideMcpServers() })
        current = setSession(current, created)
        this.registry.bind(tabId, created.sessionId)
      }
      const fullText = buildPromptText(text, this.editorContext())
      current = setUserMessage(current, text)
      if (current.title !== tab.title) { this.titles.set(current.sessionId, current.title); this.registry.setTitle(tabId, current.title); await this.globalState.update(TITLES_KEY, Object.fromEntries(this.titles)) }
      this.registry.setInFlight(tabId, true)
      this.tabs.set(tabId, current)
      this.#persist(); this.#broadcastTab(tabId); this.#refreshSessions()

      const sessionId = current.sessionId
      const result = await this.acp.prompt({ sessionId, text: fullText })
      const after = this.tabs.get(tabId)
      if (after && after.sessionId === sessionId) { this.tabs.set(tabId, endTurn(after, result.stopReason)); this.registry.setInFlight(tabId, false); this.#persist(); this.#broadcastTab(tabId) }
    } catch (error) {
      const e = classifyError(error)
      this.log.error(`prompt failed: ${e.kind} ${e.message}`)
      const after = this.tabs.get(tabId)
      if (after) {
        this.tabs.set(tabId, e.kind === ERROR_KIND.DISCONNECTED ? setDisconnected(after) : failTurn(after, userMessage(e)))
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
    if (!tab?.sessionId) return
    try {
      const options = await this.acp.setConfigOption({ sessionId: tab.sessionId, configId, value })
      if (options) this.tabs.set(tabId, setConfig(tab, options))
      else this.tabs.set(tabId, { ...tab, config: { ...tab.config, [configId === 'model' ? 'model' : 'effort']: String(value) } })
      this.#broadcastTab(tabId)
    } catch (error) { this.#toast('error', userMessage(classifyError(error))) }
  }

  // ───────────────────────── sessions list ─────────────────────────

  async #refreshSessions() {
    if (!this.acp?.features?.session.list) return
    let listed = []
    try { listed = await this.acp.listSessions({ cwd: this.workspaceCwd }) } catch (error) { this.log.debug(`session/list failed: ${classifyError(error).message}`); return }
    const sessions = []
    for (const t of this.registry.list()) if (t.sessionId) sessions.push({ sessionId: t.sessionId, cwd: t.cwd, title: t.title, open: true })
    for (const s of listed) if (!sessions.some((x) => x.sessionId === s.sessionId)) sessions.push({ sessionId: s.sessionId, cwd: s.cwd, title: this.titles.get(s.sessionId) ?? `${s.sessionId.slice(0, 8)}…`, open: false })
    this.sessions = sessions
    this.#broadcast({ type: FROM_HOST.SESSIONS, sessions })
    this._onDidChangeSessions.fire(undefined)
  }

  // ───────────────────────── webview plumbing ─────────────────────────

  attachWebview(webview, extensionUri) {
    const bridge = new WebviewBridge({ webview, extensionUri, onMessage: (msg) => this.#onWebviewMessage(bridge, msg), onError: (error) => this.log.error(`webview message handler failed: ${error.message}`) })
    this.bridges.add(bridge)
    return {
      bridge,
      dispose: () => { this.bridges.delete(bridge); bridge.dispose() },
    }
  }

  async #onWebviewMessage(bridge, msg) {
    switch (msg.type) {
      case FROM_WEBVIEW.READY: this.#send(bridge, this.#snapshot()); break
      case FROM_WEBVIEW.PROMPT: this.sendPrompt(msg.tabId, String(msg.text ?? '')); break
      case FROM_WEBVIEW.CANCEL: this.stopTurn(msg.tabId); break
      case FROM_WEBVIEW.PERMISSION: this.answerPermission(msg.tabId, msg.requestId, msg.optionId, Boolean(msg.rememberKind)); break
      case FROM_WEBVIEW.NEW_SESSION: this.newSession(); break
      case FROM_WEBVIEW.RESUME_SESSION: this.resumeSession(msg.sessionId); break
      case FROM_WEBVIEW.CLOSE_SESSION: this.closeSession(msg.tabId); break
      case FROM_WEBVIEW.SET_ACTIVE_TAB: this.setActiveTab(msg.tabId); break
      case FROM_WEBVIEW.SET_CONFIG: this.setConfig(msg.tabId, msg.configId, msg.value); break
      case FROM_WEBVIEW.OPEN_FILE: this.#openFile(msg.path, msg.line); break
      case FROM_WEBVIEW.ANSWER_QUESTION: this.answerQuestion(msg.tabId, msg.requestId, msg.answers); break
      case FROM_WEBVIEW.REFRESH_SESSIONS: this.#refreshSessions(); break
      case 'bannerAction': this.#bannerAction(msg.id); break
      default: this.log.debug(`ignoring webview message type ${msg.type}`)
    }
  }

  async #bannerAction(id) {
    if (id === BANNER_ACTION.LOGS) this.showLogs()
    else if (id === BANNER_ACTION.RECONNECT) this.reconnect()
    else if (id === BANNER_ACTION.INSTALL) {
      const pick = await vscode.window.showInformationMessage('Install the `dsh` command from the DeepSeek Harness desktop app: menu → 管理 dsh 命令 (or symlink its bundled CLI into /usr/local/bin).', 'Copy symlink command', 'Open docs')
      if (pick === 'Open docs') vscode.env.openExternal(vscode.Uri.parse(DOCS_URL))
      if (pick === 'Copy symlink command') { vscode.env.clipboard.writeText('sudo ln -s "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" /usr/local/bin/dsh'); this.#toast('info', 'Copied. Run it in a terminal, then reconnect.') }
    } else if (id === BANNER_ACTION.NPX) {
      const settings = this.settings()
      await vscode.workspace.getConfiguration('dshAcp').update('command', `npx --yes @deepseek-ai/dsh@${settings.pinVersion}`, vscode.ConfigurationTarget.Global)
      this.#toast('info', `Set dshAcp.command to use npx @deepseek-ai/dsh@${settings.pinVersion}. Reconnecting…`)
      this.reconnect()
    }
  }

  async #openFile(path, line) {
    try {
      const abs = isAbsolute(path) ? path : vscode.Uri.joinPath(vscode.Uri.file(this.workspaceCwd), path).fsPath
      const doc = await vscode.workspace.openTextDocument(abs)
      const sel = line ? new vscode.Range(Math.max(0, line - 1), 0, Math.max(0, line - 1), 0) : undefined
      await vscode.window.showTextDocument(doc, { preview: true, selection: sel })
    } catch (error) { this.#toast('warn', `Could not open ${path}: ${error.message}`) }
  }

  showLogs() { this.log.show?.() }

  #relative(p) {
    try { const r = relative(this.workspaceCwd, p); return r && !r.startsWith('..') && !isAbsolute(r) ? r : p } catch { return p }
  }

  // ───────────────────────── broadcasting ─────────────────────────

  #snapshot() {
    return { type: FROM_HOST.SNAPSHOT, runtime: this.runtime, tabs: [...this.tabs.values()], activeTabId: this.registry.activeTabId, sessions: this.sessions ?? [], settings: { permissionMode: this.policy.mode, attachOpenFile: this.settings().attachOpenFile, attachSelection: this.settings().attachSelection } }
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
