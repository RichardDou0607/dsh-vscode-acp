/**
 * dsh-vscode-bridge — companion plugin for "DSH for VS Code" (PLAN Phase 4, route B).
 *
 * ACP has no elicitation: when the agent calls `ask_user_question`, `ctx.userQuestions.ask()`
 * dispatches the Agent-scoped `user-questions/request` waterfall and, with no answerer, fails with
 * `NO_PROVIDER`. This plugin registers a root-scope answerer (root listeners are part of every
 * Agent scope) that, when the extension is connected, forwards the questions over a loopback
 * WebSocket and resolves with the user's answers. When the extension is NOT connected it calls
 * `next()`, so a plain `dsh --profile vscode` behaves exactly like `acp`.
 *
 * It also tells the extension which files a turn changed. DSH's own recorder
 * (`@deepseek-ai/dsh-workspace-changes`) hard-depends on the desktop-only `fs` service, so the plugin
 * does what that recorder does at its core: snapshots the session's working directory at `turn/start`,
 * snapshots again at `turn/end`, and forwards the difference (added / modified / deleted). Bash writes
 * and file-tool edits are both caught because the diff is taken on disk, not on tool events.
 *
 * Connection: the extension listens for WebSocket upgrades on its IDE MCP HTTP server and hands the
 * URL + token to this process through the environment (DSH_VSCODE_BRIDGE_URL / DSH_VSCODE_BRIDGE_TOKEN).
 * The first frame is `hello{token}`; nothing else is accepted before the server's `welcome`.
 *
 * Zero dependencies: Node ≥ 22 global WebSocket. Never writes to stdout (ACP transport lives there).
 */
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// ───────────────────────────── change detection (pure, exported for tests) ─────────────────────────────

/** Directories/files never walked or diffed (vendored output, VCS internals, OS noise). */
export const DEFAULT_IGNORE = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', '.cache', '.next', '.turbo', '__pycache__', '.DS_Store', '.vscode-test'])
export const DEFAULT_MAX_ENTRIES = 20_000

/**
 * Flat map of `relative path → { size, mtimeMs }` under `root`. Symlinked directories are not
 * followed; `truncated` is set when `maxEntries` capped the walk (callers then skip the diff).
 * @param {string} root
 * @param {{ ignore?: Set<string>, maxEntries?: number }} [options]
 */
export function snapshotTree(root, { ignore = DEFAULT_IGNORE, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  /** @type {Map<string, { size: number, mtimeMs: number }>} */
  const files = new Map()
  let truncated = false
  const walk = (dir, rel) => {
    if (files.size >= maxEntries) { truncated = true; return }
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (files.size >= maxEntries) { truncated = true; return }
      if (ignore.has(entry.name)) continue
      const abs = join(dir, entry.name)
      const path = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) { if (!entry.isSymbolicLink()) walk(abs, path) }
      else if (entry.isFile()) {
        try { const st = statSync(abs); files.set(path, { size: st.size, mtimeMs: Math.floor(st.mtimeMs) }) } catch { /* vanished between readdir and stat */ }
      }
    }
  }
  walk(root, '')
  return { files, truncated }
}

/** Difference between two snapshots: added / modified (size or mtime) / deleted, sorted by path. */
export function diffSnapshots(before, after) {
  const files = []
  for (const [path, meta] of after.files) {
    const prev = before.files.get(path)
    if (!prev) files.push({ path, display: path, kind: 'added' })
    else if (prev.size !== meta.size || prev.mtimeMs !== meta.mtimeMs) files.push({ path, display: path, kind: 'modified' })
  }
  for (const path of before.files.keys()) if (!after.files.has(path)) files.push({ path, display: path, kind: 'deleted' })
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { files, truncated: Boolean(before.truncated || after.truncated) }
}

export const name = 'vscode-bridge'
/** Every service is optional: the plugin stays inert where a capability is not composed. */
export const inject = []

/** @param {() => any} */
const stderrLog = {
  info: (...a) => process.stderr.write(`[vscode-bridge] ${a.join(' ')}\n`),
  warn: (...a) => process.stderr.write(`[vscode-bridge] warn: ${a.join(' ')}\n`),
  error: (...a) => process.stderr.write(`[vscode-bridge] error: ${a.join(' ')}\n`),
  debug: () => {},
}

// ───────────────────────────── client (exported for tests) ─────────────────────────────

