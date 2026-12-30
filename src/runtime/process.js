/**
 * ProcessManager — owns the single `dsh --profile acp` child (PLAN D-1).
 *
 *   start()      spawn; emits `spawn` then `stream` { input, output, attempt }
 *   stop()       stdin EOF → grace → SIGTERM → SIGKILL; emits `stopped` { reason: 'user' }
 *   reconnect()  manual restart; resets the backoff counter
 *
 * Unexpected exits are retried with exponential backoff and surfaced as `exit` +
 * `stream` again so AcpClient can re-initialize and the controller can `session/resume`.
 *
 * D-9: stdout is split into lines; non-JSON lines are dropped before the SDK sees them,
 * counted, and reported through `pollution` / `pollution-warning` so a banner can say
 * "runtime output is polluted" instead of the transport silently dying.
 */
import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Transform, Writable } from 'node:stream'
import { childEnv } from './env.js'
import { redact } from '../log.js'

export const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000]
export const POLLUTION_WARN_THRESHOLD = 5
export const EOF_GRACE_MS = 15_000

/**
 * Spawn options for the runtime command. On Windows a `.cmd`/`.bat` (the `npx.cmd` fallback and the
 * desktop app's `dsh.cmd` shim) cannot be started directly — Node refuses with EINVAL since the
 * CVE-2024-27980 fix — so those go through the shell. The command line holds only flags and package
 * specifiers (never values with spaces), which is what `shell: true` joins verbatim.
 * @param {string} path
 * @param {{ cwd: string, env: NodeJS.ProcessEnv }} base
 * @param {NodeJS.Platform} [platform]
 */
export function spawnOptions(path, base, platform = process.platform) {
  const viaShell = platform === 'win32' && /\.(cmd|bat)$/i.test(String(path ?? ''))
  return { cwd: base.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: base.env, windowsHide: true, ...(viaShell ? { shell: true } : {}) }
}

/**
 * The `file` / `args` to pass to spawn for a runtime command. With `shell: true` Node joins them into one
 * command line verbatim, so a launcher path with spaces (`D:\DeepSeek Harness\…\dsh.cmd`) must be quoted or
 * cmd.exe cuts it at the first space; arguments are quoted the same way when they contain whitespace.
 * @param {string} path
 * @param {string[]} args
 * @param {NodeJS.Platform} [platform]
 * @returns {{ file: string, args: string[] }}
 */
export function shellCommand(path, args = [], platform = process.platform) {
  const viaShell = platform === 'win32' && /\.(cmd|bat)$/i.test(String(path ?? ''))
  if (!viaShell) return { file: path, args }
  // With `shell: true` Node joins file + args into one command line without escaping (DEP0190 warns about
  // passing args that way), so the whole line is built here, token by token quoted, and handed over as a
  // single `file` with no `args`; cmd.exe /s then strips the outer quotes Node adds around it.
  const q = (token) => { const s = String(token); return /^\s*".*"\s*$/.test(s) || !/\s/.test(s) ? s : `"${s}"` }
  return { file: [q(path), ...args.map(q)].join(' '), args: [] }
}

/**
 * Kill a runtime child. On Windows `child.kill()` only reaches the direct child — for a `.cmd` launcher
 * that is cmd.exe, and the Electron runtime underneath would be orphaned — so `taskkill /T /F` takes the
 * whole tree. Elsewhere the signal is sent as given.
 * @param {import('node:child_process').ChildProcess} child
 * @param {NodeJS.Signals} signal
 * @param {NodeJS.Platform} [platform]
 * @returns {void}
 */
export function killRuntime(child, signal = 'SIGTERM', platform = process.platform) {
  if (platform === 'win32') {
    if (child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, () => {})
    try { child.kill(signal) } catch { /* already gone */ }
    return
  }
  try { child.kill(signal) } catch { /* already gone */ }
}

/** Line splitter that drops non-JSON lines and counts them (D-9). */
export class JsonLineFilter extends Transform {
  constructor({ onNonJson, onJsonLine } = {}) {
    super()
    this.buffer = ''
    this.nonJsonLines = 0
    this.onNonJson = onNonJson
    this.onJsonLine = onJsonLine
  }

  _transform(chunk, _enc, callback) {
    this.buffer += chunk.toString('utf8')
    let nl = this.buffer.indexOf('\n')
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      this.#emitLine(line)
      nl = this.buffer.indexOf('\n')
    }
    callback()
  }

  _flush(callback) {
    if (this.buffer.trim()) this.#emitLine(this.buffer)
    this.buffer = ''
    callback()
  }

  #emitLine(line) {
    if (!line.trim()) return
    try {
      JSON.parse(line)
      this.onJsonLine?.(line)
      this.push(line + '\n')
    } catch {
      this.nonJsonLines += 1
      this.onNonJson?.(line, this.nonJsonLines)
    }
  }
}

export class ProcessManager extends EventEmitter {
  /**
   * @param {{ command: { path: string, args?: string[] }, cwd: string, log: object,
   *            env?: NodeJS.ProcessEnv, backoffMs?: number[], eofGraceMs?: number,
   *            pollutionThreshold?: number, spawnImpl?: typeof spawn, platform?: NodeJS.Platform }} options
   */
  constructor({ command, cwd, log, env = childEnv(), backoffMs = BACKOFF_MS, eofGraceMs = EOF_GRACE_MS, pollutionThreshold = POLLUTION_WARN_THRESHOLD, spawnImpl = spawn, platform = process.platform }) {
    super()
    this.command = command
    this.cwd = cwd
    this.log = log
    this.env = env
    this.backoffMs = backoffMs
    this.eofGraceMs = eofGraceMs
    this.pollutionThreshold = pollutionThreshold
    this.spawnImpl = spawnImpl
    this.platform = platform
    this.child = null
    this.filter = null
    this.state = 'stopped'
    this.attempt = 0
    this.intentionalStop = false
    this.reconnectTimer = null
    this.exitInfo = null
    this.stderrTail = ''
  }

