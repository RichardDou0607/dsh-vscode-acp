/**
 * Shared helpers for the Phase 0 probes: spawn `dsh --profile acp`, tee the raw wire into a
 * log, connect an ACP client, and tear the process down through stdin EOF.
 */
import { spawn, execFileSync } from 'node:child_process'
import { Readable, Writable, Transform } from 'node:stream'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

export { methods, PROTOCOL_VERSION }

export const here = dirname(fileURLToPath(import.meta.url))
export const spikeDir = join(here, '..')
export const workspace = join(spikeDir, 'workspace')
export const fixturesDir = join(spikeDir, 'fixtures')
export const rawDir = join(fixturesDir, 'raw')
export const DSH = process.env.DSH_BIN ?? 'dsh'
export const REQUEST_TIMEOUT_MS = 30_000
export const EOF_GRACE_MS = 20_000

export const sanitize = (value) => JSON.parse(JSON.stringify(value).split(homedir()).join('~'))
export const now = () => performance.now()
export const fmt = (ms) => `${ms.toFixed(0)}ms`
export const preview = (text, n = 80) => (text ?? '').replace(/\s+/g, ' ').slice(0, n)
export const describeError = (error) => {
  const code = error?.code ?? error?.data?.code ?? error?.cause?.code
  const message = error?.message ?? String(error)
  return sanitize({ code: code ?? null, message, data: error?.data ?? null })
}
export const log = (line) => process.stderr.write(`${line}\n`)

export function ensureWorkspace() {
  mkdirSync(workspace, { recursive: true })
  const pkg = join(workspace, 'package.json')
  if (!existsSync(pkg)) {
    writeFileSync(pkg, JSON.stringify({
      name: 'dsh-vscode-acp-probe',
      version: '0.0.0',
      private: true,
      description: 'Disposable workspace for the ACP probe. Safe to delete.',
    }, null, 2) + '\n')
    writeFileSync(join(workspace, 'README.md'), '# acp-probe workspace\n\nDisposable folder the Phase 0 probe uses as the agent cwd.\n')
  }
}

export function dshVersion() {
  try {
    return execFileSync(DSH, ['--version'], { encoding: 'utf8' }).trim()
  } catch (error) {
    return `unknown (${error.message})`
  }
}

/** Scrub Electron/VS Code variables before spawning the runtime (plan decision D-13). */
export function childEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(env)) if (key.startsWith('VSCODE_')) delete env[key]
  return env
}

/** A `step` runner that records ok/ms/error into `report.steps` and prints one line. */
export function makeStepper(report) {
  return async function step(name, fn) {
    const t = now()
    try {
      const value = await fn()
      const ms = Math.round(now() - t)
      report.steps.push({ name, ok: true, ms })
      log(`  ✅ ${name} ${fmt(ms)}`)
      return { ok: true, value }
    } catch (error) {
      const ms = Math.round(now() - t)
      const described = describeError(error)
      report.steps.push({ name, ok: false, ms, error: described })
      log(`  ❌ ${name} ${fmt(ms)} → ${JSON.stringify(described)}`)
      return { ok: false, error }
    }
  }
}

export const request = (agent, method, params, timeoutMs = REQUEST_TIMEOUT_MS) =>
  agent.request(method, params, { cancellationSignal: AbortSignal.timeout(timeoutMs) })

export const annotate = (report, detail) => { Object.assign(report.steps.at(-1), { detail: sanitize(detail) }) }

/** One `dsh --profile acp` child with a teed wire log and a connected ACP client. */
export class AgentProcess {
  constructor(label, runLog, { args = [], env = {}, profile = 'acp' } = {}) {
    this.label = label
    this.runLog = runLog
    this.t0 = now()
    this.exit = null
    this.stderr = ''
    this.nonJsonLines = 0
    this.child = spawn(DSH, ['--profile', profile, ...args], { cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv(env) })
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk })
    this.child.on('exit', (code, signal) => {
      this.exit = { code, signal, at: fmt(now() - this.t0) }
      runLog.push({ t: this.exit.at, event: 'exit', process: label, code, signal })
    })
    const tee = (direction) => new Transform({
      transform: (chunk, _enc, callback) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line.trim()) continue
          let parsed = null
          try { parsed = JSON.parse(line) } catch { this.nonJsonLines += 1 }
          runLog.push({ t: fmt(now() - this.t0), dir: direction, process: label, msg: parsed ?? { raw: sanitize(line) } })
        }
        callback(null, chunk)
      },
    })
    this.stdoutTee = tee('agent→client')
    this.child.stdout.pipe(this.stdoutTee)
    this.stdinTee = tee('client→agent')
    this.stdinTee.pipe(this.child.stdin)
  }

  /** handlers: { onUpdate(params), onPermission(params) → Promise<outcome> } */
  connect(handlers) {
    const app = client({ name: 'dsh-vscode-acp-probe' })
      .onNotification(methods.client.session.update, (ctx) => handlers.onUpdate(ctx.params))
      .onRequest(methods.client.session.requestPermission, (ctx) => Promise.resolve(handlers.onPermission(ctx.params)).then((outcome) => ({ outcome })))
      .onNotification('*', (ctx) => this.runLog.push({ t: fmt(now() - this.t0), event: 'unknown-notification', method: ctx.method, params: sanitize(ctx.params ?? null) }))
      .onRequest('*', (ctx) => {
        this.runLog.push({ t: fmt(now() - this.t0), event: 'unknown-request', method: ctx.method, params: sanitize(ctx.params ?? null) })
        return null
      })
    this.connection = app.connect(ndJsonStream(Writable.toWeb(this.stdinTee), Readable.toWeb(this.stdoutTee)))
    this.agent = this.connection.agent
    return this.agent
  }

  async eof() {
    const t = now()
    this.stdinTee.end()
    const exited = await Promise.race([
      new Promise((resolve) => this.child.once('exit', () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), EOF_GRACE_MS)),
    ])
    const result = { exited, after: fmt(now() - t), exit: this.exit, nonJsonLines: this.nonJsonLines, stderrTail: sanitize(this.stderr.trim().split('\n').slice(-6)) }
    if (!exited) this.child.kill('SIGTERM')
    return result
  }
}

export function writeReport(report, runLog, suite) {
  report.finishedAt = new Date().toISOString()
  report.updates = sanitize(report.updates ?? {})
  mkdirSync(rawDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const rawPath = join(rawDir, `${suite}-${stamp}.ndjson`)
  writeFileSync(rawPath, runLog.map((e) => JSON.stringify(sanitize(e))).join('\n') + '\n')
  const out = join(fixturesDir, `acp-probe-${suite}-${report.dshVersion.replace(/[^\w.-]/g, '_')}.json`)
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n')
  const failed = report.steps.filter((s) => !s.ok)
  log(`\n[probe:${suite}] report → ${out}`)
  log(`[probe:${suite}] raw wire → ${rawPath}`)
  log(`[probe:${suite}] steps: ${report.steps.length - failed.length}/${report.steps.length} ok${failed.length ? `, failed: ${failed.map((s) => s.name).join('; ')}` : ''}`)
  process.exitCode = failed.length ? 1 : 0
}

/** Wait until `predicate` is true or `timeoutMs` passes (polls every 25ms; no fixed sleeps). */
export async function until(predicate, timeoutMs) {
  const t = now()
  while (!predicate() && now() - t < timeoutMs) await new Promise((resolve) => setTimeout(resolve, 25))
  return predicate()
}