/**
 * Reconnecting WebSocket client with request/answer correlation.
 * @param {{ url: string, token: string, log?: object, reconnectMs?: number, WebSocketImpl?: typeof WebSocket }} options
 */
export function createClient({ url, token, log = stderrLog, reconnectMs = 1_500, WebSocketImpl = globalThis.WebSocket }) {
  let ws = null
  let connected = false
  let stopped = false
  let reconnectTimer = null
  let seq = 0
  /** @type {Map<string, { resolve: (answers: any) => void, reject: (error: Error) => void }>} */
  const pending = new Map()
  const listeners = { answerResult: new Set(), welcome: new Set(), questionExpired: new Set() }

  const connect = () => {
    if (stopped) return
    let socket
    try { socket = new WebSocketImpl(url) } catch (error) { log.warn(`cannot create socket: ${error.message}`); schedule(); return }
    ws = socket
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'hello', token, protocol: 1, pid: process.pid, version: process.env.DSH_VERSION ?? null }))
    })
    socket.addEventListener('message', (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (msg.type === 'welcome') {
        connected = true
        log.info(`connected to the extension at ${url}`)
        for (const fn of listeners.welcome) fn(msg)
        return
      }
      if (msg.type === 'answer') {
        const p = pending.get(msg.requestId)
        if (!p) return
        pending.delete(msg.requestId)
        p.resolve(msg.answers)
      }
    })
    socket.addEventListener('close', (event) => {
      const was = connected
      connected = false
      ws = null
      if (was) log.info(`disconnected from the extension (code ${event.code})`)
      if (!stopped) schedule()
    })
    socket.addEventListener('error', () => { /* 'close' follows; stay quiet to not spam stderr while the extension is away */ })
  }

  const schedule = () => {
    if (reconnectTimer || stopped) return
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect() }, reconnectMs)
    reconnectTimer.unref?.()
  }

  const notify = (msg) => {
    if (!connected || !ws) return false
    ws.send(JSON.stringify(msg))
    return true
  }

  return {
    get connected() { return connected },
    get pendingCount() { return pending.size },
    start() { connect() },
    stop() {
      stopped = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      for (const p of pending.values()) p.reject(new Error('bridge stopped'))
      pending.clear()
      try { ws?.close(1000, 'plugin disposed') } catch {}
    },
    onWelcome(fn) { listeners.welcome.add(fn); return () => listeners.welcome.delete(fn) },
    /** Forward a question; resolves with `answers` ([{ id, selected, custom? }]) when the user answers. */
    ask({ requestId, sessionId, callId, questions, intent, timed }) {
      return new Promise((resolve, reject) => {
        pending.set(requestId, { resolve, reject })
        const sent = notify({ type: 'question', requestId, sessionId, callId: callId ?? null, questions, intent: intent ?? null, timed: Boolean(timed) })
        if (!sent) { pending.delete(requestId); reject(new Error('bridge not connected')) }
      })
    },
    /** Tell the extension a timed wait ended (the question stays answerable on the runtime). */
    expired(requestId, sessionId, reason) { return notify({ type: 'question-expired', requestId, sessionId, reason: reason ?? 'timeout' }) },
    changes(sessionId, seq, files) { return notify({ type: 'changes', sessionId, seq, files }) },
    /** Resolve a pending ask locally (e.g. the runtime aborted the tool call). */
    settle(requestId, answers) { const p = pending.get(requestId); if (!p) return false; pending.delete(requestId); p.resolve(answers); return true },
  }
}

// ───────────────────────────── plugin ─────────────────────────────