  get pid() { return this.child?.pid ?? null }

  start() {
    if (this.child || this.reconnectTimer) return
    this.intentionalStop = false
    this.state = this.attempt === 0 ? 'starting' : 'reconnecting'
    const { path, args = [] } = this.command
    this.log.info(`spawn #${this.attempt}: ${path} ${args.join(' ')}`)
    const { file, args: argv } = shellCommand(path, args, this.platform)
    const child = this.spawnImpl(file, argv, spawnOptions(path, { cwd: this.cwd, env: this.env }, this.platform))
    this.child = child
    child.stderr?.on('data', (chunk) => { this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4_000) })

    const filter = new JsonLineFilter({
      onNonJson: (line, count) => {
        const safe = redact(line).slice(0, 200)
        this.log.warn(`non-JSON stdout line #${count}: ${safe}`)
        this.emit('pollution', { line: safe, count })
        if (count === this.pollutionThreshold) this.emit('pollution-warning', { count, threshold: this.pollutionThreshold })
      },
    })
    this.filter = filter
    child.stdout.pipe(filter)
    child.stdout.on('error', (e) => this.log.debug('stdout error', e.message))
    child.stdin.on('error', (e) => this.log.debug('stdin error', e.message))

    child.on('error', (error) => {
      // 'exit' does not fire for spawn failures (ENOENT); route both through the same path.
      this.log.error(`spawn error: ${error.message}`)
      if (this.child === child) { this.exitInfo = { code: null, signal: null, error: error.message }; this.#handleExit(null, null, error) }
    })
    child.on('exit', (code, signal) => {
      if (this.child !== child) return // stale process from a previous generation
      this.exitInfo = { code, signal, error: null }
      this.#handleExit(code, signal, null)
    })

    this.state = 'running'
    const attempt = this.attempt
    const pid = child.pid
    // A Writable wrapper so consumers never touch child.stdin after it is destroyed.
    const input = new Writable({
      write: (chunk, _enc, cb) => {
        if (child.stdin.destroyed || child.stdin.writableEnded) { cb(new Error('runtime stdin closed')); return }
        child.stdin.write(chunk, cb)
      },
    })
    input.on('error', (e) => this.log.debug('input error', e.message))
    // Deferred like stream 'data' events so `pm.start(); pm.on('stream', …)` never misses it.
    setImmediate(() => {
      if (this.child !== child) return // already gone (crashed before the loop turned)
      this.emit('spawn', { attempt, pid })
      this.emit('stream', { input, output: filter, attempt, pid })
    })
  }

  async #handleExit(code, signal, error) {
    try { this.child?.stdout?.destroy() } catch (e) { this.log.debug('stdout destroy:', e.message) }
    try { this.child?.stdin?.destroy() } catch (e) { this.log.debug('stdin destroy:', e.message) }
    this.child = null
    const reason = this.intentionalStop ? 'user' : 'crash'
    this.log.info(`runtime exited code=${code} signal=${signal ?? '-'}${error ? ` error=${error.message}` : ''} (${reason})`)
    this.emit('exit', { code, signal, error: error?.message ?? null, reason, attempt: this.attempt, stderrTail: redact(this.stderrTail.split('\n').slice(-6).join('\n')) })
    if (this.intentionalStop) {
      this.state = 'stopped'
      this.emit('stopped', { reason: 'user', code, signal })
      return
    }
    this.#scheduleReconnect()
  }

  #scheduleReconnect() {
    const delay = this.backoffMs[Math.min(this.attempt, this.backoffMs.length - 1)]
    this.attempt += 1
    this.state = 'reconnecting'
    this.log.info(`reconnect #${this.attempt} in ${delay}ms`)
    this.emit('reconnect-scheduled', { attempt: this.attempt, delayMs: delay })
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.start() }, delay)
    this.reconnectTimer.unref?.()
  }

  /** Manual reconnect (command palette): forget the backoff and restart immediately. */
  reconnect() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (this.child) {
      // Replace the live process: mark intentional so the exit does not trigger backoff, then respawn.
      this.intentionalStop = true
      this.child.once('exit', () => { this.intentionalStop = false; this.attempt = 0; this.start() })
      this.#terminate()
      return
    }
    this.attempt = 0
    this.start()
  }

  /** Graceful shutdown: stdin EOF lets the runtime persist sessions and exit on its own. */
  async stop() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (!this.child) { this.state = 'stopped'; return { code: this.exitInfo?.code ?? null, signal: this.exitInfo?.signal ?? null } }
    this.intentionalStop = true
    return this.#terminate()
  }

  #terminate() {
    const child = this.child
    return new Promise((resolve) => {
      const settled = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })))
      try { child.stdin.end() } catch (e) { this.log.debug('stdin end:', e.message) }
      const timer = setTimeout(() => {
        this.log.warn(`runtime did not exit within ${this.eofGraceMs}ms → SIGTERM`)
        killRuntime(child, 'SIGTERM', this.platform)
        setTimeout(() => killRuntime(child, 'SIGKILL', this.platform), 2_000).unref?.()
      }, this.eofGraceMs)
      timer.unref?.()
      settled.then((info) => { clearTimeout(timer); resolve(info) })
    })
  }
}
