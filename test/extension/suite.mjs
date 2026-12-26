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
import { writeFileSync, mkdtempSync, symlinkSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const RESULT = process.env.DSH_SMOKE_RESULT
// Mirrors src/shared/protocol.js (inlined so the suite has no relative imports inside the host loader).
const RUNTIME_STATE = { READY: 'ready', RECONNECTING: 'reconnecting' }
const TAB_STATUS = { IDLE: 'idle' }
const logLines = []
const steps = []
const t0 = Date.now()
const log = (line) => { logLines.push(`${Date.now() - t0}ms ${line}`); console.log('[smoke] ' + line) }

/** Minimal solid-colour PNG encoder (no deps): signature + IHDR + IDAT(zlib) + IEND, CRC32 by table. */
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1
  return c >>> 0
})
const crc32 = (buf) => {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const pngChunk = (type, data) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
function solidPng(width, height, [r, g, b]) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type RGB
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3)
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}
// 512 px on purpose: GLM describes a 64 px solid swatch as something else (tiny-image quirk upstream), 512 is named correctly.
const RED_PNG = solidPng(512, 512, [220, 30, 30])
/** A webview stand-in: records everything the host posts (snapshots, toasts, activeFile). */
const fakeBridge = () => {
  const posted = []
  return { posted, post: (m) => { posted.push(m); return Promise.resolve(true) } }
}
/** Send one red PNG through the controller and require the model to name the colour. */
async function imageRoundTrip(controller, { waitFor, tabId = null } = {}) {
  const id = tabId ?? controller.newSession()
  await waitFor(() => controller.tabs.get(id)?.sessionId, { label: 'image turn session', timeoutMs: 30_000 })
  const from = controller.tabs.get(id).items.length
  await controller.sendPrompt(id, '这张图片主要是什么颜色？只回答一个表示颜色的词。', [{ name: 'red.png', mimeType: 'image/png', data: RED_PNG.toString('base64') }])
  await waitFor(() => !controller.tabs.get(id).inFlight, { label: 'image turn to finish', timeoutMs: 180_000 })
  const tab = controller.tabs.get(id)
  if (tab.status !== 'idle') throw new Error(`image turn ended in ${tab.status}: ${tab.error}`)
  const reply = tab.items.slice(from).filter((i) => i.kind === 'assistant').at(-1)?.text ?? ''
  if (!/红|red/i.test(reply)) throw new Error(`reply does not name the colour: ${JSON.stringify(reply.slice(0, 200))}`)
  const user = tab.items.slice(from).find((i) => i.kind === 'user')
  if (!user?.attachments?.some((a) => a.kind === 'image' && a.path === 'red.png')) throw new Error(`user bubble lacks the image marker: ${JSON.stringify(user?.attachments)}`)
  return { tabId: id, imagePrompts: controller.acp.features.prompt.image, bytes: RED_PNG.length, model: tab.config.model, reply: reply.slice(0, 80) }
}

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

    // ── no-credentials phase (scripts/test-extension.mjs --nocred): machines/VMs/CI without model keys ──
    if (process.env.DSH_SMOKE_PHASE === 'nocred') {
      await step('nocred: an eager session exists before any message, with model/effort options from the runtime', async () => {
        const tabs = [...controller.registry.list()]
        if (tabs.length !== 1) throw new Error(`expected exactly the auto-created tab, got ${tabs.length}`)
        await waitFor(() => controller.tabs.get(tabs[0].tabId)?.sessionId, { label: 'eager session', timeoutMs: 60_000 })
        const tab = controller.tabs.get(tabs[0].tabId)
        const ids = (tab.config.options ?? []).map((o) => o.id)
        if (!(ids.includes('model') && ids.includes('reasoning_effort'))) throw new Error(`no model/effort options: ${JSON.stringify(tab.config.options)}`)
        if (controller.acp.features.protocolVersion !== 1) throw new Error(`protocol ${controller.acp.features.protocolVersion}`)
        return { version: controller.runtime.version, source: controller.runtime.source, mcpUrl: controller.mcp?.url ?? null, banner: controller.runtime.banner?.text ?? null, features: controller.acp.features, options: ids }
      })
      await step('nocred: the webview ready snapshot carries the open editor as activeFile and the picker settings', async () => {
        await vscode.window.showTextDocument(vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'README.md'))
        const fake = fakeBridge()
        controller.bridges.add(fake)
        try {
          controller.activeFile = null
          await controller.handleWebviewMessage(fake, { type: 'ready' })
          const snap = fake.posted.find((m) => m.type === 'snapshot')
          if (!snap?.settings?.activeFile || !/README\.md$/.test(snap.settings.activeFile.path)) throw new Error(`activeFile missing from the first snapshot: ${JSON.stringify(snap?.settings?.activeFile)}`)
          return { activeFile: snap.settings.activeFile.path, imagePrompts: snap.settings.imagePrompts, permissionMode: snap.settings.permissionMode, tabs: snap.tabs.length }
        } finally { controller.bridges.delete(fake) }
      })
      await step('nocred: session/list sees the persisted session after a close; deleteSession removes its directory', async () => {
        const { deletePersistedSession } = await import('../../src/session/persist.js')
        const [entry] = controller.registry.list()
        const sessionId = controller.tabs.get(entry.tabId).sessionId
        await controller.acp.closeSession({ sessionId })
        const listed = await controller.acp.listSessions({})
        if (!listed.some((s) => s.sessionId === sessionId)) throw new Error(`closed session not listed: ${JSON.stringify(listed.map((s) => s.sessionId.slice(0, 8)))}`)
        const removed = deletePersistedSession({ cwd: entry.cwd, sessionId })
        if (!removed) throw new Error(`persisted directory not found for cwd ${entry.cwd} — encodeCwd does not match this platform's DSH layout`)
        return { listed: listed.length, removed, cwd: entry.cwd.replace(homedir(), '~') }
      })
      report.ok = true
      return
    }

    // ───────────────────────── reload phases (scripts/test-extension.mjs --reload) ─────────────────────────
    // Two independent VS Code launches share one user-data-dir. VS Code's test window does not flush
    // extension storage (globalState/workspaceState) on exit — verified with probes — so the client-side
    // tab registry cannot be checked this way (the real "Reload Window" flushes it; verified manually on
    // the real machine). What CAN be verified across processes is the durable side: sessions persisted by
    // dsh are listed and resumable from a fresh runtime, and continue afterwards (D-16 / D-8).
    // ── installed VSIX (scripts/test-extension.mjs --installed): real package, real ~/.dsh, zh-CN host ──
    if (process.env.DSH_SMOKE_PHASE === 'installed') {
      await step('installed: the packaged VSIX bits are the ones running (unpacked extension/, not the dev tree)', async () => {
        const ext = vscode.extensions.getExtension('richarddou.dsh-vscode-acp')
        if (!ext) throw new Error('richarddou.dsh-vscode-acp is not loaded')
        if (!/\/vsix\/extension$/.test(ext.extensionPath) || existsSync(join(ext.extensionPath, 'src'))) throw new Error(`unexpected extension path: ${ext.extensionPath}`)
        return { version: ext.packageJSON.version, path: ext.extensionPath.replace(homedir(), '~'), hasSrc: existsSync(join(ext.extensionPath, 'src')), envLanguage: vscode.env.language, localeAtStart: controller.locale }
      })
      await step('installed: dshAcp.uiLanguage=zh-CN switches the host strings live (no language pack needed)', async () => {
        const cfg0 = vscode.workspace.getConfiguration('dshAcp')
        if (controller.locale !== 'en') throw new Error(`expected en before the switch (VS Code language ${vscode.env.language}), got ${controller.locale}`)
        await cfg0.update('uiLanguage', 'zh-CN', vscode.ConfigurationTarget.Global)
        await waitFor(() => controller.locale === 'zh-CN', { label: 'locale switch', timeoutMs: 5_000 })
        if (controller.t('tab.newSession') !== '新会话') throw new Error(`zh table not live: ${controller.t('tab.newSession')}`)
        return { locale: controller.locale, sample: controller.t('toast.turnRunning') }
      })
      await step('installed: zh-CN host strings are live (tabs, notices, banners come from the Chinese table)', async () => {
        const cfg = vscode.workspace.getConfiguration('dshAcp')
        await cfg.update('profile', 'vscode', vscode.ConfigurationTarget.Global) // real ~/.dsh already has the vscode profile + companion
        await controller.stop()
        await controller.start()
        await waitFor(() => controller.runtime.state === RUNTIME_STATE.READY, { label: 'vscode profile ready', timeoutMs: 90_000 })
        await waitFor(() => controller.runtime.bridge === 'connected', { label: 'companion connected', timeoutMs: 30_000 })
        const id = controller.newSession()
        const tab = controller.tabs.get(id)
        if (tab.title !== '新会话') throw new Error(`expected the zh tab title, got ${tab.title}`)
        if (controller.t('tab.interrupted') !== '已重新连接。上一步被中断——发送消息即可继续。') throw new Error(`zh table mismatch: ${controller.t('tab.interrupted')}`)
        if (controller.t('banner.logs') !== '显示日志') throw new Error('zh table mismatch (banner action)')
        return { tabTitle: tab.title, bridge: controller.runtime.bridge, sample: controller.t('toast.turnRunning') }
      })
      await step('installed: ask_user_question round trip on the real ~/.dsh (question card → answer → agent continues)', async () => {
        const id = controller.registry.activeTabId
        const from = controller.tabs.get(id).items.length
        const turn = controller.sendPrompt(id, '请使用 ask_user_question 工具问我一个问题：question 为 "Which color do you prefer?"，options 为 红色、绿色、蓝色（单选，不要 timeout 参数）。拿到我的回答后，用一句话复述我选的颜色。')
        await waitFor(() => controller.tabs.get(id).inFlight, { label: 'turn to start', timeoutMs: 60_000 })
        await waitFor(() => controller.tabs.get(id).questions.some((q) => q.status === 'open') || (!controller.tabs.get(id).inFlight), { label: 'question card', timeoutMs: 120_000 })
        const question = controller.tabs.get(id).questions.find((q) => q.status === 'open')
        if (!question) throw new Error(`no question arrived; tools=${titlesOf(id)}`)
        const item = question.questions[0]
        const green = (item.options ?? []).find((o) => /绿|green/i.test(o.label)) ?? item.options[0]
        controller.answerQuestion(id, question.requestId, [{ id: item.id, selected: [green.label] }])
        await turn
        await waitFor(() => !controller.tabs.get(id).inFlight, { label: 'turn to finish', timeoutMs: 120_000 })
        const tab = controller.tabs.get(id)
        const reply = tab.items.slice(from).filter((i) => i.kind === 'assistant').at(-1)?.text ?? ''
        if (!/绿|green/i.test(reply)) throw new Error(`reply does not mention the chosen color: ${reply.slice(0, 200)}`)
        return { options: item.options.map((o) => o.label), selected: green.label, reply: reply.slice(0, 120), bridge: controller.runtime.bridge }
      })
      await step('installed: a file-writing turn fills changedFiles on the real ~/.dsh', async () => {
        const id = controller.registry.activeTabId
        await controller.sendPrompt(id, '先用 bash 在当前工作区创建 installed-check.txt（内容 hello），最后只回复 done。')
        await waitFor(() => !controller.tabs.get(id).inFlight, { label: 'file turn', timeoutMs: 120_000 })
        await waitFor(() => controller.tabs.get(id).changedFiles.length > 0, { label: 'changedFiles', timeoutMs: 15_000 })
        const files = controller.tabs.get(id).changedFiles.map((f) => `${f.kind}:${f.display}`)
        if (!files.some((f) => /installed-check\.txt/.test(f))) throw new Error(`installed-check.txt missing: ${files.join(', ')}`)
        return { changedFiles: files }
      })
      await step('installed: image prompt round trip on the real ~/.dsh (needs an image-capable default route in the vscode profile)', async () => {
        if (controller.acp.features.prompt.image !== true) return { skipped: 'promptCapabilities.image=false — the acp row of ~/.dsh/profiles/vscode/cordis.patch.yml has no image-capable provider/model' }
        return imageRoundTrip(controller, { waitFor })
      })
      report.ok = true
      return
    }
    if (process.env.DSH_SMOKE_PHASE === 'setup') {
      const ids = await step('setup: two sessions, each with one completed turn, closed cleanly (stdin EOF on deactivate)', async () => {
        const out = []
        for (const text of ['只回复 ok', '只回复 ok']) {
          const id = controller.newSession()
          await controller.sendPrompt(id, text)
          await waitFor(() => controller.tabs.get(id).inFlight === false, { label: 'setup turn', timeoutMs: 120_000 })
          const tab = controller.tabs.get(id)
          if (tab.status !== TAB_STATUS.IDLE || !tab.sessionId) throw new Error(`setup turn failed: ${tab.status} ${tab.error}`)
          out.push({ tabId: id, sessionId: tab.sessionId, title: tab.title })
        }
        return out
      })
      report.setup = ids
      report.ok = true
      return
    }
    if (process.env.DSH_SMOKE_PHASE === 'verify') {
      const setupPath = process.env.DSH_SMOKE_SETUP_RESULT
      if (!setupPath || !existsSync(setupPath)) throw new Error('verify phase needs DSH_SMOKE_SETUP_RESULT pointing at setup.json')
      const setup = JSON.parse(readFileSync(setupPath, 'utf8'))
      const wanted = (setup.setup ?? []).map((x) => x.sessionId)
      if (wanted.length < 2) throw new Error('setup.json holds fewer than two sessions')
      await step('verify: a fresh runtime lists both sessions persisted by the previous process (session/list)', async () => {
        await waitFor(() => wanted.every((id) => (controller.sessions ?? []).some((s) => s.sessionId === id)), { label: 'session/list to include both setup sessions', timeoutMs: 30_000 })
        return { listed: (controller.sessions ?? []).map((x) => ({ id: x.sessionId.slice(0, 8), title: x.title, open: x.open })) }
      })
      await step('verify: both sessions resume in the new window (history not replayed, notice shown) and continue', async () => {
        const results = []
        for (const id of wanted) {
          const tabId = await controller.resumeSession(id)
          await waitFor(() => controller.tabs.get(tabId)?.status === TAB_STATUS.IDLE, { label: `resume ${id.slice(0, 8)}`, timeoutMs: 60_000 })
          const tab = controller.tabs.get(tabId)
          if (!/resumed|Reconnected|恢复/i.test(tab.notice ?? '')) throw new Error(`expected a resumed notice, got ${JSON.stringify(tab.notice)}`)
          if (tab.items.length !== 0) throw new Error(`history should not be replayed, found ${tab.items.length} items`)
          // First open: the pickers must work right after resume, before any message (session/resume's configOptions).
          if ((tab.config.options ?? []).length < 2) throw new Error(`resumed tab has no model/effort options: ${JSON.stringify(tab.config.options)}`)
          const from = tab.items.length
          await controller.sendPrompt(tabId, '只回复 ok')
          await waitFor(() => controller.tabs.get(tabId).inFlight === false, { label: `turn in ${id.slice(0, 8)}`, timeoutMs: 120_000 })
          const after = controller.tabs.get(tabId)
          const reply = after.items.slice(from).filter((i) => i.kind === 'assistant').at(-1)?.text ?? ''
          if (after.status !== TAB_STATUS.IDLE || !/ok/i.test(reply)) throw new Error(`resumed session did not continue: ${after.status} ${after.error} ${reply.slice(0, 80)}`)
          results.push({ sessionId: id.slice(0, 8), notice: tab.notice.slice(0, 40), model: tab.config.model, effort: tab.config.effort, reply: reply.slice(0, 40) })
        }
        return results
      })
      report.ok = true
      return
    }

    await step('opening a workspace with no sessions gives you one ready tab (auto-created on start)', async () => {
      const auto = [...controller.registry.list()]
      if (auto.length !== 1 || !auto[0].sessionId && !controller.tabs.get(auto[0].tabId)) throw new Error(`expected exactly one auto-created tab, got ${JSON.stringify(auto.map((t) => ({ id: t.tabId.slice(0, 8), session: Boolean(t.sessionId) })))}`)
      const tabId0 = auto[0].tabId
      await waitFor(() => Boolean(controller.tabs.get(tabId0)?.sessionId), { label: 'auto tab session', timeoutMs: 30_000 })
      const { deletePersistedSession } = await import('../../src/session/persist.js')
      const sid = controller.tabs.get(tabId0).sessionId
      await controller.sendPrompt(tabId0, '只回复 ok')
      await waitFor(() => controller.tabs.get(tabId0).inFlight === false, { label: 'auto tab turn', timeoutMs: 120_000 })
      const r = await controller.deleteSession(sid)
      if (!r.deleted || controller.tabs.has(tabId0) || controller.index.has(sid)) throw new Error(`deleteSession left traces: ${JSON.stringify({ tab: controller.tabs.has(tabId0), index: controller.index.has(sid), r })}`)
      return { tab: tabId0.slice(0, 8), session: sid.slice(0, 8), fileRemoved: r.fileRemoved }
    })

    const tabId = (await step('new session: the runtime session is created eagerly — model/effort options are available before any message', async () => {
      const id = controller.newSession()
      await waitFor(() => Boolean(controller.tabs.get(id)?.sessionId), { label: 'eager session', timeoutMs: 30_000 })
      const tab = controller.tabs.get(id)
      const ids = (tab.config.options ?? []).map((o) => o.id)
      if (!tab.config.model || !ids.includes('reasoning_effort')) throw new Error(`pickers not ready: ${JSON.stringify(ids)}`)
      return { tabId: id, sessionId: tab.sessionId.slice(0, 8), model: tab.config.model, effort: tab.config.effort }
    })).tabId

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

    await step('history: every session carries its folder and survives a controller restart (global index)', async () => {
      const sessions = controller.sessions ?? []
      if (!sessions.length) throw new Error('no sessions listed')
      for (const s of sessions) { if (typeof s.folder !== 'string' || !s.folder) throw new Error(`entry without folder: ${JSON.stringify(s)}`); if (s.open && !controller.tabs.get(controller.registry.bySession(s.sessionId)?.tabId ?? '')) throw new Error(`open entry without tab: ${s.sessionId}`) }
      const before = sessions.length
      await controller.stop(); await controller.start()
      await waitFor(() => controller.runtime.state === RUNTIME_STATE.READY, { label: 'restart', timeoutMs: 90_000 })
      await waitFor(() => (controller.sessions ?? []).length >= before, { label: 'history preserved', timeoutMs: 15_000 })
      return { entries: before, folders: [...new Set(sessions.map((s) => s.folder))] }
    })

    await step('tab opened before the runtime is ready gets its session once ready; a model chosen beforehand is applied after creation', async () => {
      await controller.stop()
      const id = controller.newSession()
      if (controller.acp?.connected) throw new Error('runtime still connected after stop()')
      if (controller.tabs.get(id).sessionId) throw new Error('session must not exist while the runtime is stopped')
      await controller.setConfig(id, 'reasoning_effort', 'low')
      if (controller.tabs.get(id).pendingConfig?.reasoning_effort !== 'low') throw new Error('choice was not queued')
      await controller.start()
      await waitFor(() => controller.runtime.state === RUNTIME_STATE.READY, { label: 'ready', timeoutMs: 90_000 })
      const readyAt = Date.now()
      await waitFor(() => controller.tabs.get(id)?.sessionId, { label: 'session created after ready', timeoutMs: 30_000 })
      await waitFor(() => controller.tabs.get(id).config.effort === 'Low', { label: 'queued effort applied (verified, retried until the runtime echoes it)', timeoutMs: 45_000 })
      if (Object.keys(controller.tabs.get(id).pendingConfig).length) throw new Error('pendingConfig not cleared after a verified apply')
      const appliedMs = Date.now() - readyAt
      const cached = controller.configCache.get(controller.runtime.version)
      if (!cached?.length) throw new Error('config cache not written')
      await controller.closeSession(id)
      return { effort: 'Low', appliedAfterMs: appliedMs, cachedOptions: cached.map((o) => o.id) }
    })

    await step('active file attachment: the prompt carries <ide_opened_file> with the file content, and the tab can opt out', async () => {
      const readme = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'README.md')
      const editor = await vscode.window.showTextDocument(readme)
      const from = controller.tabs.get(tabId).items.length
      const captured = []
      const original = controller.acp.prompt.bind(controller.acp)
      controller.acp.prompt = async (p) => { captured.push(p.text); return original(p) }
      try {
        if (!controller.activeFile || !/README\.md$/.test(controller.activeFile.path)) throw new Error(`activeFile not tracked: ${JSON.stringify(controller.activeFile)}`)
        await controller.sendPrompt(tabId, '只回复 ok')
        await waitFor(() => controller.tabs.get(tabId).inFlight === false, { label: 'attach turn', timeoutMs: 120_000 })
        const sent = captured[0] ?? ''
        if (!/<ide_opened_file path="README\.md" line="\d+">\n# acp-probe workspace/.test(sent)) throw new Error(`file content not inlined: ${JSON.stringify(sent.slice(0, 200))}`)
        const userItem = controller.tabs.get(tabId).items.filter((i) => i.kind === 'user').at(-1)
        if (!userItem.attachments?.some((a) => a.kind === 'file' && a.path === 'README.md')) throw new Error(`user bubble lacks the file attachment marker: ${JSON.stringify(userItem.attachments)}`)
        const { setAttachActiveFile } = await import('../../src/session/store.js')
        controller.tabs.set(tabId, setAttachActiveFile(controller.tabs.get(tabId), false))
        captured.length = 0
        await controller.sendPrompt(tabId, '只回复 ok')
        await waitFor(() => controller.tabs.get(tabId).inFlight === false, { label: 'opt-out turn', timeoutMs: 120_000 })
        const sent2 = captured[0] ?? ''
        if (/ide_opened_file/.test(sent2)) throw new Error('opt-out tab still attached the file')
        controller.tabs.set(tabId, setAttachActiveFile(controller.tabs.get(tabId), true))
      } finally { controller.acp.prompt = original }
      return { attached: /ide_opened_file/.test(captured[0] ?? ''), optOutWorks: !/ide_opened_file/.test(captured[1] ?? '') }
    })

    await step('setConfig(reasoning_effort → low) takes effect on the real runtime and is reflected in the tab', async () => {
      const before = controller.tabs.get(tabId).config.effort
      await controller.setConfig(tabId, 'reasoning_effort', 'low')
      const after = controller.tabs.get(tabId).config
      if (after.effort !== 'Low') throw new Error(`effort not updated: ${before} → ${after.effort}`)
      const opt = after.options.find((o) => o.id === 'reasoning_effort')
      if (opt?.currentValue !== 'low') throw new Error(`currentValue not low: ${opt?.currentValue}`)
      await controller.setConfig(tabId, 'reasoning_effort', 'high')
      if (controller.tabs.get(tabId).config.effort !== 'High') throw new Error('effort not restored to High')
      return { before, after: after.effort, model: after.model }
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

    await step('a restored tab whose persisted session was deleted elsewhere (e.g. "Clear history" in another window) recovers as a FRESH session with a notice — never an error tab', async () => {
      const id = controller.newSession()
      await waitFor(() => controller.tabs.get(id)?.sessionId, { label: 'session', timeoutMs: 30_000 })
      const stale = controller.tabs.get(id).sessionId
      const cwd = controller.tabs.get(id).cwd
      // The files vanish while this window's registry keeps the id — exactly what a cross-window clear leaves behind.
      const { deletePersistedSession } = await import('../../src/session/persist.js')
      const removed = deletePersistedSession({ cwd, sessionId: stale })
      if ((await controller.acp.listSessions({})).some((s) => s.sessionId === stale)) throw new Error('session still listed after its files were deleted')
      // A window reload with the stale registry entry: stop() keeps the tabs, start() resumes them.
      await controller.stop()
      await controller.start()
      await waitFor(() => controller.runtime.state === RUNTIME_STATE.READY, { label: 'ready', timeoutMs: 90_000 })
      await waitFor(() => controller.tabs.get(id)?.sessionId && controller.tabs.get(id).sessionId !== stale, { label: 'fresh session created', timeoutMs: 30_000 })
      const tab = controller.tabs.get(id)
      if (tab.status !== TAB_STATUS.IDLE || tab.error) throw new Error(`the tab must be idle without an error: ${tab.status} ${tab.error}`)
      if (!/can no longer be resumed/.test(tab.notice ?? '')) throw new Error(`expected the recovery notice, got ${JSON.stringify(tab.notice)}`)
      if (controller.index.has(stale) || controller.titles.has(stale)) throw new Error('the stale id is still in the index/titles')
      if (controller.registry.tabs.get(id)?.sessionId !== tab.sessionId) throw new Error('registry still bound to the stale id')
      // And the recovered tab simply works.
      await controller.sendPrompt(id, '只回复 ok')
      await waitFor(() => !controller.tabs.get(id).inFlight, { label: 'turn on the fresh session', timeoutMs: 120_000 })
      if (controller.tabs.get(id).status !== TAB_STATUS.IDLE) throw new Error(`turn on the recovered tab failed: ${controller.tabs.get(id).error}`)
      return { removed, stale: stale.slice(0, 8), fresh: tab.sessionId.slice(0, 8), notice: tab.notice.slice(0, 60) }
    })

    // ───────────────────────── Phase 2: IDE integration ─────────────────────────
    const workspaceFs = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
    const readme = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'README.md')
    const readReadme = () => vscode.workspace.fs.readFile(readme).then((b) => b.toString())
    const readmeText0 = await readReadme()
    const lastTools = (id, n = 4) => controller.tabs.get(id).items.filter((i) => i.kind === 'tool').slice(-n)
    const titlesOf = (id) => lastTools(id, 8).map((t) => `${t.title}${t.input ? ` ${t.input.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`).join(' | ')
    const diffTabFor = (review) => vscode.window.tabGroups.all.flatMap((g) => [...g.tabs]).find((t) => t.input?.modified?.toString() === review.modified)
    const lastStop = (id) => controller.tabs.get(id).status === 'idle'

    /** Prompt for an openDiff proposal and wait until either the review opens or the turn ends. */
    const proposeAndWait = async (marker) => {
      const lines = readmeText0.split('\n')
      lines.splice(1, 0, marker)
      const proposed = lines.join('\n')
      // Do NOT await the turn here: it can only finish after the user accepts/rejects, and DSH's
      // MCP client gives up after 60 s. Act on the review first, then await `turn`.
      const fromIndex = controller.tabs.get(tabId).items.length
      const turn = controller.sendPrompt(tabId, `调用 vscode MCP 的 openDiff 工具：old_file_path 和 new_file_path 都填 README.md，new_file_contents 必须原样传入下面 <<< >>> 之间的完整内容（不要改动、不要先直接写文件）：\n<<<\n${proposed}\n>>>\n如果 openDiff 返回 DIFF_PENDING，说明用户还在审阅：请调用 getDiffResult（tab_name 用返回的标签名）等待用户决定，只要它仍返回 DIFF_PENDING 就继续调用，直到拿到 FILE_SAVED 或 DIFF_REJECTED。最后把最终结果的两段文本原样告诉我，不要自行读写文件来验证。`)
      // sendPrompt awaits session creation first; wait for the turn to actually start before
      // treating "idle" as "ended".
      await waitFor(() => controller.tabs.get(tabId).inFlight || controller.diffReview.list().length > 0, { label: 'turn to start', timeoutMs: 60_000 })
      await waitFor(() => controller.diffReview.list().length > 0 || lastStop(tabId), { label: 'diff review to open (or turn to end)', timeoutMs: 120_000 })
      return { review: controller.diffReview.list()[0] ?? null, turn, fromIndex }
    }
    /** Tools created during the turn that started at `fromIndex`. */
    const toolsSince = (id, fromIndex) => controller.tabs.get(id).items.slice(fromIndex).filter((i) => i.kind === 'tool')

    await step('manual reconnect with a live runtime restarts exactly once (no restart loop) and resumes the tab', async () => {
      const exits = []
      controller.pm.on('exit', (info) => exits.push(info.reason))
      const pidBefore = controller.pm.pid // pm.reconnect() keeps the ProcessManager; only the child changes
      controller.log.setTracing(true) // wire trace for this step only (diagnoses resume hangs)
      try { await controller.reconnect() } finally { setTimeout(() => controller.log.setTracing(false), 8_000) }
      await waitFor(() => controller.runtime.state === 'ready' && controller.pm.pid !== pidBefore, { label: 'ready after manual reconnect', timeoutMs: 60_000 })
      const pidAfter = controller.pm.pid
      await sleep(1_500)
      if (controller.pm.pid !== pidAfter) throw new Error('runtime restarted again after the manual reconnect (restart loop)')
      if (exits.includes('crash')) throw new Error(`unexpected crash exits: ${exits.join(',')}`)
      if (controller.tabs.get(tabId).status !== TAB_STATUS.IDLE) throw new Error(`tab not resumed after manual reconnect: ${controller.tabs.get(tabId).status}`)
      if (controller.runtime.banner?.text?.startsWith('Runtime exited')) throw new Error('stale "runtime exited" banner after manual reconnect')
      return { exits, pid: controller.pm.pid, attempt: controller.runtime.attempt }
    })

    await step('openDiff → Accept → FILE_SAVED → file on disk has the proposal, change recorded', async () => {
      const marker = `smoke-accept-${Date.now()}`
      const { review, turn, fromIndex } = await proposeAndWait(marker)
      if (!review) { await turn; throw new Error(`agent did not call openDiff; tools=${titlesOf(tabId)}`) }
      await waitFor(() => diffTabFor(review), { label: 'native diff tab', timeoutMs: 15_000 })
      await waitFor(() => vscode.window.activeTextEditor?.document.uri.toString() === review.modified, { label: 'diff editor active', timeoutMs: 5_000 }).catch(() => {})
      const viaCommand = await vscode.commands.executeCommand('dshAcp.diff.accept')
      if (!viaCommand) await controller.diffReview.accept(vscode.Uri.parse(review.modified))
      await turn
      await waitFor(() => lastStop(tabId), { label: 'accept turn to finish' })
      const onDisk = await readReadme()
      const tool = toolsSince(tabId, fromIndex).find((t) => /openDiff/i.test(t.title))
      if (!onDisk.includes(marker)) throw new Error('file on disk does not contain the accepted proposal')
      if (!tool || !tool.output.join('').includes('FILE_SAVED')) throw new Error(`tool output lacks FILE_SAVED: ${tool?.output.join('')}`)
      if (!controller.accepted.has(review.newAbs)) throw new Error('accepted change was not recorded')
      if (diffTabFor(review)) throw new Error('diff tab still open after accept')
      return { tabName: review.tabName, viaCommand, toolTitle: tool.title, accepted: [...controller.accepted] }
    })

    await step('slow decision: openDiff returns DIFF_PENDING before DSH\'s 60 s limit, getDiffResult then picks up FILE_SAVED', async () => {
      const marker = `smoke-pending-${Date.now()}`
      const previous = controller.diffReview.pendingAfterMs
      controller.diffReview.pendingAfterMs = 800
      try {
        const { review, turn, fromIndex } = await proposeAndWait(marker)
        if (!review) { await turn; throw new Error(`agent did not call openDiff; tools=${titlesOf(tabId)}`) }
        // The agent should see DIFF_PENDING and call getDiffResult (blocking). Accept while it waits.
        await waitFor(() => toolsSince(tabId, fromIndex).some((t) => /getDiffResult/i.test(t.title)) || lastStop(tabId), { label: 'agent to poll getDiffResult', timeoutMs: 60_000 })
        const polling = toolsSince(tabId, fromIndex).find((t) => /getDiffResult/i.test(t.title))
        const openSoFar = toolsSince(tabId, fromIndex).find((t) => /openDiff/i.test(t.title))
        if (!polling) throw new Error(`agent did not call getDiffResult after DIFF_PENDING; openDiff output=${openSoFar?.output.join('')}; tools=${titlesOf(tabId)}`)
        const viaCommand = await vscode.commands.executeCommand('dshAcp.diff.accept')
        if (!viaCommand) await controller.diffReview.accept(vscode.Uri.parse(review.modified))
        await turn
        await waitFor(() => lastStop(tabId), { label: 'pending turn to finish' })
        // Re-read the cards: store updates are immutable, so the pre-accept snapshot is stale.
        const open = toolsSince(tabId, fromIndex).find((t) => /openDiff/i.test(t.title))
        const finalPoll = toolsSince(tabId, fromIndex).filter((t) => /getDiffResult/i.test(t.title)).at(-1)
        if (!open?.output.join('').includes('DIFF_PENDING')) throw new Error(`openDiff did not report DIFF_PENDING: ${open?.output.join('')}`)
        if (!finalPoll?.output.join('').includes('FILE_SAVED')) throw new Error(`getDiffResult did not report FILE_SAVED: ${finalPoll?.output.join('')} (calls: ${toolsSince(tabId, fromIndex).filter((t) => /getDiffResult/i.test(t.title)).length})`)
        const onDisk = await readReadme()
        if (!onDisk.includes(marker)) throw new Error('accepted pending proposal was not written')
        return { openOut: open.output.join(''), resultOut: finalPoll.output.join(''), getDiffResultCalls: toolsSince(tabId, fromIndex).filter((t) => /getDiffResult/i.test(t.title)).length }
      } finally { controller.diffReview.pendingAfterMs = previous }
    })

    await step('openDiff → Reject → DIFF_REJECTED → file unchanged', async () => {
      const marker = `smoke-reject-${Date.now()}`
      const { review, turn, fromIndex } = await proposeAndWait(marker)
      if (!review) { await turn; throw new Error(`agent did not call openDiff; tools=${titlesOf(tabId)}`) }
      const viaCommand = await vscode.commands.executeCommand('dshAcp.diff.reject')
      if (!viaCommand) await controller.diffReview.reject(vscode.Uri.parse(review.modified))
      await turn
      await waitFor(() => lastStop(tabId), { label: 'reject turn to finish' })
      const onDisk = await readReadme()
      const tool = toolsSince(tabId, fromIndex).find((t) => /openDiff/i.test(t.title))
      if (onDisk.includes(marker)) throw new Error('a REJECTED proposal was written to disk')
      if (!tool || !tool.output.join('').includes('DIFF_REJECTED')) throw new Error(`tool output lacks DIFF_REJECTED: ${tool?.output.join('')}`)
      return { viaCommand, toolTitle: tool.title }
    })

    await step('openDiff → user closes the tab directly → DIFF_REJECTED, nothing written', async () => {
      const marker = `smoke-close-${Date.now()}`
      const { review, turn, fromIndex } = await proposeAndWait(marker)
      if (!review) { await turn; throw new Error(`agent did not call openDiff; tools=${titlesOf(tabId)}`) }
      const tab = diffTabFor(review)
      if (!tab) throw new Error('no diff tab to close')
      await vscode.window.tabGroups.close(tab)
      await turn
      await waitFor(() => lastStop(tabId), { label: 'close-tab turn to finish' })
      const onDisk = await readReadme()
      const tool = toolsSince(tabId, fromIndex).find((t) => /openDiff/i.test(t.title))
      if (onDisk.includes(marker)) throw new Error('closing the tab wrote the proposal')
      if (!tool || !tool.output.join('').includes('DIFF_REJECTED')) throw new Error(`tool output lacks DIFF_REJECTED: ${tool?.output.join('')}`)
      return { toolTitle: tool.title }
    })

    await step('getOpenEditors lists README; openFile opens README.md at line 3 (agent answer → editor)', async () => {
      await vscode.window.showTextDocument(readme, { preview: false })
      const fromIndex = controller.tabs.get(tabId).items.length
      await controller.sendPrompt(tabId, '依次调用 vscode MCP 的两个工具：先 getOpenEditors（无参数），再 openFile（uri 填 README.md，line 填 3）。然后把两个工具返回的文本分别原样告诉我。')
      await waitFor(() => lastStop(tabId), { label: 'editors/open turn to finish' })
      const tools = toolsSince(tabId, fromIndex)
      const editors = tools.find((t) => /getOpenEditors/i.test(t.title))
      const opened = tools.find((t) => /openFile/i.test(t.title))
      if (!editors || !editors.output.join('').includes('README.md')) throw new Error(`getOpenEditors did not list README.md: ${editors?.output.join('')}`)
      if (!opened || !opened.output.join('').includes('OPENED README.md:3')) throw new Error(`openFile result unexpected: ${opened?.output.join('')}`)
      const active = vscode.window.activeTextEditor
      if (!active || !active.document.uri.fsPath.endsWith('README.md')) throw new Error(`active editor is not README.md: ${active?.document.uri.fsPath}`)
      if (active.selection.active.line !== 2) throw new Error(`cursor not at line 3: ${active.selection.active.line + 1}`)
      return { editorsOut: editors.output.join('').slice(0, 80), openOut: opened.output.join(''), cursorLine: active.selection.active.line + 1 }
    })

    await step('selection attachment (D-11): the prompt sent to ACP carries <ide_selection> with the exact selected text', async () => {
      const editor = await vscode.window.showTextDocument(readme)
      const sel = new vscode.Selection(0, 0, 1, 0)
      editor.selection = sel
      const expected = editor.document.getText(sel)
      const captured = []
      const original = controller.acp.prompt.bind(controller.acp)
      controller.acp.prompt = async (p) => { captured.push(p.text); return original(p) }
      try {
        await controller.sendPrompt(tabId, '只回复 ok')
        await waitFor(() => lastStop(tabId), { label: 'attachment turn' })
      } finally { controller.acp.prompt = original }
      const sent = captured[0] ?? ''
      const header = '<ide_selection path="README.md" startLine="1" endLine="2" startColumn="1">'
      if (!sent.includes(header)) throw new Error(`no ide_selection header in prompt: ${JSON.stringify(sent.slice(0, 200))}`)
      if (!sent.includes(expected)) throw new Error('selected text does not match the editor selection')
      if (!sent.includes('<ide_opened_file path="README.md" line="2"')) throw new Error('ide_opened_file missing')
      return { attached: sent.slice(sent.indexOf('<ide_selection')).slice(0, 140) }
    })

    await step('auto permission mode: NO approval card and NO banner — live switch, a runtime restart, and another warning survives while auto is on — then restored', async () => {
      const cfg = vscode.workspace.getConfiguration('dshAcp')
      // `?.text` is undefined when there is no banner; normalise so "no banner" compares equal on both sides.
      const bannerText = () => controller.runtime.banner?.text ?? null
      const pinBefore = cfg.get('pinVersion')
      const restart = async (label) => {
        await controller.stop()
        await controller.start()
        await waitFor(() => controller.runtime.state === RUNTIME_STATE.READY, { label, timeoutMs: 90_000 })
        await waitFor(() => controller.tabs.get(tabId)?.status === TAB_STATUS.IDLE, { label: `${label}: tab resumed`, timeoutMs: 30_000 })
      }
      await cfg.update('permissionMode', 'auto', vscode.ConfigurationTarget.Global)
      try {
        const bannerBefore = bannerText()
        await waitFor(() => controller.policy.mode === 'auto', { label: 'auto mode', timeoutMs: 10_000 })
        // Feedback: the "Auto-approve is ON…" banner is gone; the ⚡ chip's warning colour is the only signal.
        if (bannerText() !== bannerBefore) throw new Error(`switching to auto must not touch the banner: ${bannerBefore} → ${bannerText()}`)
        let cardSeen = false
        const watch = setInterval(() => { if (controller.tabs.get(tabId).permissions.length) cardSeen = true }, 25)
        const target = `${workspaceFs}/../dsh-acp-smoke-auto-${Date.now()}.txt`
        try {
          await controller.sendPrompt(tabId, `用 bash 执行 \`echo auto > ${target}\`，然后 cat 出来，最后删除它。`)
          await waitFor(() => lastStop(tabId), { label: 'auto-mode turn', timeoutMs: 180_000 })
        } finally { clearInterval(watch) }
        const tab = controller.tabs.get(tabId)
        if (tab.status !== TAB_STATUS.IDLE) throw new Error(`turn ended in ${tab.status}: ${tab.error}`)
        if (cardSeen) throw new Error('a permission card was shown in auto mode')
        const lastStopReason = tab.lastStopReason
        // The other banner source was #initialize: a runtime (re)started while auto is on must not raise one either.
        await restart('restart in auto mode')
        if (bannerText() !== bannerBefore) throw new Error(`a runtime started in auto mode must not change the banner: ${bannerBefore} → ${bannerText()}`)
        // A warning that belongs there (pin above the running version) must survive auto: neither replaced nor prefixed.
        await cfg.update('pinVersion', '9.9.9', vscode.ConfigurationTarget.Global)
        await restart('restart with a pin notice')
        const pinned = bannerText()
        if (!pinned || !pinned.includes('9.9.9') || /auto-approve/i.test(pinned)) throw new Error(`auto must not replace or prefix another warning: ${pinned}`)
        await cfg.update('permissionMode', 'ask', vscode.ConfigurationTarget.Global)
        await waitFor(() => controller.policy.mode === 'ask', { label: 'back to ask with the pin notice up', timeoutMs: 10_000 })
        if (bannerText() !== pinned) throw new Error(`leaving auto must not clear another warning: ${pinned} → ${bannerText()}`)
        await cfg.update('permissionMode', 'auto', vscode.ConfigurationTarget.Global)
        await waitFor(() => controller.policy.mode === 'auto', { label: 'auto again with the pin notice up', timeoutMs: 10_000 })
        if (bannerText() !== pinned) throw new Error(`entering auto must not replace another warning: ${pinned} → ${bannerText()}`)
        // Leave the suite as found: mode and pin back, the stale pin notice gone with the next start.
        await cfg.update('permissionMode', 'ask', vscode.ConfigurationTarget.Global)
        await waitFor(() => controller.policy.mode === 'ask', { label: 'back to ask for good', timeoutMs: 10_000 })
        await cfg.update('pinVersion', pinBefore, vscode.ConfigurationTarget.Global)
        await restart('restore')
        if (bannerText() !== bannerBefore) throw new Error(`restoring the pin should bring the banner back to ${bannerBefore}: ${bannerText()}`)
        return { bannerBefore, bannerAfterRestart: bannerBefore, pinnedBanner: pinned.slice(0, 80), lastStopReason }
      } finally {
        await cfg.update('pinVersion', pinBefore, vscode.ConfigurationTarget.Global)
        await cfg.update('permissionMode', 'ask', vscode.ConfigurationTarget.Global)
      }
    })

    await step('startup: a webview that says ready gets the open editor as activeFile even though no editor event ever fired (feedback: 刚打开时当前文件没进会话框)', async () => {
      const readme = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'README.md')
      await vscode.window.showTextDocument(readme)
      const fake = fakeBridge()
      controller.bridges.add(fake)
      try {
        // Reproduce the first-open condition: the controller was constructed after VS Code restored the
        // editor, so it has never seen an editor event and still holds `activeFile = null`.
        controller.activeFile = null
        await controller.handleWebviewMessage(fake, { type: 'ready' })
        const snap = fake.posted.find((m) => m.type === 'snapshot')
        const live = fake.posted.find((m) => m.type === 'activeFile')
        if (!snap) throw new Error('ready was not answered with a snapshot')
        if (!snap.settings.activeFile || !/README\.md$/.test(snap.settings.activeFile.path)) throw new Error(`snapshot.settings.activeFile is not the open editor: ${JSON.stringify(snap.settings.activeFile)}`)
        if (!live || live.activeFile?.path !== snap.settings.activeFile.path) throw new Error(`no live activeFile push alongside the snapshot: ${JSON.stringify(live)}`)
        if (snap.settings.imagePrompts !== false) throw new Error(`the acp profile must report imagePrompts=false: ${snap.settings.imagePrompts}`)
        if (snap.settings.permissionMode !== 'ask') throw new Error(`snapshot.permissionMode should be ask: ${snap.settings.permissionMode}`)
        return { activeFile: snap.settings.activeFile, imagePrompts: snap.settings.imagePrompts, permissionMode: snap.settings.permissionMode }
      } finally { controller.bridges.delete(fake) }
    })

    await step('permission picker: setPermissionMode persists dshAcp.permissionMode, policy follows, the banner is left alone, snapshot echoes it, junk is ignored', async () => {
      const fake = fakeBridge()
      controller.bridges.add(fake)
      const cfg = vscode.workspace.getConfiguration('dshAcp')
      try {
        const before = controller.policy.mode
        const bannerText = () => controller.runtime.banner?.text ?? null // normalised: "no banner" is null, never undefined
        const bannerBefore = bannerText()
        await controller.handleWebviewMessage(fake, { type: 'setPermissionMode', mode: 'allowSameKind' })
        await waitFor(() => controller.policy.mode === 'allowSameKind', { label: 'policy allowSameKind', timeoutMs: 10_000 })
        // A WorkspaceConfiguration is a snapshot of when it was obtained — read back through a fresh one.
        const written = vscode.workspace.getConfiguration('dshAcp').get('permissionMode')
        if (written !== 'allowSameKind') throw new Error(`setting not written: ${written}`)
        const echoed = fake.posted.filter((m) => m.type === 'snapshot').at(-1)
        if (echoed?.settings?.permissionMode !== 'allowSameKind') throw new Error(`snapshot did not echo the mode: ${JSON.stringify(echoed?.settings?.permissionMode)}`)
        if (bannerText() !== bannerBefore) throw new Error(`allowSameKind must not touch the banner: ${bannerText()}`)
        await controller.handleWebviewMessage(fake, { type: 'setPermissionMode', mode: 'auto' })
        await waitFor(() => controller.policy.mode === 'auto', { label: 'policy auto', timeoutMs: 10_000 })
        if (bannerText() !== bannerBefore) throw new Error(`auto must not raise or replace a banner (the ⚡ chip is the signal): ${bannerText()}`)
        await controller.handleWebviewMessage(fake, { type: 'setPermissionMode', mode: 'ask' })
        await waitFor(() => controller.policy.mode === 'ask', { label: 'back to ask', timeoutMs: 10_000 })
        if (bannerText() !== bannerBefore) throw new Error(`leaving auto must not touch the banner: ${bannerText()}`)
        // handleWebviewMessage is a fire-and-forget dispatcher; the public method carries the return contract.
        const accepted = await controller.setPermissionMode('nonsense')
        if (accepted !== false || controller.policy.mode !== 'ask') throw new Error(`an unknown mode must be ignored: ${accepted} ${controller.policy.mode}`)
        return { before, setting: written, final: controller.policy.mode, banner: bannerBefore }
      } finally { controller.bridges.delete(fake); await cfg.update('permissionMode', 'ask', vscode.ConfigurationTarget.Global) }
    })

    await step('images on a runtime without image input (acp profile): refused before any ACP call — toast, tab untouched; invalid images the same way', async () => {
      if (controller.acp.features.prompt.image !== false) throw new Error(`expected image:false on the acp profile, got ${JSON.stringify(controller.acp.features.prompt)}`)
      const fake = fakeBridge()
      controller.bridges.add(fake)
      const original = controller.acp.prompt.bind(controller.acp.prompt)
      const calls = []
      controller.acp.prompt = async (p) => { calls.push(p); return original(p) }
      try {
        const before = controller.tabs.get(tabId).items.length
        await controller.sendPrompt(tabId, 'what is in this picture?', [{ name: 'red.png', mimeType: 'image/png', data: RED_PNG.toString('base64') }])
        await controller.sendPrompt(tabId, 'bad type', [{ name: 'x.svg', mimeType: 'image/svg+xml', data: RED_PNG.toString('base64') }])
        await controller.sendPrompt(tabId, 'too many', Array.from({ length: 21 }, (_, i) => ({ name: `p${i}.png`, mimeType: 'image/png', data: RED_PNG.toString('base64') })))
        await sleep(100)
        if (calls.length) throw new Error(`the runtime was called ${calls.length}x despite image:false`)
        const tab = controller.tabs.get(tabId)
        if (tab.inFlight || tab.items.length !== before) throw new Error(`the tab changed: inFlight=${tab.inFlight}, items ${before} → ${tab.items.length}`)
        const toasts = fake.posted.filter((m) => m.type === 'toast').map((m) => `${m.level}: ${m.text}`)
        if (toasts.length !== 3) throw new Error(`expected 3 toasts, got ${JSON.stringify(toasts)}`)
        if (!/does not accept images/.test(toasts[0])) throw new Error(`first toast should explain the runtime: ${toasts[0]}`)
        if (!/not a PNG/.test(toasts[1])) throw new Error(`second toast should name the type: ${toasts[1]}`)
        if (!/at most 20/.test(toasts[2])) throw new Error(`third toast should name the count: ${toasts[2]}`)
        return { acpCalls: calls.length, toasts }
      } finally { controller.acp.prompt = original; controller.bridges.delete(fake) }
    })

    await step('picked files ("添加文件…"): small text is inlined as <ide_opened_file>, big/binary travel by path, the active file is not duplicated; outside/too-many/missing are refused before any ACP call', async () => {
      const fake = fakeBridge()
      controller.bridges.add(fake)
      const original = controller.acp.prompt.bind(controller.acp.prompt)
      const calls = []
      controller.acp.prompt = async (p) => { calls.push(p); return original(p) }
      const root = vscode.workspace.workspaceFolders[0].uri.fsPath
      const big = join(root, 'picked-big.txt'), bin = join(root, 'picked-bin.bin')
      writeFileSync(big, 'line\n'.repeat(9_000)) // > 32 KB → path only
      writeFileSync(bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01])) // NUL → binary → path only
      try {
        await vscode.window.showTextDocument(vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'README.md')) // active file = README.md
        const before = controller.tabs.get(tabId).items.length
        await controller.sendPrompt(tabId, 'x', [], Array.from({ length: 21 }, (_, i) => ({ path: `f${i}.txt` })))
        await controller.sendPrompt(tabId, 'x', [], [{ path: '../outside.txt' }])
        await controller.sendPrompt(tabId, 'x', [], [{ path: '/etc/hosts' }])
        await controller.sendPrompt(tabId, 'x', [], [{ path: 'does-not-exist.txt' }])
        await sleep(100)
        if (calls.length) throw new Error(`ACP was called ${calls.length}x for refused files`)
        const refused = fake.posted.filter((m) => m.type === 'toast').map((m) => m.text)
        if (refused.length !== 4) throw new Error(`expected 4 refusals, got ${JSON.stringify(refused)}`)
        if (!/at most 20 files/.test(refused[0]) || !/outside the workspace/.test(refused[1]) || !/outside the workspace/.test(refused[2]) || !/Could not read/.test(refused[3])) throw new Error(`unexpected refusals: ${JSON.stringify(refused)}`)
        if (controller.tabs.get(tabId).items.length !== before) throw new Error('refused files still changed the tab')
        await controller.sendPrompt(tabId, 'look at these files and reply ok', [], [{ path: 'README.md' }, { path: 'package.json' }, { path: 'picked-big.txt' }, { path: 'picked-bin.bin' }])
        await waitFor(() => !controller.tabs.get(tabId).inFlight, { label: 'picked-files turn', timeoutMs: 120_000 })
        const tab = controller.tabs.get(tabId)
        if (tab.status !== TAB_STATUS.IDLE) throw new Error(`turn ended in ${tab.status}: ${tab.error}`)
        const sent = calls[0]?.text ?? ''
        const blocks = sent.match(/<ide_opened_file path="[^"]+"( line="\d+")?/g) ?? []
        if (blocks.filter((b) => /README\.md/.test(b)).length !== 1) throw new Error(`README.md must appear exactly once (deduped with the active file): ${JSON.stringify(blocks)}; calls=${calls.length}; sent=${JSON.stringify(sent.slice(0, 400))}; attach=${controller.tabs.get(tabId).attachActiveFile}; active=${controller.activeFile?.path}; toasts=${JSON.stringify(fake.posted.filter((m) => m.type === 'toast').length)}`)
        if (!/<ide_opened_file path="package\.json">\n\{\n\s*"name": "dsh-vscode-acp-probe"/.test(sent)) throw new Error(`package.json not inlined: ${JSON.stringify(sent.slice(0, 400))}`)
        if (!/<ide_opened_file path="picked-big\.txt" \/>/.test(sent) || /<ide_opened_file path="picked-big\.txt">/.test(sent)) throw new Error('the >32 KB file must travel by path only')
        if (!/<ide_opened_file path="picked-bin\.bin" \/>/.test(sent) || /<ide_opened_file path="picked-bin\.bin">/.test(sent)) throw new Error('the binary file must travel by path only')
        const user = tab.items.filter((i) => i.kind === 'user').at(-1)
        const markers = (user.attachments ?? []).map((a) => `${a.kind}:${a.path}`)
        for (const p of ['README.md', 'package.json', 'picked-big.txt', 'picked-bin.bin']) if (!markers.includes(`file:${p}`)) throw new Error(`bubble markers missing ${p}: ${JSON.stringify(markers)}`)
        return { blocks, markers, refused }
      } finally { controller.acp.prompt = original; controller.bridges.delete(fake); rmSync(big, { force: true }); rmSync(bin, { force: true }) }
    })

    await step('/compact without the companion plugin (acp profile): refused with an explaining toast, nothing sent, tab untouched', async () => {
      if (controller.bridge?.connected) throw new Error('expected no companion on the acp profile')
      const fake = fakeBridge()
      controller.bridges.add(fake)
      try {
        const before = controller.tabs.get(tabId).notice
        const ok = await controller.compact(tabId)
        await sleep(50)
        const toasts = fake.posted.filter((m) => m.type === 'toast').map((m) => m.text)
        if (ok !== false || toasts.length !== 1 || !/companion plugin/.test(toasts[0])) throw new Error(`expected one refusal toast, got ${JSON.stringify(toasts)}`)
        if (controller.tabs.get(tabId).notice !== before || controller.compacting.size !== 0) throw new Error('a refused compact must leave the tab alone')
        return { toasts }
      } finally { controller.bridges.delete(fake) }
    })

    await step('Review Session Changes opens a read-only diff document listing the accepted files', async () => {
      const doc = await controller.reviewChanges()
      if (!doc || doc.languageId !== 'diff') throw new Error(`expected a diff document, got ${doc?.languageId}`)
      const text = doc.getText()
      if (!text.startsWith('# DSH session changes')) throw new Error('missing review header')
      if (!text.includes('spike/workspace/README.md')) throw new Error('accepted README not listed')
      if (!vscode.window.visibleTextEditors.some((e) => e.document === doc)) throw new Error('review document not shown')
      return { language: doc.languageId, lines: text.split('\n').length, head: text.split('\n').slice(0, 3).join(' | ') }
    })

    await step('deep link vscode://…/open?prompt= creates a tab and sends the prompt', async () => {
      const before = controller.registry.list().length
      const uri = vscode.Uri.parse('vscode://richarddou.dsh-vscode-acp/open?prompt=' + encodeURIComponent('只回复两个字母：ok'))
      const handled = await controller.handleDeepLink(uri)
      if (!handled) throw new Error('deep link not handled')
      const tabId2 = controller.registry.activeTabId
      if (controller.registry.list().length !== before + 1) throw new Error('no new tab for the deep link')
      await waitFor(() => controller.tabs.get(tabId2).inFlight === false && controller.tabs.get(tabId2).items.some((i) => i.kind === 'assistant'), { label: 'deep-link turn', timeoutMs: 120_000 })
      const tab2 = controller.tabs.get(tabId2)
      if (tab2.status !== TAB_STATUS.IDLE) throw new Error(`deep-link turn ended in ${tab2.status}: ${tab2.error}`)
      if (!controller.handleDeepLink(vscode.Uri.parse('vscode://richarddou.dsh-vscode-acp/other'))) throw new Error('unknown path should return false, not throw')
      return { tabId: tabId2, reply: tab2.items.filter((i) => i.kind === 'assistant').at(-1).text.slice(0, 40) }
    })

    await step('host restart (old controller.stop() → fresh Controller over the same storage): same MCP url/token, session resumed, getDiagnostics works (D-8)', async () => {
      // `vscode.Extension` has no deactivate(); simulate what the host does on "Restart Extension Host":
      // deactivate() → controller.stop(); activate() → new Controller(context.secrets/workspaceState/globalState).start().
      const { Controller } = await import('../../src/controller.js')
      const urlBefore = controller.mcp.url
      const sid = controller.tabs.get(tabId).sessionId
      await controller.stop()
      const c2 = new Controller({ log: exports.log, secrets: exports.context.secrets, workspaceState: exports.context.workspaceState, globalState: exports.context.globalState })
      const untap = c2.log.tap((line) => logLines.push(line))
      try {
        await c2.start()
        await waitFor(() => c2.runtime.state === 'ready', { label: 'new controller ready', timeoutMs: 90_000 })
        if (c2.mcp.url !== urlBefore) throw new Error(`MCP url changed across host restart: ${urlBefore} → ${c2.mcp.url}${c2.mcp.fellBack ? ' (port fallback)' : ''}`)
        const restored = c2.registry.bySession(sid)
        if (!restored) throw new Error('session tab was not restored from workspaceState')
        await waitFor(() => c2.tabs.get(restored.tabId)?.status === 'idle', { label: 'restored tab resumed', timeoutMs: 30_000 })
        const from = c2.tabs.get(restored.tabId).items.length
        await c2.sendPrompt(restored.tabId, '调用 vscode MCP 的 getDiagnostics 工具（不传参数），把返回文本原样告诉我。')
        await waitFor(() => c2.tabs.get(restored.tabId).inFlight === false, { label: 'post-restart turn', timeoutMs: 120_000 })
        const tab2 = c2.tabs.get(restored.tabId)
        const tool = tab2.items.slice(from).filter((i) => i.kind === 'tool').find((t) => /getDiagnostics/i.test(t.title))
        if (!tool) throw new Error(`getDiagnostics not callable after restart; status=${tab2.status} error=${tab2.error}`)
        if (!c2.accepted.size) throw new Error('accepted changes not restored from workspaceState')
        return { url: c2.mcp.url, resumedTabId: restored.tabId, notice: tab2.notice, toolTitle: tool.title, accepted: c2.accepted.size }
      } finally { untap(); await c2.stop() }
    })

    // ───────────────────────── Phase 3: degradation matrix ─────────────────────────
    const fakeAgentPath = vscode.Uri.joinPath(exports.context.extensionUri, 'test', 'integration', 'fake-agent.mjs').fsPath
    const cfg = vscode.workspace.getConfiguration('dshAcp')
    const restartWith = async (command, env) => {
      const previousEnv = process.env.FAKE_CAPS
      if (env) process.env.FAKE_CAPS = env; else delete process.env.FAKE_CAPS
      try {
        await cfg.update('command', command, vscode.ConfigurationTarget.Global)
        await controller.stop()
        await controller.start()
      } finally { if (previousEnv === undefined) delete process.env.FAKE_CAPS; else process.env.FAKE_CAPS = previousEnv }
    }

    await step('degradation: stock ACP v1 runtime (no session/mcp capabilities) → warning banner, resume disabled with an actionable error, chat still works', async () => {
      const boundId = controller.registry.list().find((t) => t.sessionId)?.tabId
      await restartWith(fakeAgentPath, 'stock')
      await waitFor(() => controller.runtime.state === 'ready', { label: 'fake runtime ready', timeoutMs: 60_000 })
      const f = controller.acp.features
      if (f.session.resume || f.session.list || f.session.close || f.mcp.http) throw new Error(`capabilities should all be false: ${JSON.stringify(f)}`)
      const banner = controller.runtime.banner?.text ?? ''
      if (controller.runtime.banner?.kind !== 'warn' || !/cannot resume sessions/.test(banner) || !/cannot mount HTTP MCP/.test(banner)) throw new Error(`unexpected banner: ${banner}`)
      if (controller.runtime.version !== '0.3.0-fake') throw new Error(`version not read from fake --version: ${controller.runtime.version}`)
      if (boundId) {
        const bound = controller.tabs.get(boundId)
        if (bound.status !== 'error' || !/cannot resume sessions/.test(bound.error ?? '')) throw new Error(`bound tab should carry the unresumable error, got ${bound.status}: ${bound.error}`)
      }
      const fresh = controller.newSession()
      await controller.sendPrompt(fresh, 'hello from the stock runtime')
      await waitFor(() => controller.tabs.get(fresh).inFlight === false, { label: 'stock-runtime turn', timeoutMs: 30_000 })
      const t = controller.tabs.get(fresh)
      if (t.status !== TAB_STATUS.IDLE || !t.items.some((i) => i.kind === 'tool')) throw new Error(`stock runtime turn failed: ${t.status} ${t.error}`)
      await controller.closeSession(fresh)
      return { version: controller.runtime.version, features: f, banner: banner.slice(0, 120), boundTabStatus: boundId ? controller.tabs.get(boundId).status : null }
    })

    await step('degradation: protocolVersion mismatch (runtime speaks 2) → no crash, error/warning banner, runtime not left half-initialized', async () => {
      await restartWith(fakeAgentPath, 'proto2')
      await waitFor(() => ['failed', 'ready'].includes(controller.runtime.state), { label: 'proto2 runtime settled', timeoutMs: 60_000 })
      const state = controller.runtime.state
      const banner = controller.runtime.banner
      if (!banner) throw new Error('no banner for a protocol mismatch')
      if (state === 'ready' && !/protocol 2/.test(banner.text)) throw new Error(`ready without a protocol warning: ${banner.text}`)
      if (state === 'failed' && !/initialize|protocol/i.test(banner.text)) throw new Error(`failed without an explanatory banner: ${banner.text}`)
      return { state, bannerKind: banner.kind, banner: banner.text.slice(0, 140) }
    })

    await step('restore the real runtime: full capabilities again, the bound session resumes and IDE tools work', async () => {
      await restartWith('', null)
      await waitFor(() => controller.runtime.state === 'ready', { label: 'real runtime ready', timeoutMs: 90_000 })
      if (controller.runtime.version?.startsWith('0.3.0-fake')) throw new Error('still on the fake runtime')
      const f = controller.acp.features
      if (!(f.session.resume && f.mcp.http)) throw new Error(`capabilities not restored: ${JSON.stringify(f)}`)
      const bound = controller.registry.list().find((t) => t.sessionId)
      if (!bound) throw new Error('no bound session to resume')
      await waitFor(() => controller.tabs.get(bound.tabId)?.status === 'idle', { label: 'bound session resumed', timeoutMs: 30_000 })
      const from = controller.tabs.get(bound.tabId).items.length
      await controller.sendPrompt(bound.tabId, '调用 vscode MCP 的 getDiagnostics 工具（不传参数）并原样返回结果。')
      await waitFor(() => controller.tabs.get(bound.tabId).inFlight === false, { label: 'restored turn', timeoutMs: 120_000 })
      const tool = controller.tabs.get(bound.tabId).items.slice(from).filter((i) => i.kind === 'tool').find((t) => /getDiagnostics/i.test(t.title))
      if (!tool) throw new Error('IDE tools did not come back after restoring the real runtime')
      return { version: controller.runtime.version, resumedTabId: bound.tabId, toolTitle: tool.title }
    })

    // ───────────────────────── Phase 4: companion plugin (elicitation + changes) ─────────────────────────
    // Everything runs in an ISOLATED DSH_HOME (derived profile + linked bundle); the user's profiles are untouched.
    const bundleDir = vscode.Uri.joinPath(exports.context.extensionUri, 'companion', 'dsh-vscode-bridge').fsPath
    const isolatedHome = await step('isolated DSH_HOME: derive profile "vscode" from acp and link the companion bundle', async () => {
      const home = mkdtempSync(join(dirname(process.env.DSH_SMOKE_RESULT ?? join(homedir(), '.dsh-smoke-fallback')), 'dsh-home-'))
      // Credentials live in $DSH_HOME/.credentials.yaml (mode 600) — link, never copy; nothing here writes them.
      for (const name of ['.credentials.yaml', '.env', 'llm-deepseek']) {
        const src = join(homedir(), '.dsh', name)
        if (existsSync(src)) symlinkSync(src, join(home, name))
      }
      const env = { ...process.env, DSH_HOME: home }
      delete env.FAKE_CAPS
      execFileSync('dsh', ['--profile', 'vscode', '--from-default-profile', 'acp'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      execFileSync('dsh', ['plugin', '--profile', 'vscode', 'add', bundleDir], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      const dump = execFileSync('dsh', ['--profile', 'vscode', '--dump-config'], { env, encoding: 'utf8' })
      for (const row of ['- id: tool-ask-user', '- id: dsh-vscode-bridge']) if (!dump.includes(row)) throw new Error(`${row} missing from the derived profile`)
      return { home, bundleDir }
    })

    await step('companion connects over the sidecar: profile vscode + DSH_HOME → runtime.bridge = connected', async () => {
      const previousHome = process.env.DSH_HOME
      process.env.DSH_HOME = isolatedHome.home
      try {
        await cfg.update('profile', 'vscode', vscode.ConfigurationTarget.Global)
        await controller.stop()
        await controller.start()
        await waitFor(() => controller.runtime.state === 'ready', { label: 'vscode profile ready', timeoutMs: 90_000 })
        await waitFor(() => controller.runtime.bridge === 'connected', { label: 'companion connected', timeoutMs: 30_000 })
        return { bridge: controller.runtime.bridge, url: controller.bridge.url, version: controller.runtime.version }
      } finally { if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome }
    })

    const qTab = await step('ask_user_question: the question reaches the tab as an open card, the answer flows back, the agent continues', async () => {
      const id = controller.newSession()
      const from = controller.tabs.get(id).items.length
      const turn = controller.sendPrompt(id, '请使用 ask_user_question 工具问我一个问题：question 为 "Which color do you prefer?"，options 为 Red、Green、Blue（单选，不要 timeout 参数）。拿到我的回答后，用一句话复述我选的颜色。')
      // A brand-new tab awaits session/new before the turn starts; wait for the turn to actually begin.
      await waitFor(() => controller.tabs.get(id).inFlight, { label: 'turn to start', timeoutMs: 60_000 })
      await waitFor(() => controller.tabs.get(id).questions.some((q) => q.status === 'open') || (!controller.tabs.get(id).inFlight), { label: 'question card', timeoutMs: 120_000 })
      const question = controller.tabs.get(id).questions.find((q) => q.status === 'open')
      if (!question) {
        const t = controller.tabs.get(id)
        const reply = t.items.filter((i) => i.kind === 'assistant').at(-1)?.text ?? ''
        throw new Error(`no question arrived; tools=${titlesOf(id)}; status=${t.status}; error=${t.error}; reply=${JSON.stringify(reply.slice(0, 300))}; bridge=${controller.runtime.bridge}`)
      }
      const item = question.questions[0]
      const green = (item.options ?? []).find((o) => /green/i.test(o.label))
      const selected = green ? [green.label] : [item.options[0].label]
      const delivered = controller.answerQuestion(id, question.requestId, [{ id: item.id, selected }])
      if (!delivered) throw new Error('answer was not delivered to the companion')
      await turn
      await waitFor(() => !controller.tabs.get(id).inFlight, { label: 'question turn to finish', timeoutMs: 120_000 })
      const tab = controller.tabs.get(id)
      const tool = tab.items.slice(from).filter((i) => i.kind === 'tool').find((t) => /ask_user_question/i.test(t.title))
      if (!tool) throw new Error(`no ask_user_question tool card; tools=${titlesOf(id)}`)
      if (tool.status !== 'completed' || tool.cancelled) throw new Error(`ask_user_question did not complete: ${tool.status} ${tool.output.join('')}`)
      if (tab.questions.find((q) => q.requestId === question.requestId)?.status !== 'answered') throw new Error('question not marked answered')
      const reply = tab.items.filter((i) => i.kind === 'assistant').at(-1)?.text ?? ''
      if (!/green|绿/i.test(reply)) throw new Error(`reply does not mention the chosen color: ${reply.slice(0, 200)}`)
      return { tabId: id, requestId: question.requestId, question: item.question, options: item.options?.map((o) => o.label), selected, toolStatus: tool.status, reply: reply.slice(0, 120) }
    })

    await step('changed files: a turn that writes files (bash + file tool) fills tab.changedFiles', async () => {
      const id = qTab.tabId
      const from = controller.tabs.get(id).items.length
      await controller.sendPrompt(id, '先用 bash 在当前工作区创建 smoke-bash.txt（内容 a），再用你的文件写入工具创建 smoke-tool.txt（内容 b），最后只回复 done。')
      await waitFor(() => !controller.tabs.get(id).inFlight, { label: 'file-creating turn', timeoutMs: 120_000 })
      await waitFor(() => controller.tabs.get(id).changedFiles.length > 0, { label: 'changedFiles', timeoutMs: 15_000 })
      const files = controller.tabs.get(id).changedFiles
      if (!files.some((f) => /smoke-bash\.txt/.test(f.path))) throw new Error(`bash-made file missing: ${files.map((f) => f.path).join(', ')}`)
      if (!files.some((f) => /smoke-tool\.txt/.test(f.path))) throw new Error(`tool-made file missing: ${files.map((f) => f.path).join(', ')}`)
      return { changedFiles: files.map((f) => `${f.kind ?? '?'}:${f.display}`) }
    })

    await step('/compact through the companion: the runtime compaction seam runs for this session, no model turn starts, the tab reports the outcome', async () => {
      const id = qTab.tabId
      if (controller.tabs.get(id).inFlight) throw new Error('tab still in flight before compacting')
      const sent = []
      const original = controller.bridge.compact.bind(controller.bridge.compact)
      controller.bridge.compact = (requestId, sessionId) => { sent.push({ requestId, sessionId }); return original(requestId, sessionId) }
      try {
        const ok = await controller.compact(id)
        // The summary is produced by the model (compaction-basic's summarize hook): allow a slow turn.
        try {
          await waitFor(() => /Compacted|No compactable|Compaction/i.test(controller.tabs.get(id).notice ?? ''), { label: 'compact notice', timeoutMs: 170_000 })
        } catch (error) {
          throw new Error(`${error.message}; sent=${JSON.stringify(sent)}; notice=${JSON.stringify(controller.tabs.get(id)?.notice)}; pending=${controller.compacting.size}; bridge=${controller.bridge?.connected}; status=${controller.tabs.get(id)?.status}`)
        }
        const tab = controller.tabs.get(id)
        if (sent.length !== 1 || sent[0].sessionId !== tab.sessionId) throw new Error(`compact not routed to the session: ${JSON.stringify(sent)}`)
        if (tab.inFlight || tab.status !== TAB_STATUS.IDLE) throw new Error(`compaction must not start a model turn: status=${tab.status}`)
        // A short test history may legitimately fail to shrink ("could not produce a useful summary"); every
        // other outcome (busy / changed / commit / persistence / no-agent / unavailable / timeout) is a defect.
        if (!/^(Compacted \d+ history items|No compactable history yet|Compaction could not produce a useful summary)/.test(tab.notice)) throw new Error(`unexpected outcome: ${tab.notice}`)
        // While the turn runs the request is refused locally (no bridge traffic).
        return { ok, notice: tab.notice, routed: sent.length }
      } finally { controller.bridge.compact = original }
    })

    await step('images end to end: an image-capable default route makes the runtime advertise image input and GLM names the colour of a pasted red PNG', async () => {
      // dsh-acp decides `promptCapabilities.image` at initialize from the acp row's provider/model (the
      // dsh-acp-app bundle hard-codes deepseek-v4-flash). Reuse the GLM provider block from the real
      // vscode profile (linked credentials already sit in the isolated home) and override that row.
      const realPatch = join(homedir(), '.dsh', 'profiles', 'vscode', 'cordis.patch.yml')
      const real = existsSync(realPatch) ? readFileSync(realPatch, 'utf8') : ''
      const glm = real.split(/^(?=- id: )/m).find((s) => /^- id: llm-pi-ai\b/.test(s))
      if (!glm) return { skipped: 'no `llm-pi-ai` provider block in ~/.dsh/profiles/vscode/cordis.patch.yml — image e2e not run' }
      const patchPath = join(isolatedHome.home, 'profiles', 'vscode', 'cordis.patch.yml')
      let patch = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
      if (/^\s*\[\]\s*$/m.test(patch)) patch = patch.replace(/^\s*\[\]\s*$/m, '') // the derived profile starts as a `[]` line under three comment lines; items are appended below
      patch = `${patch.replace(/\s*$/, '')}\n\n${glm.trimEnd()}\n\n# dsh-vscode-acp smoke: image-capable default route for the ACP bridge (promptCapabilities.image)\n- id: acp\n  config:\n    provider: zai-coding-cn\n    model: glm-5.4\n`
      writeFileSync(patchPath, patch)
      const env = { ...process.env, DSH_HOME: isolatedHome.home }
      const dump = execFileSync('dsh', ['--profile', 'vscode', '--dump-config'], { env, encoding: 'utf8' })
      if (!/zai-coding-cn/.test(dump) || !/glm-5\.4/.test(dump)) throw new Error('the acp override did not make it into the composed config')
      const previousHome = process.env.DSH_HOME
      process.env.DSH_HOME = isolatedHome.home
      try {
        await cfg.update('profile', 'vscode', vscode.ConfigurationTarget.Global)
        await controller.stop()
        await controller.start()
        await waitFor(() => controller.runtime.state === 'ready', { label: 'image-capable runtime ready', timeoutMs: 90_000 })
      } finally { if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome }
      if (controller.acp.features.prompt.image !== true) throw new Error(`runtime still reports image:false — profile patch not applied? ${JSON.stringify(controller.acp.features.prompt)}`)
      return imageRoundTrip(controller, { waitFor })
    })

    await step('back on the acp profile: no companion, bridge disconnected, chat still works (plain behaviour preserved)', async () => {
      await cfg.update('profile', 'acp', vscode.ConfigurationTarget.Global)
      await controller.stop()
      await controller.start()
      await waitFor(() => controller.runtime.state === 'ready', { label: 'acp profile ready', timeoutMs: 90_000 })
      const id = controller.newSession()
      await controller.sendPrompt(id, '只回复 ok')
      await waitFor(() => !controller.tabs.get(id).inFlight, { label: 'acp turn', timeoutMs: 60_000 })
      if (controller.runtime.bridge === 'connected') throw new Error('bridge should be disconnected without the companion plugin')
      return { bridge: controller.runtime.bridge, version: controller.runtime.version }
    })

    await step('deleteAllSessions empties the history index and closes every tab', async () => {
      const before = controller.index.size
      if (before < 1) throw new Error('expected at least one indexed session before clearing')
      const r = await controller.deleteAllSessions()
      if (controller.index.size !== 0 || r.deleted < 1) throw new Error(`index not emptied: ${controller.index.size} left, deleted ${r.deleted}`)
      if ([...controller.tabs.values()].some((t) => t.sessionId)) throw new Error('tabs with sessions remain after clearing')
      return { before, deleted: r.deleted, files: r.files }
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
