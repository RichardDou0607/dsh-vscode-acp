#!/usr/bin/env node
/**
 * Probe (companion) — end-to-end check of the Phase 4 sidecar without VS Code:
 *
 *   1. isolated DSH_HOME (credentials symlinked) → derive profile `vscode` from `acp` → link the bundle
 *   2. loopback HTTP server + attachBridgeServer (auto-answers "Green")
 *   3. spawn `dsh --profile vscode` with DSH_VSCODE_BRIDGE_URL/TOKEN → initialize → session/new
 *   4. prompt: ask me a question → the question must arrive on the bridge → answer → reply mentions Green
 *   5. prompt: create a file → a `changes` message must arrive
 *
 * Env: DSH_BIN, PROBE_PROMPT_TIMEOUT_MS. Exit 0 when every step holds.
 */
import { createServer } from 'node:http'
import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import {
  methods, PROTOCOL_VERSION, workspace, spikeDir,
  sanitize, now, fmt, preview, log, ensureWorkspace, dshVersion,
  makeStepper, request, annotate, AgentProcess, writeReport, until,
  dshExecFileSync, linkCredential,
} from './lib/probe-kit.mjs'
import { attachBridgeServer } from '../src/bridge/server.js'
import { BRIDGE } from '../src/shared/protocol.js'

const PROMPT_TIMEOUT_MS = Number(process.env.PROBE_PROMPT_TIMEOUT_MS ?? 180_000)
const bundleDir = join(spikeDir, '..', 'companion', 'dsh-vscode-bridge')

