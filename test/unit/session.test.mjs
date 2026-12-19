import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  createTab, setUserMessage, applyUpdate, addPermission, resolvePermission, endTurn, failTurn, setDisconnected,
  setSession, setConfig, flattenConfigOptions, toolTitleOf, DEFAULT_TITLE,
  addQuestion, resolveQuestion, expireQuestion, setChangedFiles, setPendingConfig, clearPendingConfig, setAttachActiveFile,
} from '../../src/session/store.js'
import { PermissionPolicy } from '../../src/session/permission.js'
import { SessionRegistry } from '../../src/session/registry.js'
import { TAB_STATUS, PERMISSION_MODE } from '../../src/shared/protocol.js'

const full = JSON.parse(readFileSync(new URL('../../spike/fixtures/acp-probe-full-0.3.0-rc.4.json', import.meta.url), 'utf8'))
const realConfigOptions = full.session.configOptions

// Exact rc.4 wire shapes (from spike/fixtures/raw/full-*.ndjson), with ids made deterministic.
const msg = (messageId, text) => ({ sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } })
const thought = (messageId, text) => ({ sessionId: 's', update: { sessionUpdate: 'agent_thought_chunk', messageId, content: { type: 'text', text } } })
const toolCall = (toolCallId, title, rawInput) => ({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId, title, kind: 'other', status: 'in_progress', rawInput } })
const toolUpdate = (toolCallId, status, text) => ({ sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId, status, content: [{ type: 'content', content: { type: 'text', text } }] } })
const usage = (used, size = 1000000) => ({ sessionId: 's', update: { sessionUpdate: 'usage_update', used, size } })

test('setUserMessage appends a bubble, flips to streaming and derives the title once (D-16)', () => {
  let tab = createTab({ tabId: 'T1', cwd: '/w' })
  tab = setUserMessage(tab, '  Summarize   package.json ', [{ kind: 'selection', path: 'package.json', lines: 3 }])
  assert.equal(tab.items.length, 1)
  assert.equal(tab.items[0].kind, 'user')
  assert.equal(tab.items[0].text, 'Summarize   package.json')
  assert.deepEqual(tab.items[0].attachments, [{ path: 'package.json', lines: 3, kind: 'selection' }], 'Claude Code style attachment marker on the bubble')
  assert.equal(tab.status, TAB_STATUS.STREAMING)
  assert.equal(tab.inFlight, true)
  assert.equal(tab.title, 'Summarize package.json')
  tab = setUserMessage(tab, 'second question')
  assert.equal(tab.title, 'Summarize package.json', 'title is not re-derived')
  assert.equal(setUserMessage(tab, '   '), tab, 'blank text is a no-op')
})

test('chunks with the same messageId concatenate; a new messageId closes the previous partial item', () => {
  let tab = createTab({ tabId: 'T', cwd: '/w' })
  tab = applyUpdate(tab, thought('th1', 'Let me '))
  tab = applyUpdate(tab, thought('th1', 'think.'))
  assert.equal(tab.items.length, 1)
  assert.equal(tab.items[0].text, 'Let me think.')
  assert.equal(tab.items[0].partial, true)
  tab = applyUpdate(tab, msg('m1', 'Answer part 1. '))
  assert.equal(tab.items[0].partial, false, 'thought closed when the message starts')
  tab = applyUpdate(tab, msg('m1', 'part 2.'))
  assert.equal(tab.items[1].text, 'Answer part 1. part 2.')
  tab = applyUpdate(tab, msg('m2', 'Second message.'))
  assert.equal(tab.items.length, 3)
  assert.equal(tab.items[1].partial, false)
  assert.equal(tab.items[2].messageId, 'm2')
})