/**
 * @param {import('@deepseek-ai/dsh-base').Context} ctx
 * @param {{ url?: string, token?: string, reconnectMs?: number }} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const log = ctx.logger ?? stderrLog
  const url = process.env.DSH_VSCODE_BRIDGE_URL ?? rawConfig.url
  const token = process.env.DSH_VSCODE_BRIDGE_TOKEN ?? rawConfig.token
  if (!url || !token) { log.info?.('inert: not launched by the VS Code extension (no DSH_VSCODE_BRIDGE_URL/TOKEN)'); return }

  const client = createClient({ url, token, log, reconnectMs: rawConfig.reconnectMs ?? 1_500 })
  ctx.effect(() => {
    client.start()
    return () => client.stop()
  }, 'vscode-bridge: extension socket')

  const userQuestions = typeof ctx.get === 'function' ? ctx.get('userQuestions') : ctx.userQuestions
  const workspaceChanges = typeof ctx.get === 'function' ? ctx.get('workspaceChanges') : ctx.workspaceChanges
  const debug = Boolean(process.env.DSH_VSCODE_BRIDGE_DEBUG)
  const debugLog = (...a) => { if (debug) process.stderr.write(`[vscode-bridge:debug] ${a.join(' ')}\n`) }
  debugLog(`user-questions answerer ${userQuestions ? 'ready' : 'unavailable (service not composed)'}; workspace-changes ${workspaceChanges ? 'ready' : `unavailable (keys: ${Object.keys(workspaceChanges ?? {}).join(',') || 'none'})`}`)
  log.info(`user-questions answerer ${userQuestions ? 'ready' : 'unavailable (service not composed)'}; workspace-changes ${workspaceChanges ? 'ready' : 'unavailable (recorder not composed)'}`)
  let seq = 0

  ctx.on('user-questions/request', async (request, next) => {
    // Every agent in this process belongs to the extension; when it is not connected, behave like plain acp.
    if (!client.connected) return next()
    const agent = request.agent
    const sessionId = agent?.id ?? agent?.session?.header?.id ?? null
    const callId = request.wait?.callId ?? null
    const requestId = callId ?? `q-${++seq}`
    const timed = Boolean(request.timeout)
    const questions = (request.questions ?? []).map((q) => ({ id: q.id, question: q.question, detail: q.detail ?? null, header: q.header ?? null, options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description ?? null })), multiSelect: Boolean(q.multiSelect), intent: q.intent ?? null }))
    log.info(`question ${requestId} for session ${String(sessionId).slice(0, 8)} (${questions.length} question(s)${timed ? ', timed' : ''})`)

    const onAbort = () => {
      const reason = request.signal?.reason?.code ?? 'aborted'
      client.expired(requestId, sessionId, reason)
      // The runtime no longer waits (timed out or the turn was cancelled): end the dangling
      // waterfall with an empty batch. Timed questions stay answerable on the runtime as "continued".
      client.settle(requestId, questions.map((q) => ({ id: q.id, selected: [] })))
    }
    request.signal?.addEventListener('abort', onAbort, { once: true })

    const answers = await client.ask({ requestId, sessionId, callId, questions, intent: questions[0]?.intent ?? null, timed })
    request.signal?.removeEventListener('abort', onAbort)
    if (!Array.isArray(answers)) return next()
    return { answers }
  })

  // ── changed files: snapshot the session cwd at turn/start, diff at turn/end (recorder-free) ──
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
  const cwdOf = (session) => {
    try { const dir = workingDirectory?.get?.(session); if (typeof dir === 'string' && dir) return dir } catch { /* fall through */ }
    return session?.header?.cwd ?? session?.cwd ?? process.cwd()
  }
  /** @type {Map<string, { before: ReturnType<typeof snapshotTree>, cwd: string }>} */
  const turns = new Map()

  // (A `workspace/changes` recorder event, when a profile composes one, wins over our diff below.)
  ctx.on('session/event', (session, event) => {
    debugLog(`session/event ${event?.type ?? '?'} seq=${event?.seq ?? '?'}`)
    const sessionId = session?.header?.id ?? session?.id ?? null
    if (event?.type === 'turn/start') {
      if (!client.connected || !sessionId) return
      const cwd = cwdOf(session)
      turns.set(sessionId, { before: snapshotTree(cwd), cwd })
      return
    }
    if (event?.type === 'turn/end') {
      const open = sessionId ? turns.get(sessionId) : undefined
      if (!open) return
      turns.delete(sessionId)
      if (!client.connected) return
      const diff = diffSnapshots(open.before, snapshotTree(open.cwd))
      debugLog(`turn/end session ${String(sessionId).slice(0, 8)} changed=${diff.files.length} truncated=${diff.truncated}`)
      if (!diff.truncated && diff.files.length) client.changes(sessionId, event.seq, diff.files)
      return
    }
    if (event?.type !== 'workspace/changes' || !client.connected) return
    try {
      const summary = workspaceChanges && typeof workspaceChanges.summary === 'function' ? workspaceChanges.summary(sessionId, event.seq) : undefined
      debugLog(`workspace/changes seq=${event.seq} summary=${summary ? `${summary.files?.length ?? 0} file(s)` : 'undefined'}`)
      if (summary) client.changes(sessionId, event.seq, summary.files ?? [])
    } catch (error) { log.warn?.(`workspace/changes summary failed: ${error.message}`) }
  })
}

export default apply