async function run() {
  ensureWorkspace()
  const version = dshVersion()
  const runLog = []
  const report = { suite: 'companion', dshVersion: version, protocolVersion: PROTOCOL_VERSION, startedAt: new Date().toISOString(), steps: [], bridge: {}, updates: {} }
  const step = makeStepper(report)
  const home = mkdtempSync(join(tmpdir(), 'dsh-home-companion-'))
  const token = randomUUID()
  let bridge = null
  let http = null
  let proc = null

  const received = { questions: [], changes: [], connections: 0 }
  try {
    log(`\n[probe:companion] dsh ${version} · isolated DSH_HOME ${home}`)
    await step('derive profile vscode from acp + link companion bundle (isolated DSH_HOME)', async () => {
      // Credentials live in $DSH_HOME/.credentials.yaml (mode 600) — link, never copy (Windows without
      // symlink privilege falls back to a hard link; the isolated home is removed in `finally`).
      for (const name of ['.credentials.yaml', '.env', 'llm-deepseek']) {
        const src = join(homedir(), '.dsh', name)
        if (existsSync(src)) log(`  · ${name}: ${linkCredential(src, join(home, name))}`)
      }
      const env = { ...process.env, DSH_HOME: home }
      dshExecFileSync(['--profile', 'vscode', '--from-default-profile', 'acp'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      dshExecFileSync(['plugin', '--profile', 'vscode', 'add', bundleDir], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      const dump = dshExecFileSync(['--profile', 'vscode', '--dump-config'], { env, encoding: 'utf8' })
      const rows = ['- id: tool-ask-user', '- id: dsh-vscode-bridge'].filter((r) => !dump.includes(r))
      if (rows.length) throw new Error(`rows missing from derived profile: ${rows.join(', ')}`)
      return { home, rows: ['tool-ask-user', 'dsh-vscode-bridge'] }
    })

    await step('bridge server on loopback + companion connects (hello → welcome)', async () => {
      http = createServer((req, res) => { res.writeHead(404); res.end() })
      await new Promise((r) => http.listen(0, '127.0.0.1', r))
      bridge = attachBridgeServer(http, {
        token, log: { info: (l) => log(`  [bridge] ${l}`), warn: (l) => log(`  [bridge] warn ${l}`), error: (l) => log(`  [bridge] error ${l}`), debug: () => {} },
        onQuestion: (m) => received.questions.push(m),
        onChanges: (m) => received.changes.push(m),
        onConnection: () => { received.connections += 1 },
      })
      report.bridge.url = bridge.url
      proc = new AgentProcess('#1', runLog, { profile: 'vscode', env: { DSH_HOME: home, [BRIDGE.ENV_URL]: bridge.url, [BRIDGE.ENV_TOKEN]: token } })
      // AgentProcess spawns immediately; the bridge must see the companion's hello.
      const connected = await until(() => bridge.connected, 60_000)
      if (!connected) throw new Error(`companion never connected to ${bridge.url} (profile=vscode, DSH_HOME=${home})`)
      return { connections: received.connections, url: bridge.url }
    })

    const agent = proc.agent
    const record = (sessionId, params) => {
      const u = params.update ?? {}
      const entry = { at: fmt(now()), kind: u.sessionUpdate }
      if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') Object.assign(entry, { messageId: u.messageId, preview: sanitize(preview(u.content?.text ?? '', 160)) })
      else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') Object.assign(entry, { toolCallId: u.toolCallId, title: u.title, status: u.status, contentPreview: sanitize(preview(JSON.stringify(u.content ?? null), 160)) })
      ;(report.updates[sessionId] ??= []).push(entry)
    }
    // Re-connect the ACP client on the already-running process: AgentProcess#connect wires handlers.
    const a = proc.connect({ onUpdate: (p) => record(p.sessionId, p), onPermission: () => ({ outcome: 'cancelled' }) })
    await step('initialize', () => request(a, methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }))
    const created = await step('session/new', () => request(a, methods.agent.session.new, { cwd: workspace, mcpServers: [] }))
    if (!created.ok) throw new Error('session/new failed')
    const sessionId = created.value.sessionId

    await step('ask_user_question → forwarded to the bridge → answered → agent continues with the answer', async () => {
      const pending = request(a, methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: '请使用 ask_user_question 工具问我一个问题：question 为 "Which color do you prefer?"，options 为 Red、Green、Blue（单选，不要 timeout 参数）。拿到我的回答后，用一句话复述我选的颜色。' }] }, PROMPT_TIMEOUT_MS)
      await until(() => received.questions.length > 0, PROMPT_TIMEOUT_MS)
      const q = received.questions[0]
      const item = q.questions[0]
      const green = (item.options ?? []).find((o) => /green/i.test(o.label)) ?? item.options[0]
      const answers = [{ id: item.id, selected: [green.label] }]
      bridge.answer(q.requestId, answers)
      const result = await pending
      const updates = report.updates[sessionId] ?? []
      const ask = updates.filter((u) => u.kind === 'tool_call' && /ask_user_question/i.test(u.title))
      const done = updates.filter((u) => u.kind === 'tool_call_update').some((u) => u.status === 'completed')
      const reply = updates.filter((u) => u.kind === 'agent_message_chunk').map((u) => u.preview).join(' ')
      // The model may answer in the user's language ("绿色" for Green): accept either form.
      const ZH = { Red: '红', Green: '绿', Blue: '蓝' }
      const mentions = new RegExp(`${[green.label, ZH[green.label] ?? ''].filter(Boolean).join('|')}`, 'i').test(reply)
      return { requestId: q.requestId, question: item.question, options: (item.options ?? []).map((o) => o.label), selected: green.label, askToolCalls: ask.length, toolUpdatesCompleted: done, replyMentionsAnswer: mentions, stopReason: result.stopReason, reply: sanitize(reply.slice(0, 120)) }
    }).then((r) => { if (r.ok) annotate(report, r.value) })

    await step('files written during a turn (bash AND file tool) → changes forwarded at turn/end', async () => {
      const r = await request(a, methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: '先用 bash 在当前工作区创建 bash-made.txt（内容 hello），再用你的文件写入工具创建 tool-made.txt（内容 world），最后只回复 done。' }] }, PROMPT_TIMEOUT_MS)
      await until(() => received.changes.length > 0, 15_000)
      const last = received.changes.at(-1)
      const names = last.files.map((f) => `${f.kind}:${f.display ?? f.path}`)
      if (!last.files.some((f) => /bash-made\.txt/.test(f.path))) throw new Error(`bash-made.txt not in changes: ${names.join(', ')}`)
      if (!last.files.some((f) => /tool-made\.txt/.test(f.path))) throw new Error(`tool-made.txt not in changes: ${names.join(', ')}`)
      return { stopReason: r.stopReason, changesMessages: received.changes.length, files: names }
    }).then((r) => { if (r.ok) annotate(report, r.value) })

    await step('session/close', () => request(a, methods.agent.session.close, { sessionId }))
  } finally {
    report.bridge = { ...report.bridge, received: { questions: received.questions.length, changes: received.changes.length, connections: received.connections }, lastChanges: received.changes.at(-1) ?? null }
    report.eof = await proc?.eof().catch((error) => ({ error: error.message }))
    if (process.env.DSH_VSCODE_BRIDGE_DEBUG) report.stderrDebug = sanitize((proc?.stderr ?? '').split('\n').filter((l) => /vscode-bridge|session\/event|workspace|importFailure|error/i.test(l)).slice(-60).join('\n'))
    await bridge?.close().catch(() => {})
    await new Promise((r) => http ? http.close(r) : r())
    if (process.env.DSH_VSCODE_BRIDGE_DEBUG) {
      report.homeKept = home
      try {
        const { readdirSync, readFileSync } = await import('node:fs')
        const logsDir = join(home, 'logs')
        const lines = []
        for (const f of readdirSync(logsDir)) { const text = readFileSync(join(logsDir, f), 'utf8'); for (const l of text.split('\n')) if (/vscode-bridge/.test(l)) lines.push(l.slice(0, 220)) }
        report.homeLogLines = sanitize(lines.slice(-40))
      } catch (error) { report.homeLogLines = [`(no logs: ${error.message})`] }
    } else {
      rmSync(home, { recursive: true, force: true })
      report.isolatedHomeRemoved = !existsSync(home)
    }
  }
  return { report, runLog }
}

run().then(({ report, runLog }) => writeReport(report, runLog, 'companion')).catch((error) => {
  process.stderr.write(`[probe:companion] fatal: ${error.stack ?? error}\n`)
  process.exitCode = 2
})