test('tool cards: input is pretty JSON, output grows per update, cancelled flag from "tool call aborted" (D-15)', () => {
  let tab = createTab({ tabId: 'T', cwd: '/w' })
  tab = applyUpdate(tab, toolCall('c1', 'read', { file_path: 'package.json' }))
  assert.equal(tab.items[0].kind, 'tool')
  assert.equal(tab.items[0].status, 'in_progress')
  assert.equal(tab.items[0].input, '{\n  "file_path": "package.json"\n}')
  tab = applyUpdate(tab, toolUpdate('c1', 'completed', 'line 1\n'))
  tab = applyUpdate(tab, toolUpdate('c1', 'completed', 'line 2'))
  assert.deepEqual(tab.items[0].output, ['line 1\n', 'line 2'])
  assert.equal(tab.items[0].status, 'completed')
  assert.equal(tab.items[0].cancelled, false)
  tab = applyUpdate(tab, toolCall('c2', 'bash', { command: 'sleep 30' }))
  tab = applyUpdate(tab, toolUpdate('c2', 'failed', 'Error: tool call aborted'))
  assert.equal(tab.items[1].cancelled, true)
  assert.equal(toolTitleOf(tab, 'c2'), 'bash')
  assert.equal(toolTitleOf(tab, 'nope'), null)
})

test('an update for an unknown toolCallId still produces a card (never drops data)', () => {
  let tab = createTab({ tabId: 'T', cwd: '/w' })
  tab = applyUpdate(tab, toolUpdate('ghost', 'completed', 'x'))
  assert.equal(tab.items[0].toolCallId, 'ghost')
  assert.equal(tab.items[0].title, 'ghost')
})

test('usage and unknown kinds', () => {
  let tab = createTab({ tabId: 'T', cwd: '/w' })
  tab = applyUpdate(tab, usage(7267))
  assert.deepEqual(tab.usage, { used: 7267, size: 1000000 })
  tab = applyUpdate(tab, usage(10, 2000))
  assert.deepEqual(tab.usage, { used: 10, size: 2000 })
  const same = applyUpdate(tab, { sessionId: 's', update: { sessionUpdate: 'some_future_kind', x: 1 } })
  assert.equal(same, tab, 'unknown update kinds return the same reference')
  assert.equal(applyUpdate(tab, {}), tab)
})

