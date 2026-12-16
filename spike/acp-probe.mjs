#!/usr/bin/env node
/**
 * Phase 0 probe (full loop) — drive `dsh --profile acp` through every method the extension
 * will use, recording timings, wire shapes and failures. See spike/lib/probe-kit.mjs.
 *
 *   initialize → session/list → session/new → session/set_config_option → prompt (tool call)
 *   → prompt (shell) → cancel → list → close → resume → prompt → stdin EOF
 *   → restart → list (persistence) → resume → second process resumes the held session (refusal).
 *
 * Side effects: disposable workspace under spike/workspace; sessions persist under ~/.dsh.
 * Env: DSH_BIN, PROBE_PERMISSION=allow|reject, PROBE_PROMPT_TIMEOUT_MS.
 */
import { join } from 'node:path'
import {
  methods, PROTOCOL_VERSION, workspace, DSH, REQUEST_TIMEOUT_MS,
  sanitize, now, fmt, preview, log, ensureWorkspace, dshVersion,
  makeStepper, request, annotate, AgentProcess, writeReport,
} from './lib/probe-kit.mjs'

const PERMISSION = process.env.PROBE_PERMISSION ?? 'allow'
const PROMPT_TIMEOUT_MS = Number(process.env.PROBE_PROMPT_TIMEOUT_MS ?? 180_000)

