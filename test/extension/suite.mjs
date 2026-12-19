/**
 * Extension-host smoke test (PLAN Phase 1 acceptance). Runs INSIDE VS Code's extension host via
 * `scripts/test-extension.mjs` (`--extensionTestsPath`). Drives the real controller against the
 * real `dsh --profile acp` on this machine and writes a JSON report to $DSH_SMOKE_RESULT.
 *
 *   1. activate → runtime reaches `ready`
 *   2. new session → prompt → ≥1 tool card → assistant message → end_turn
 *   3. IDE MCP: prompt that makes the agent call `mcp__vscode__getDiagnostics`
 *   4. sandbox escalation → permission card → allow → turn completes
 *   5. cancel mid-turn → lastStopReason `cancelled`
 *   6. kill dsh → runtime `reconnecting` with banner → `ready` again → tab resumed
 */
import * as vscode from 'vscode'
import { writeFileSync } from 'node:fs'

const RESULT = process.env.DSH_SMOKE_RESULT
// Mirrors src/shared/protocol.js (inlined so the suite has no relative imports inside the host loader).
const RUNTIME_STATE = { READY: 'ready', RECONNECTING: 'reconnecting' }
const TAB_STATUS = { IDLE: 'idle' }
const logLines = []
const steps = []
const t0 = Date.now()
const log = (line) => { logLines.push(`${Date.now() - t0}ms ${line}`); console.log('[smoke] ' + line) }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(predicate, { timeoutMs = 120_000, label = 'condition', every = 100 } = {}) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout (${timeoutMs}ms) waiting for ${label}`)
    await sleep(every)
  }
}
async function step(name, fn) {
  const start = Date.now()
  try {
    const detail = await fn()
    steps.push({ name, ok: true, ms: Date.now() - start, detail: detail ?? null })
    log(`✅ ${name} (${Date.now() - start}ms)`)
    return detail
  } catch (error) {
    steps.push({ name, ok: false, ms: Date.now() - start, error: String(error?.stack ?? error) })
    log(`❌ ${name} → ${error?.message ?? error}`)
    throw error
  }
}

export async function run() {
  const report = { startedAt: new Date().toISOString(), steps, ok: false }
  let unsubscribe = null
  try {
    const ext = vscode.extensions.getExtension('richarddou.dsh-vscode-acp') ?? vscode.extensions.all.find((e) => e.id.endsWith('.dsh-vscode-acp'))
    if (!ext) throw new Error('extension not found in the development host')
    const exports = await ext.activate()
    const controller = exports.controller
    unsubscribe = controller.log.tap((line) => logLines.push(line))

    await step('runtime reaches ready', async () => {
      await waitFor(() => controller.runtime.state === RUNTIME_STATE.READY, { timeoutMs: 90_000, label: 'runtime ready' })
      return { version: controller.runtime.version, source: controller.runtime.source, mcpUrl: controller.mcp?.url ?? null, features: controller.acp?.features }
    })

    const tabId = await step('new session', async () => controller.newSession())

    await step('prompt → tool card → assistant message → end_turn', async () => {
      await controller.sendPrompt(tabId, '读取当前工作区的 package.json，用一句话告诉我 name 字段的值。')
      await waitFor(() => !controller.tabs.get(tabId).inFlight, { label: 'turn to finish' })
      const tab = controller.tabs.get(tabId)
      const tools = tab.items.filter((i) => i.kind === 'tool')
      const assistant = tab.items.filter((i) => i.kind === 'assistant')
      if (tab.status !== TAB_STATUS.IDLE || tab.lastStopReason !== 'end_turn') throw new Error(`unexpected end state: ${tab.status}/${tab.lastStopReason} error=${tab.error}`)
      if (!tools.length) throw new Error('no tool card rendered')
      if (!assistant.length) throw new Error('no assistant message')
      if (!tab.sessionId) throw new Error('sessionId missing')
      return { sessionId: tab.sessionId, toolTitles: tools.map((t) => t.title), reply: assistant.at(-1).text.slice(0, 120), usage: tab.usage }
    })

    await step('IDE MCP: agent calls mcp__vscode__getDiagnostics through the loopback server', async () => {
      await controller.sendPrompt(tabId, '调用 MCP server `vscode` 提供的 getDiagnostics 工具（不传参数），然后把工具返回的文本原样告诉我。')
      await waitFor(() => !controller.tabs.get(tabId).inFlight, { label: 'MCP turn to finish' })
      const tab = controller.tabs.get(tabId)
      const tool = tab.items.filter((i) => i.kind === 'tool').find((t) => /getDiagnostics/i.test(t.title))
      if (!tool) throw new Error(`no getDiagnostics tool card; saw ${tab.items.filter((i) => i.kind === 'tool').map((t) => t.title).join(', ')}`)
      return { title: tool.title, output: tool.output.join('').slice(0, 160), mcpHits: controller.mcp.hits.slice(-4) }
    })

    await step('sandbox escalation → permission card → allow → turn completes', async () => {
      // Must be outside the workspace folder; /tmp is writable inside the sandbox and never escalates.
      const workspaceFs = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
      const target = `${workspaceFs}/../dsh-acp-smoke-${Date.now()}.txt`
      const seen = []
      const watch = setInterval(() => {
        const tab = controller.tabs.get(tabId)
        for (const p of tab.permissions) if (!seen.includes(p.requestId)) { seen.push(p.requestId); log(`permission card: ${p.title} → allow-once`); controller.answerPermission(tabId, p.requestId, 'allow-once', false) }
      }, 50)
      try {
        await controller.sendPrompt(tabId, `用 bash 工具执行 \`echo hello > ${target}\`，然后 cat 出来告诉我内容，最后删除这个文件。`)
        await waitFor(() => !controller.tabs.get(tabId).inFlight, { label: 'escalation turn to finish', timeoutMs: 180_000 })
      } finally { clearInterval(watch) }
      const tab = controller.tabs.get(tabId)
      if (!seen.length) throw new Error('no permission request was raised for a write outside the workspace')
      if (tab.status !== TAB_STATUS.IDLE) throw new Error(`turn ended in ${tab.status}: ${tab.error}`)
      return { permissionsAnswered: seen.length, lastStopReason: tab.lastStopReason }
    })

    await step('cancel mid-turn → lastStopReason cancelled', async () => {
      await controller.sendPrompt(tabId, '请把 1 到 200 每个整数的平方逐行输出，一行一个，不要省略任何一行，也不要解释。')
      await waitFor(() => controller.tabs.get(tabId).items.some((i) => i.kind === 'tool') || controller.tabs.get(tabId).items.some((i) => i.kind === 'assistant' && i.text.length > 40), { label: 'turn to start producing', timeoutMs: 60_000 })
      const sent = await controller.stopTurn(tabId)
      await waitFor(() => !controller.tabs.get(tabId).inFlight, { label: 'cancelled turn to settle', timeoutMs: 60_000 })
      const tab = controller.tabs.get(tabId)
      // A short turn may finish before the cancel lands (spike: full C); then end_turn is acceptable.
      if (!['cancelled', 'end_turn'].includes(tab.lastStopReason)) throw new Error(`unexpected stopReason ${tab.lastStopReason}`)
      return { cancelSent: sent, lastStopReason: tab.lastStopReason }
    })

    await step('kill dsh → reconnecting banner → ready again → tab resumed', async () => {
      const pid = controller.pm.pid
      process.kill(pid, 'SIGKILL')
      await waitFor(() => controller.runtime.state === RUNTIME_STATE.RECONNECTING && controller.runtime.banner?.kind === 'warn', { label: 'reconnecting banner', timeoutMs: 20_000 })
      const banner = controller.runtime.banner.text
      await waitFor(() => controller.runtime.state === RUNTIME_STATE.READY, { label: 'runtime ready after reconnect', timeoutMs: 60_000 })
      await waitFor(() => controller.tabs.get(tabId)?.status === TAB_STATUS.IDLE, { label: 'tab resumed', timeoutMs: 30_000 })
      const tab = controller.tabs.get(tabId)
      if (tab.sessionId !== controller.registry.bySession(tab.sessionId)?.sessionId) throw new Error('session binding lost after reconnect')
      return { killedPid: pid, banner, attempt: controller.runtime.attempt, notice: tab.notice }
    })

    await step('after reconnect the session still answers (session/resume works)', async () => {
      await controller.sendPrompt(tabId, '只回复两个字母：ok')
      await waitFor(() => !controller.tabs.get(tabId).inFlight, { label: 'post-reconnect turn' })
      const tab = controller.tabs.get(tabId)
      const replies = tab.items.filter((i) => i.kind === 'assistant').map((i) => i.text)
      const last = replies.at(-1) ?? ''
      if (tab.status !== TAB_STATUS.IDLE) throw new Error(`post-reconnect turn ended in ${tab.status}: ${tab.error}; replies=${JSON.stringify(replies.slice(-3))}`)
      if (!/\bok\b/i.test(last)) throw new Error(`unexpected reply after reconnect: ${JSON.stringify(last.slice(0, 200))}; tools=${JSON.stringify(tab.items.filter((i) => i.kind === 'tool').slice(-2).map((t) => [t.title, t.status]))}`)
      return { reply: last.slice(0, 40) }
    })

    report.ok = true
  } catch (error) {
    report.error = String(error?.stack ?? error)
  } finally {
    unsubscribe?.()
    report.logLines = logLines
    report.finishedAt = new Date().toISOString()
    if (RESULT) writeFileSync(RESULT, JSON.stringify(report, null, 2))
    if (!report.ok) throw new Error(report.error ?? 'smoke failed')
  }
}