test('flattenConfigOptions flattens the real rc.4 model groups and names the current values', () => {
  const flat = flattenConfigOptions(realConfigOptions)
  assert.deepEqual(flat.map((o) => o.id), ['model', 'reasoning_effort'])
  const model = flat[0]
  assert.equal(model.options.length, 5)
  assert.deepEqual(model.options[0], { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash', description: null, group: 'deepseek-official', groupName: 'DeepSeek API' })
  assert.equal(model.options[2].description, 'Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.')
  let tab = setSession(createTab({ tabId: 'T', cwd: '/w' }), { sessionId: 's', configOptions: realConfigOptions })
  assert.equal(tab.sessionId, 's')
  assert.equal(tab.config.model, 'deepseek-v4-flash')
  assert.equal(tab.config.effort, 'High')
  tab = setConfig(tab, realConfigOptions.map((o) => (o.id === 'reasoning_effort' ? { ...o, currentValue: 'low' } : o)))
  assert.equal(tab.config.effort, 'Low')
  assert.equal(tab.config.model, 'deepseek-v4-flash')
  assert.deepEqual(flattenConfigOptions(undefined), [])
})

test('permission card is titled from the cached tool_call, dedupes by requestId, and restores streaming (D-6)', () => {
  let tab = createTab({ tabId: 'T', cwd: '/w' })
  tab = setUserMessage(tab, 'run it')
  tab = applyUpdate(tab, toolCall('c9', 'bash', { command: 'rm -rf /tmp/x' }))
  const params = { requestId: 42, sessionId: 's', toolCall: { toolCallId: 'c9', title: undefined, kind: undefined }, options: [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }] }
  tab = addPermission(tab, params)
  assert.equal(tab.status, TAB_STATUS.AWAITING_PERMISSION)
  assert.equal(tab.permissions.length, 1)
  assert.equal(tab.permissions[0].title, 'bash', 'title comes from the tool_call, not the empty request')
  assert.equal(tab.permissions[0].requestId, '42')
  assert.match(tab.permissions[0].input, /rm -rf/)
  tab = addPermission(tab, params)
  assert.equal(tab.permissions.length, 1, 'same requestId is not shown twice')
  tab = resolvePermission(tab, 42)
  assert.equal(tab.permissions.length, 0)
  assert.equal(tab.status, TAB_STATUS.STREAMING)
  assert.equal(resolvePermission(tab, 42), tab, 'resolving an unknown id is a no-op')
})

test('endTurn / failTurn / setDisconnected', () => {
  let tab = setUserMessage(createTab({ tabId: 'T', cwd: '/w' }), 'hi')
  tab = applyUpdate(tab, msg('m1', 'partial'))
  tab = endTurn(tab, 'cancelled')
  assert.equal(tab.status, TAB_STATUS.IDLE)
  assert.equal(tab.inFlight, false)
  assert.equal(tab.lastStopReason, 'cancelled')
  assert.equal(tab.items[1].partial, false)
  tab = failTurn(tab, 'boom')
  assert.equal(tab.status, TAB_STATUS.ERROR)
  assert.equal(tab.error, 'boom')
  tab = setUserMessage(tab, 'again')
  assert.equal(tab.error, null)
  tab = addPermission(tab, { requestId: 'r', toolCall: { toolCallId: 'zz' }, options: [] })
  tab = setDisconnected(tab)
  assert.equal(tab.status, TAB_STATUS.DISCONNECTED)
  assert.deepEqual(tab.permissions, [])
  assert.equal(tab.inFlight, false)
})

test('replaying the real rc.4 full-probe kind sequence is lossless and ends idle', () => {
  const seq = Object.values(full.updates)[0]
  let tab = setSession(createTab({ tabId: 'T', cwd: '/w' }), { sessionId: 's', configOptions: realConfigOptions })
  let n = 0
  for (const [i, u] of seq.entries()) {
    let params
    if (u.kind === 'usage_update') params = { update: { sessionUpdate: 'usage_update', used: 7267, size: 1000000 } }
    else if (u.kind === 'agent_message_chunk') params = { update: { sessionUpdate: 'agent_message_chunk', messageId: `m${i}`, content: { type: 'text', text: u.preview } } }
    else if (u.kind === 'agent_thought_chunk') params = { update: { sessionUpdate: 'agent_thought_chunk', messageId: `th${i}`, content: { type: 'text', text: u.preview } } }
    else if (u.kind === 'tool_call') params = { update: { sessionUpdate: 'tool_call', toolCallId: u.toolCallId, title: u.title, kind: u.toolKind, status: u.status, rawInput: { i } } }
    else {
      // Keep the real aborted text so the D-15 cancelled flag is exercised with recorded data.
      const text = /tool call aborted/i.test(u.contentPreview ?? '') ? 'Error: tool call aborted' : 'ok'
      params = { update: { sessionUpdate: 'tool_call_update', toolCallId: u.toolCallId, status: u.status, content: [{ type: 'content', content: { type: 'text', text } }] } }
    }
    const before = tab.items.length
    tab = applyUpdate(tab, params)
    assert.ok(tab.items.length >= before)
    n += 1
  }
  assert.equal(n, seq.length)
  assert.ok(seq.length >= 15, `expected the full probe to emit ≥15 updates, got ${seq.length}`)
  tab = endTurn(tab, 'end_turn')
  assert.equal(tab.status, TAB_STATUS.IDLE)
  const tools = tab.items.filter((it) => it.kind === 'tool')
  assert.equal(tools.length, seq.filter((u) => u.kind === 'tool_call').length)
  assert.deepEqual(tools.map((t) => t.status), ['completed', 'completed', 'failed'])
  assert.deepEqual(tools.map((t) => t.cancelled), [false, false, true], 'failed + "tool call aborted" renders as cancelled, not error (D-15)')
})

test('PermissionPolicy (ask): parks, answers once, dedupes by requestId', async () => {
  const p = new PermissionPolicy({ mode: PERMISSION_MODE.ASK })
  const opts = [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }]
  const r1 = { requestId: 'a', sessionId: 's1', title: 'bash', options: opts }
  const promise = p.decide(r1)
  assert.equal(p.decide(r1), promise, 'same requestId → same promise')
  assert.equal(p.pending.size, 1)
  assert.equal(p.answer({ requestId: 'a', optionId: 'allow-once' }), true)
  assert.deepEqual(await promise, { outcome: 'selected', optionId: 'allow-once' })
  assert.equal(p.answer({ requestId: 'a', optionId: 'reject' }), false, 'second answer is ignored')
  assert.equal(p.allowedTitles('s1').size, 0, 'ask mode without rememberKind does not learn')
})

