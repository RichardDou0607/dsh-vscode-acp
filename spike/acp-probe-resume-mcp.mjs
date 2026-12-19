#!/usr/bin/env node
/**
 * Probe (resume-mcp) — do session-mounted MCP tools survive `session/resume` in a NEW runtime
 * process? Found by the Phase 2 smoke: after kill+reconnect the resumed session answered
 * `unknown tool "mcp__vscode__openDiff"`.
 *
 *   process #1: mount a loopback MCP server on session/new → prompt calls its `ping` tool ✓
 *   stdin EOF → process #2: session/resume (WITH the same mcpServers, as the extension does) →
 *     prompt A (immediately): call `ping`           → must succeed, server must see a reconnect
 *     prompt B (after a pause): call `ping` again   → must succeed
 *
 * Finding (2026-12-19, dsh 0.3.0-rc.4): `session/resume` accepts `mcpServers` and re-mounts them,
 * which the ACP README does not mention. WITHOUT it a resumed session has lost every MCP tool
 * (`unknown tool "mcp__server__tool"`, no HTTP hit on resume) — reproduce with PROBE_RESUME_WITHOUT_MCP=1.
 *
 * Env: DSH_BIN, PROBE_PROMPT_TIMEOUT_MS.
 */
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { z } from 'zod'
import {
  methods, PROTOCOL_VERSION, workspace,
  sanitize, now, fmt, preview, log, ensureWorkspace, dshVersion,
  makeStepper, request, annotate, AgentProcess, writeReport,
} from './lib/probe-kit.mjs'

const PROMPT_TIMEOUT_MS = Number(process.env.PROBE_PROMPT_TIMEOUT_MS ?? 120_000)
const PAUSE_MS = Number(process.env.PROBE_RESUME_PAUSE_MS ?? 1_500)

async function startMcp() {
  const token = randomUUID()
  const mcp = new McpServer({ name: 'probe-ide', version: '0.0.1' })
  mcp.registerTool('ping', { description: 'Echo the text back.', inputSchema: z.object({ text: z.string() }) },
    async ({ text }) => ({ content: [{ type: 'text', text: `pong: ${text}` }] }))
  const nodeHandler = toNodeHandler(createMcpHandler(() => mcp))
  const hits = []
  const http = createServer((req, res) => {
    hits.push(`${req.method} ${req.url ?? '/'}`)
    if (req.headers.authorization !== `Bearer ${token}`) { hits.push('→ 401'); res.writeHead(401); res.end(); return }
    res.on('finish', () => hits.push(`→ ${res.statusCode}`))
    Promise.resolve(nodeHandler(req, res)).catch((error) => { hits.push(`→ error ${error.message}`); res.writeHead(500); res.end() })
  })
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve))
  const { port } = http.address()
  return { url: `http://127.0.0.1:${port}/mcp`, token, hits, close: () => new Promise((resolve) => http.close(resolve)) }
}

const mcpServer = { type: 'http', name: 'probe-ide', url: '', headers: [] }

async function run() {
  ensureWorkspace()
  const version = dshVersion()
  const runLog = []
  const report = { suite: 'resume-mcp', dshVersion: version, protocolVersion: PROTOCOL_VERSION, startedAt: new Date().toISOString(), steps: [], updates: {}, mcp: null }
  const step = makeStepper(report)
  const ide = await startMcp()
  mcpServer.url = ide.url
  mcpServer.headers = [{ name: 'Authorization', value: `Bearer ${ide.token}` }]
  log(`\n[probe:resume-mcp] dsh ${version} · MCP at ${ide.url}`)

  const record = (sessionId, params) => {
    const u = params.update ?? {}
    const entry = { at: fmt(now()), kind: u.sessionUpdate }
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') Object.assign(entry, { messageId: u.messageId, preview: sanitize(preview(u.content?.text ?? '', 160)) })
    else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') Object.assign(entry, { toolCallId: u.toolCallId, title: u.title, status: u.status, contentPreview: sanitize(preview(JSON.stringify(u.content ?? null), 200)) })
    ;(report.updates[sessionId] ??= []).push(entry)
  }
  const askPing = async (agent, label, sessionId) => {
    const r = await step(label, async () => {
      const before = (report.updates[sessionId] ?? []).length
      const result = await request(agent, methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: '调用 probe-ide 这个 MCP server 的 ping 工具，参数 text 为 hello，把工具返回的文本原样告诉我。' }] }, PROMPT_TIMEOUT_MS)
      const updates = (report.updates[sessionId] ?? []).slice(before)
      const calls = updates.filter((u) => u.kind === 'tool_call').map((u) => u.title)
      const results = updates.filter((u) => u.kind === 'tool_call_update').map((u) => u.contentPreview ?? '')
      const unknown = results.filter((t) => /unknown tool|ToolNotFound/i.test(t))
      return { ...result, toolCalls: calls, sawPong: results.some((t) => /pong: hello/.test(t)), unknownTool: unknown.length, mcpHitsSince: ide.hits.length }
    })
    if (r.ok) annotate(report, r.value)
    return r.ok ? r.value : null
  }

  // ── process #1 ──────────────────────────────────────────────────────────
  const p1 = new AgentProcess('#1', runLog)
  const a1 = p1.connect({ onUpdate: (p) => record(p.sessionId, p), onPermission: () => ({ outcome: 'cancelled' }) })
  await step('initialize', () => request(a1, methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }))
  const created = await step('session/new with MCP server', () => request(a1, methods.agent.session.new, { cwd: workspace, mcpServers: [mcpServer] }), 30_000)
  if (!created.ok) { await ide.close(); report.eof = await p1.eof(); return { report, runLog } }
  const sessionId = created.value.sessionId
  await askPing(a1, '#1 prompt: call ping in the ORIGINAL process', sessionId)
  report.eof = await p1.eof()

  // ── process #2 ──────────────────────────────────────────────────────────
  const p2 = new AgentProcess('#2', runLog)
  const a2 = p2.connect({ onUpdate: (p) => record(p.sessionId, p), onPermission: () => ({ outcome: 'cancelled' }) })
  await step('#2 initialize', () => request(a2, methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }))
  // Default = what the extension does (re-mount on resume). PROBE_RESUME_WITHOUT_MCP=1 reproduces the trap.
  const withMcp = process.env.PROBE_RESUME_WITHOUT_MCP ? {} : { mcpServers: [mcpServer] }
  const resumed = await step(`#2 session/resume${withMcp.mcpServers ? ' with mcpServers' : ' WITHOUT mcpServers'}`, () => request(a2, methods.agent.session.resume, { sessionId, cwd: workspace, ...withMcp }))
  if (resumed.ok) {
    const hitsBefore = ide.hits.length
    await askPing(a2, '#2 prompt A (immediately after resume): call ping', sessionId)
    report.mcp = { hitsDuringResume: ide.hits.slice(hitsBefore) }
    await step(`#2 wait ${PAUSE_MS}ms (give any lazy MCP reconnect time)`, () => new Promise((r) => setTimeout(r, PAUSE_MS)))
    await askPing(a2, '#2 prompt B (after pause): call ping', sessionId)
    report.mcp = { ...report.mcp, hitsTotal: [...ide.hits] }
    await step('#2 session/close', () => request(a2, methods.agent.session.close, { sessionId }))
  }
  report.eof2 = await p2.eof()
  await ide.close()
  return { report, runLog }
}

run().then(({ report, runLog }) => writeReport(report, runLog, 'resume-mcp')).catch((error) => {
  process.stderr.write(`[probe:resume-mcp] fatal: ${error.stack ?? error}\n`)
  process.exitCode = 2
})
