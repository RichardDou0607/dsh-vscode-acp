/**
 * AcpClient — thin typed wrapper over `@agentclientprotocol/sdk` for exactly the methods the
 * extension uses. Owns one connection at a time; ProcessManager hands it a fresh
 * `{ input, output }` pair after every (re)spawn and the controller calls `initialize()`.
 *
 * Serialization note from the SDK docs: notification handlers are dispatched without awaiting
 * async work, so the update handler below is synchronous (the SessionStore reducer is pure).
 */
import { EventEmitter } from 'node:events'
import { Readable, Writable } from 'node:stream'
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { detectFeatures } from './feature-detect.js'
import { AcpError, classifyError, ERROR_KIND } from './errors.js'
import { buildPromptBlocks } from '../shared/images.js'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000 // hard cap; turns are cancelled via session/cancel

export class AcpClient extends EventEmitter {
  constructor({ log, name = 'dsh-vscode-acp', timeoutMs = DEFAULT_TIMEOUT_MS, promptTimeoutMs = DEFAULT_PROMPT_TIMEOUT_MS } = {}) {
    super()
    this.log = log
    this.name = name
    this.timeoutMs = timeoutMs
    this.promptTimeoutMs = promptTimeoutMs
    this.connection = null
    this.features = null
    this.initializeResponse = null
    this.closed = false
    /** Set by the controller: ({ sessionId, update }) => void — must be synchronous. */
    this.onUpdate = null
    /** Set by the controller: (params) => Promise<{ outcome: 'selected'|'cancelled', optionId?: string }>. */
    this.onPermission = null
  }

  get connected() { return Boolean(this.connection) && !this.closed }

  /** Attach to a fresh transport pair from ProcessManager. Does not send anything yet. */
  connect({ input, output }) {
    this.#teardown()
    this.closed = false
    const app = client({ name: this.name })
      .onNotification(methods.client.session.update, (ctx) => {
        this.log.trace('← session/update', ctx.params?.update?.sessionUpdate, ctx.params?.sessionId)
        try { this.onUpdate?.(ctx.params) } catch (error) { this.log.error('update handler threw:', error.message) }
      })
      .onRequest(methods.client.session.requestPermission, async (ctx) => {
        this.log.trace('← session/request_permission', ctx.requestId, ctx.params?.toolCall?.toolCallId)
        // The JSON-RPC id lives on the context, not in params; the policy dedupes by it (D-6).
        const outcome = (await this.onPermission?.({ ...ctx.params, requestId: ctx.requestId })) ?? { outcome: 'cancelled' }
        this.log.trace('→ permission outcome', outcome.outcome)
        return { outcome }
      })
      .onNotification('*', (ctx) => this.log.trace('← (unhandled notification)', ctx.method))
      .onRequest('*', (ctx) => { this.log.trace('← (unhandled request)', ctx.method); return null })
    const stream = ndJsonStream(Writable.toWeb(input), Readable.toWeb(output))
    const conn = app.connect(stream)
    this.connection = conn
    conn.closed.then(() => {
      // A superseded connection (reconnect, teardown) also resolves `closed` — only the CURRENT one
      // may mark the client closed and notify, otherwise the controller restarts a healthy runtime.
      if (this.connection !== conn) { this.log.debug('stale ACP connection closed (ignored)'); return }
      this.closed = true
      this.log.debug('ACP connection closed')
      this.emit('closed')
    })
    this.emit('connected')
  }