test('PermissionPolicy: rememberKind learns the title for the session; other titles still ask', async () => {
  const p = new PermissionPolicy({ mode: PERMISSION_MODE.ASK })
  const opts = [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }]
  const first = p.decide({ requestId: 'a', sessionId: 's1', title: 'bash', options: opts })
  p.answer({ requestId: 'a', optionId: 'allow-once', rememberKind: true })
  await first
  assert.deepEqual(await p.decide({ requestId: 'b', sessionId: 's1', title: 'bash', options: opts }), { outcome: 'selected', optionId: 'allow-once' })
  assert.equal(p.decide({ requestId: 'c', sessionId: 's1', title: 'write', options: opts }) instanceof Promise, true)
  assert.equal(p.pending.size, 1)
  // Learned titles are per session: the same title in another session still asks.
  p.decide({ requestId: 'd', sessionId: 's2', title: 'bash', options: opts })
  assert.equal(p.pending.size, 2)
  assert.equal(p.allowedTitles('s2').size, 0)
  p.cancelAll()
})

test('PermissionPolicy (allowSameKind): the FIRST request still asks; every allow is then remembered; reject-only requests auto-reject; cancelAll resolves pending', async () => {
  const p = new PermissionPolicy({ mode: PERMISSION_MODE.ALLOW_SAME_KIND })
  const opts = [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }]
  const first = p.decide({ requestId: 'a', sessionId: 's1', title: 'bash', options: opts })
  assert.equal(p.pending.size, 1, 'nothing learned yet → ask')
  p.answer({ requestId: 'a', optionId: 'allow-once' })
  assert.deepEqual(await first, { outcome: 'selected', optionId: 'allow-once' })
  assert.deepEqual(await p.decide({ requestId: 'b', sessionId: 's1', title: 'bash', options: opts }), { outcome: 'selected', optionId: 'allow-once' })
  assert.deepEqual(await p.decide({ requestId: 'c', sessionId: 's1', title: 'x', options: [{ optionId: 'reject', kind: 'reject_once' }] }), { outcome: 'selected', optionId: 'reject' })
  const parked = p.decide({ requestId: 'd', sessionId: 's1', title: 'y', options: opts })
  assert.equal(p.cancelAll('s1'), 1)
  assert.deepEqual(await parked, { outcome: 'cancelled' })
  assert.equal(p.cancelAll(), 0)
})

test('SessionRegistry: open/close/active/bind/inFlight, serialize → restore round-trip, junk tolerant (D-7)', () => {
  const r = new SessionRegistry()
  r.open({ tabId: 'a', cwd: '/w' })
  r.open({ tabId: 'b', cwd: '/w2', title: 'Second' })
  assert.equal(r.activeTabId, 'b')
  r.setActive('a')
  r.bind('a', 'sess-1')
  r.setInFlight('a', true)
  const json = JSON.parse(JSON.stringify(r.serialize()))
  const r2 = new SessionRegistry()
  assert.equal(r2.restore(json), 2)
  assert.equal(r2.activeTabId, 'a')
  assert.deepEqual(r2.bySession('sess-1'), { tabId: 'a', sessionId: 'sess-1', cwd: '/w', title: 'New session', inFlight: true })
  assert.equal(r2.close('a'), true)
  assert.equal(r2.activeTabId, 'b', 'active falls back to the remaining tab')
  assert.equal(r2.close('zzz'), false)
  const r3 = new SessionRegistry()
  assert.equal(r3.restore(null), 0)
  assert.equal(r3.restore({ tabs: [{ junk: 1 }, { tabId: 'ok' }] }), 1)
  assert.equal(r3.activeTabId, 'ok')
  assert.equal(r3.setActive('missing'), false)
})

test('questions (Phase 4): add → status awaiting, resolve with the sent answer, expire keeps it visible, dedupe by requestId', () => {
  let tab = setUserMessage(createTab({ tabId: 'T', cwd: '/w' }), 'please ask me')
  const q = { requestId: 'call_1', callId: 'call_1', questions: [{ id: 'q1', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }], intent: null }
  tab = addQuestion(tab, q)
  assert.equal(tab.status, TAB_STATUS.AWAITING_PERMISSION)
  assert.equal(tab.questions.length, 1)
  assert.equal(tab.questions[0].status, 'open')
  assert.equal(addQuestion(tab, q), tab, 'same requestId twice is a no-op')
  tab = resolveQuestion(tab, 'call_1', [{ id: 'q1', selected: ['B'] }])
  assert.equal(tab.questions[0].status, 'answered')
  assert.deepEqual(tab.questions[0].answer, [{ id: 'q1', selected: ['B'] }])
  assert.equal(tab.status, TAB_STATUS.STREAMING, 'turn still in flight → back to streaming')
  tab = addQuestion(tab, { requestId: 'call_2', questions: [{ id: 'q1', question: 'Timed?' }] })
  tab = expireQuestion(tab, 'call_2')
  assert.equal(tab.questions[1].status, 'expired')
  assert.equal(expireQuestion(tab, 'nope'), tab)
  assert.equal(resolveQuestion(tab, 'call_1', []), tab, 'answering twice is a no-op')
})

