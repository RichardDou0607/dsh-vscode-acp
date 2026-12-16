#!/usr/bin/env node
/**
 * Phase 0 probe (edge cases) — the three things the full loop could not answer:
 *   1. what a `session/request_permission` really looks like (trigger: write outside the workspace; network),
 *      once answered `allow_*`, once `cancelled`;
 *   2. whether `session/cancel` lands mid-turn on a multi-step tool loop and what arrives after it;
 *   3. how the sandbox reacts to a refused escalation.
 *
 * Env: DSH_BIN, PROBE_PROMPT_TIMEOUT_MS.
 */
import {
  methods, PROTOCOL_VERSION, workspace,
  sanitize, now, fmt, preview, log, ensureWorkspace, dshVersion,
  makeStepper, request, annotate, AgentProcess, writeReport, until,
} from './lib/probe-kit.mjs'

const PROMPT_TIMEOUT_MS = Number(process.env.PROBE_PROMPT_TIMEOUT_MS ?? 240_000)

async function run() {
  ensureWorkspace()
  const version = dshVersion()
  const runLog = []
  const report = { suite: 'edge', dshVersion: version, protocolVersion: PROTOCOL_VERSION, startedAt: new Date().toISOString(), steps: [], updates: {}, permissions: [] }
  const step = makeStepper(report)
  let policy = 'allow'

  const recordUpdate = (sessionId, params) => {
    const u = params.update ?? {}
    const entry = { at: fmt(now()), kind: u.sessionUpdate, keys: Object.keys(u).sort() }
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
      const text = u.content?.text ?? ''
      Object.assign(entry, { messageId: u.messageId, textLength: text.length, preview: sanitize(preview(text, 160)) })
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      Object.assign(entry, { toolCallId: u.toolCallId, title: u.title, toolKind: u.kind, status: u.status, rawInput: sanitize(u.rawInput ?? null), contentPreview: sanitize(preview(JSON.stringify(u.content ?? null), 200)) })
    } else {
      entry.preview = sanitize(preview(JSON.stringify(u), 160))
    }
    ;(report.updates[sessionId] ??= []).push(entry)
  }
  const kindsOf = (updates) => updates.reduce((acc, u) => ((acc[u.kind] = (acc[u.kind] ?? 0) + 1), acc), {})

  log(`\n[probe:edge] dsh ${version} · ACP protocol ${PROTOCOL_VERSION}`)
  const p1 = new AgentProcess('#1', runLog)
  const agent = p1.connect({
    onUpdate: (params) => recordUpdate(params.sessionId, params),
    onPermission: (params) => {
      const options = params.options ?? []
      const allow = options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
      const outcome = policy === 'allow' && allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
      report.permissions.push({ policy, toolCallId: params.toolCall?.toolCallId, title: params.toolCall?.title, kind: params.toolCall?.kind, status: params.toolCall?.status, rawInput: sanitize(params.toolCall?.rawInput ?? null), content: sanitize(params.toolCall?.content ?? null), optionNames: options.map((o) => `${o.kind}:${o.name}`), response: outcome })
      log(`  🔔 permission (${policy}): ${params.toolCall?.title} ${JSON.stringify(params.toolCall?.rawInput ?? null).slice(0, 100)} → ${outcome.outcome}`)
      return outcome
    },
  })

  await step('initialize', () => request(agent, methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }))
  const created = await step('session/new', () => request(agent, methods.agent.session.new, { cwd: workspace, mcpServers: [] }))
  if (!created.ok) { report.eof = await p1.eof(); return { report, runLog } }
  const sessionId = created.value.sessionId

  const prompt = async (name, text, afterCancel) => {
    const r = await step(name, async () => {
      const t = now()
      const before = (report.updates[sessionId] ?? []).length
      const pending = request(agent, methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] }, PROMPT_TIMEOUT_MS)
      const extra = afterCancel ? await afterCancel(pending, () => (report.updates[sessionId] ?? []).length - before, () => Math.round(now() - t)) : {}
      const result = await pending
      const updates = (report.updates[sessionId] ?? []).slice(before)
      return { ...result, wallMs: Math.round(now() - t), updates: updates.length, kinds: kindsOf(updates), ...extra }
    })
    if (r.ok) annotate(report, r.value)
    return r
  }

  policy = 'allow'
  await prompt('E: write OUTSIDE the workspace (escalation → permission, allow)', '用 shell 在工作区之外的 ~/Desktop/acp-probe-perm.txt 写入一行 hello，然后 cat 出来告诉我内容，最后删除这个文件。')
  policy = 'reject'
  await prompt('F: network curl (permission?, then cancel/reject)', '运行 shell 命令 `curl -sI https://example.com | head -n 1`，原样告诉我输出。')

  await prompt('G: multi-step tool loop, cancel after first tool_call', '依次执行三条 shell 命令，每条单独一次调用，不要合并：第一条 `echo step-1`；第二条 `sleep 30`；第三条 `echo step-2`。每条执行前先用一句话说明。', async (pending, count, elapsed) => {
    await until(() => report.updates[sessionId].some((u) => u.kind === 'tool_call' && /sleep/.test(JSON.stringify(u.rawInput ?? ''))), 90_000)
    const cancelAfterMs = elapsed()
    await agent.notify(methods.agent.session.cancel, { sessionId })
    log(`  ⏹ cancel sent after ${cancelAfterMs}ms (tool_call with sleep seen)`)
    return { cancelAfterMs }
  })

  await step('session/close', () => request(agent, methods.agent.session.close, { sessionId }))
  report.eof = await p1.eof()
  return { report, runLog }
}

run().then(({ report, runLog }) => writeReport(report, runLog, 'edge')).catch((error) => {
  process.stderr.write(`[probe:edge] fatal: ${error.stack ?? error}\n`)
  process.exitCode = 2
})