  async #teardown() {
    const c = this.connection
    this.connection = null
    if (c) { try { c.close() } catch (e) { this.log.debug('connection close:', e.message) } }
  }

  /** `initialize` + feature detection. Resolves with features; emits `ready`. */
  async initialize() {
    this.#assertConnected()
    const response = await this.#request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }, this.timeoutMs)
    this.initializeResponse = response
    this.features = detectFeatures(response)
    this.log.info(`initialized: ${this.features.agentInfo.name ?? '?'} ${this.features.agentInfo.version ?? '?'} · protocol ${this.features.protocolVersion}`)
    for (const w of this.features.warnings) this.log.warn(w)
    this.emit('ready', { features: this.features, response })
    return this.features
  }

  async newSession({ cwd, mcpServers = [] }) {
    this.#assertConnected()
    const result = await this.#request(methods.agent.session.new, { cwd, mcpServers }, this.timeoutMs)
    return { sessionId: result.sessionId, configOptions: result.configOptions ?? [] }
  }

  /** Persisted sessions (DSH pages them; every page is followed). Without `cwd` the whole store is listed. */
  async listSessions({ cwd, maxPages = 50 } = {}) {
    this.#assertConnected()
    const sessions = []
    let cursor
    for (let page = 0; page < maxPages; page++) {
      const result = await this.#request(methods.agent.session.list, { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }, this.timeoutMs)
      sessions.push(...(result?.sessions ?? []))
      cursor = result?.nextCursor
      if (!cursor) break
    }
    return sessions
  }

  /**
   * Resume a persisted session. DSH's extension accepts the same `mcpServers` as `session/new`
   * and re-mounts them (verified by spike/acp-probe-resume-mcp.mjs); without it the resumed
   * session loses every MCP tool ("unknown tool") — so the controller always passes the IDE server.
   */
  /** Resumes a persisted session. Returns the session's `configOptions` (DSH sends them; ACP does not require them). */
  async resumeSession({ sessionId, cwd, mcpServers = [] }) {
    this.#assertConnected()
    const result = await this.#request(methods.agent.session.resume, { sessionId, cwd, mcpServers }, this.timeoutMs)
    return result?.configOptions ?? null
  }

  async closeSession({ sessionId }) {
    this.#assertConnected()
    await this.#request(methods.agent.session.close, { sessionId }, this.timeoutMs)
  }

  /** Resolves with the refreshed `configOptions` (DSH returns them; stock v1 may not). */
  async setConfigOption({ sessionId, configId, value }) {
    this.#assertConnected()
    const result = await this.#request(methods.agent.session.setConfigOption, { sessionId, configId, value }, this.timeoutMs)
    return result?.configOptions ?? null
  }

  /**
   * Runs one turn. Resolves `{ stopReason }`; `cancelled` is a normal outcome (D-15), not an error.
   * Throws AcpError(kind=disconnected) if the runtime dies mid-turn.
   */
  async prompt({ sessionId, text, images = [] }) {
    this.#assertConnected()
    try {
      const result = await this.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: buildPromptBlocks(text, images) }, { cancellationSignal: AbortSignal.timeout(this.promptTimeoutMs), stopWaitingOnCancel: true })
      return { stopReason: result?.stopReason ?? 'end_turn' }
    } catch (error) {
      const classified = classifyError(error)
      if (classified.kind === ERROR_KIND.CANCELLED) return { stopReason: 'cancelled' }
      throw classified
    }
  }

  notifyCancel({ sessionId }) {
    if (!this.connected) return false
    this.connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch((e) => this.log.debug('cancel notify failed:', e.message))
    return true
  }

  close() { this.#teardown(); this.closed = true }

  #assertConnected() {
    if (!this.connected) throw new AcpError(ERROR_KIND.DISCONNECTED, 'Runtime is not connected.')
  }

  async #request(method, params, timeoutMs) {
    this.log.trace('→', method, params?.sessionId ?? params?.cwd ?? '')
    try {
      // stopWaitingOnCancel: an unresponsive runtime must actually reject at the timeout instead of
      // leaving the promise pending forever (cancellation is cooperative by default).
      const result = await this.connection.agent.request(method, params, { cancellationSignal: AbortSignal.timeout(timeoutMs), stopWaitingOnCancel: true })
      this.log.trace('←', method, 'ok')
      return result
    } catch (error) {
      const classified = classifyError(error)
      this.log.debug('←', method, classified.kind, classified.message)
      throw classified
    }
  }
}