test('questions: a turn ending with an open question expires it (no dangling card); disconnect too', () => {
  let tab = setUserMessage(createTab({ tabId: 'T', cwd: '/w' }), 'hi')
  tab = addQuestion(tab, { requestId: 'r1', questions: [{ id: 'q', question: '?' }] })
  tab = endTurn(tab, 'cancelled')
  assert.equal(tab.questions[0].status, 'expired')
  tab = addQuestion(tab, { requestId: 'r2', questions: [{ id: 'q', question: '?' }] })
  tab = failTurn(tab, 'boom')
  assert.equal(tab.questions[1].status, 'expired')
  tab = addQuestion(tab, { requestId: 'r3', questions: [{ id: 'q', question: '?' }] })
  tab = setDisconnected(tab)
  assert.equal(tab.questions[2].status, 'expired')
})

test('changedFiles (Phase 4): last summary wins and keeps display names', () => {
  let tab = createTab({ tabId: 'T', cwd: '/w' })
  tab = setChangedFiles(tab, { seq: 10, files: [{ path: '/w/a.ts', display: 'a.ts' }, { path: '/w/b.ts' }] })
  assert.deepEqual(tab.changedFiles, [{ path: '/w/a.ts', display: 'a.ts', kind: 'modified' }, { path: '/w/b.ts', display: '/w/b.ts', kind: 'modified' }])
  tab = setChangedFiles(tab, { seq: 11, files: [{ path: '/w/c.ts', display: 'c.ts' }] })
  assert.equal(tab.changedFiles.length, 1)
})

test('pendingConfig and attachActiveFile: choices made before the session exists are kept until cleared', () => {
  let tab = createTab({ tabId: 'T', cwd: '/w' })
  assert.deepEqual(tab.pendingConfig, {})
  assert.equal(tab.attachActiveFile, true)
  tab = setPendingConfig(tab, 'model', '["deepseek-official","deepseek-v4-pro"]')
  tab = setPendingConfig(tab, 'reasoning_effort', 'low')
  assert.deepEqual(tab.pendingConfig, { model: '["deepseek-official","deepseek-v4-pro"]', reasoning_effort: 'low' })
  tab = setSession(tab, { sessionId: 's', configOptions: realConfigOptions })
  assert.equal(tab.pendingConfig.model, '["deepseek-official","deepseek-v4-pro"]', 'setSession keeps the queued choices')
  tab = clearPendingConfig(tab)
  assert.deepEqual(tab.pendingConfig, {})
  assert.equal(clearPendingConfig(tab), tab, 'no-op when already empty')
  tab = setAttachActiveFile(tab, false)
  assert.equal(tab.attachActiveFile, false)
  tab = setUserMessage(tab, 'hi')
  assert.equal(tab.attachActiveFile, false, 'survives a new turn')
})

test('setUserMessage: an image-only message (no text) is still a turn; markers carry kind=image with the file name', () => {
  const tab = createTab({ tabId: 't-img', cwd: '/w' })
  const empty = setUserMessage(tab, '   ', [])
  assert.equal(empty, tab, 'no text and no images → unchanged')
  const withImages = setUserMessage(tab, '', [{ kind: 'image', path: 'shot.png', lines: null }])
  assert.equal(withImages.status, 'streaming')
  assert.equal(withImages.inFlight, true)
  const item = withImages.items.at(-1)
  assert.equal(item.kind, 'user')
  assert.equal(item.text, '')
  assert.deepEqual(item.attachments, [{ path: 'shot.png', lines: null, kind: 'image' }])
  assert.equal(withImages.title, createTab({ tabId: 'x', cwd: '/w' }).title, 'an image-only first message keeps the default title (nothing to derive from)')
})