async function run() {
  ensureWorkspace()
  const version = dshVersion()
  const runLog = []
  const report = { suite: 'full', dshVersion: version, protocolVersion: PROTOCOL_VERSION, permission: PERMISSION, startedAt: new Date().toISOString(), steps: [], updates: {}, permissions: [] }
  const step = makeStepper(report)

  const recordUpdate = (sessionId, params) => {
    const u = params.update ?? {}
    const entry = { t: fmt(now()), kind: u.sessionUpdate, keys: Object.keys(u).sort() }
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
      const text = u.content?.text ?? ''
      Object.assign(entry, { messageId: u.messageId, textLength: text.length, preview: sanitize(preview(text)) })
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      Object.assign(entry, { toolCallId: u.toolCallId, title: u.title, toolKind: u.kind, status: u.status, hasRawInput: 'rawInput' in u, contentPreview: sanitize(preview(JSON.stringify(u.content ?? null), 120)) })
    } else {
      entry.preview = sanitize(preview(JSON.stringify(u), 200))
    }
    ;(report.updates[sessionId] ??= []).push(entry)
  }
  const kindsOf = (updates) => updates.reduce((acc, u) => ((acc[u.kind] = (acc[u.kind] ?? 0) + 1), acc), {})

  log(`\n[probe:full] dsh ${version} · ACP protocol ${PROTOCOL_VERSION} · permission=${PERMISSION}`)

  // ───────────────────────── process #1: full loop ─────────────────────────
  log('\n[process #1] spawn + initialize')
  const p1 = new AgentProcess('#1', runLog)
  let permissionCount = 0
  const agent1 = p1.connect({
    onUpdate: (params) => recordUpdate(params.sessionId, params),
    onPermission: (params) => {
      permissionCount += 1
      const options = params.options ?? []
      const allow = options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
      const outcome = PERMISSION === 'allow' && allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' }
      report.permissions.push({ n: permissionCount, toolCallId: params.toolCall?.toolCallId, title: params.toolCall?.title, kind: params.toolCall?.kind, rawInput: sanitize(params.toolCall?.rawInput ?? null), options: options.map((o) => ({ optionId: o.optionId, kind: o.kind, name: o.name })), response: outcome })
      log(`  🔔 permission #${permissionCount}: ${params.toolCall?.title} → ${outcome.outcome}`)
      return outcome
    },
  })

  const init = await step('initialize', () => request(agent1, methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }))
  if (init.ok) report.initialize = sanitize(init.value)
  const listBefore = await step('session/list (baseline, no sessions yet)', () => request(agent1, methods.agent.session.list, { cwd: workspace }))
  if (listBefore.ok) annotate(report, { count: listBefore.value.sessions?.length ?? null })
  const created = await step('session/new', () => request(agent1, methods.agent.session.new, { cwd: workspace, mcpServers: [] }))
  if (!created.ok) { report.eof = await p1.eof(); return { report, runLog } }
  const sessionId = created.value.sessionId
  report.session = { sessionId, configOptions: sanitize(created.value.configOptions ?? null), responseKeys: Object.keys(created.value).sort() }

  const effort = (created.value.configOptions ?? []).find((o) => o.id === 'reasoning_effort')
  if (effort) await step('session/set_config_option (reasoning_effort → low)', () => request(agent1, methods.agent.session.setConfigOption, { sessionId, configId: 'reasoning_effort', value: 'low' }))

  const prompt = async (name, text, extra) => {
    const r = await step(name, async () => {
      const t = now()
      const before = (report.updates[sessionId] ?? []).length
      const result = await request(agent1, methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] }, PROMPT_TIMEOUT_MS)
      const updates = (report.updates[sessionId] ?? []).slice(before)
      return { ...result, wallMs: Math.round(now() - t), firstUpdateAfterMs: updates[0] ? Math.round(now() - t) : null, updates: updates.length, kinds: kindsOf(updates), ...(extra?.(updates) ?? {}) }
    })
    if (r.ok) annotate(report, r.value)
    return r
  }
  await prompt('prompt A: read package.json (tool call, no permission expected)', '读取当前目录的 package.json，用一句话说明 name 字段的值。')
  await prompt('prompt B: run `echo` (permission expected?)', '运行 shell 命令 `echo acp-probe-ok`，然后原样告诉我它的输出。')

  await step('prompt C: cancel mid-turn (single short turn — may finish first)', async () => {
    const t = now()
    const before = (report.updates[sessionId] ?? []).length
    const pending = request(agent1, methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: '请把 1 到 80 每个整数的平方逐行输出，一行一个，不要省略任何一行，也不要解释。' }] }, PROMPT_TIMEOUT_MS)
    while ((report.updates[sessionId] ?? []).length === before && now() - t < PROMPT_TIMEOUT_MS) await new Promise((r) => setTimeout(r, 25))
    const cancelSentAfterMs = Math.round(now() - t)
    await agent1.notify(methods.agent.session.cancel, { sessionId })
    const result = await pending
    const updates = (report.updates[sessionId] ?? []).slice(before)
    return { ...result, cancelSentAfterMs, updates: updates.length, kinds: kindsOf(updates) }
  }).then((r) => { if (r.ok) annotate(report, r.value) })

  const listed = await step('session/list while session is ACTIVE in this process', async () => {
    const r = await request(agent1, methods.agent.session.list, { cwd: workspace })
    return { count: r.sessions?.length ?? null, activeSessionListed: (r.sessions ?? []).some((s) => s.sessionId === sessionId) }
  })
  if (listed.ok) { annotate(report, listed.value); report.listWhileActive = listed.value }
  await step('session/close', () => request(agent1, methods.agent.session.close, { sessionId }))
  const afterClose = await step('session/list after close', async () => {
    const r = await request(agent1, methods.agent.session.list, { cwd: workspace })
    const mine = (r.sessions ?? []).find((s) => s.sessionId === sessionId)
    return { count: r.sessions?.length ?? null, listed: Boolean(mine), entryKeys: mine ? Object.keys(mine).sort() : null, entry: mine ?? null }
  })
  if (afterClose.ok) { annotate(report, afterClose.value); report.listAfterClose = sanitize(afterClose.value) }
  await step('session/resume (inactive, same process)', () => request(agent1, methods.agent.session.resume, { sessionId, cwd: workspace }))
  await prompt('prompt D after resume: reply ok', '只回复两个字母：ok')
  await step('session/close (final, #1)', () => request(agent1, methods.agent.session.close, { sessionId }))

  log('\n[process #1] stdin EOF → teardown')
  report.eof = await p1.eof()
  log(`  exit=${JSON.stringify(report.eof.exit)} after ${report.eof.after}; non-JSON lines=${report.eof.nonJsonLines}`)

  // ───────────────────── process #2/#3: persistence + single writer ─────────────────────
  log('\n[process #2] restart → list → resume')
  const p2 = new AgentProcess('#2', runLog)
  const agent2 = p2.connect({ onUpdate: (params) => recordUpdate(params.sessionId, params), onPermission: () => ({ outcome: 'cancelled' }) })
  await step('#2 initialize', () => request(agent2, methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }))
  const persisted = await step('#2 session/list (persisted across restart?)', async () => {
    const r = await request(agent2, methods.agent.session.list, { cwd: workspace })
    return { count: r.sessions?.length ?? null, persisted: (r.sessions ?? []).some((s) => s.sessionId === sessionId) }
  })
  if (persisted.ok) { annotate(report, persisted.value); report.listAfterRestart = persisted.value }
  const resumed = await step('#2 session/resume', () => request(agent2, methods.agent.session.resume, { sessionId, cwd: workspace }))

  if (resumed.ok) {
    log('\n[process #3] list + resume the SAME session while #2 holds it')
    const p3 = new AgentProcess('#3', runLog)
    const agent3 = p3.connect({ onUpdate: () => {}, onPermission: () => ({ outcome: 'cancelled' }) })
    await step('#3 initialize', () => request(agent3, methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }))
    const heldList = await step('#3 session/list while held by #2', async () => {
      const r = await request(agent3, methods.agent.session.list, { cwd: workspace })
      return { count: r.sessions?.length ?? null, listed: (r.sessions ?? []).some((s) => s.sessionId === sessionId) }
    })
    if (heldList.ok) annotate(report, heldList.value)
    const clash = await step('#3 session/resume while held (refusal expected)', async () => {
      try {
        const value = await request(agent3, methods.agent.session.resume, { sessionId, cwd: workspace })
        return { refused: false, value: sanitize(value) }
      } catch (error) {
        return { refused: true, error: sanitize({ code: error?.code ?? null, message: error?.message, data: error?.data ?? null }) }
      }
    })
    if (clash.ok) { annotate(report, clash.value); report.singleWriter = { listWhileHeld: heldList.ok ? heldList.value : null, ...clash.value } }
    report.eof3 = await p3.eof()
  }
  await step('#2 session/close', () => request(agent2, methods.agent.session.close, { sessionId }))
  report.eof2 = await p2.eof()
  return { report, runLog }
}

run().then(({ report, runLog }) => writeReport(report, runLog, 'full')).catch((error) => {
  process.stderr.write(`[probe:full] fatal: ${error.stack ?? error}\n`)
  process.exitCode = 2
})
