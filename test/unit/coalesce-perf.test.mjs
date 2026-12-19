import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPatchCoalescer } from '../../src/webview/coalesce.js'
import { createTab, setSession, setUserMessage, applyUpdate } from '../../src/session/store.js'
import { readFileSync } from 'node:fs'

test('PatchCoalescer collapses a burst into one post per tab per tick and reads state at flush time', () => {
  const queue = []
  const posted = []
  const c = createPatchCoalescer({ post: (id) => posted.push(id), schedule: (fn) => queue.push(fn) })
  let state = { a: createTab({ tabId: 'a', cwd: '/w' }), b: createTab({ tabId: 'b', cwd: '/w' }) }
  const update = (id, text) => { state = { ...state, [id]: setUserMessage(state[id], text) }; c.touch(id) }
  for (let i = 0; i < 500; i++) update('a', `m${i}`)
  update('b', 'once')
  assert.equal(queue.length, 1, 'one scheduled flush per tick')
  assert.equal(c.pending, 2)
  assert.equal(posted.length, 0, 'nothing posted before the tick')
  queue.shift()()
  assert.deepEqual(posted.sort(), ['a', 'b'], 'one post per dirty tab')
  assert.equal(state.a.items.length, 500, 'flush sees the latest state (500 user items)')
  assert.equal(c.pending, 0)
  assert.equal(c.scheduled, false)
})

test('PatchCoalescer reschedules after a flush and flush() posts synchronously', () => {
  const queue = []
  const posted = []
  const c = createPatchCoalescer({ post: (id) => posted.push(id), schedule: (fn) => queue.push(fn) })
  c.touch('x'); queue.shift()()
  assert.deepEqual(posted, ['x'])
  c.touch('y')
  assert.equal(queue.length, 1)
  c.flush()
  assert.deepEqual(posted, ['x', 'y'])
  assert.equal(queue.length, 1, 'the scheduled callback remains but becomes a no-op flush')
  queue.shift()()
  assert.equal(posted.length, 2, 'no duplicate post')
})

// ── long-session performance (PLAN Phase 3: "长会话 1k+ 更新的渲染") ─────────────────────────
const realConfigOptions = JSON.parse(readFileSync(new URL('../../spike/fixtures/acp-probe-full-0.3.0-rc.4.json', import.meta.url), 'utf8')).session.configOptions

test('SessionStore applies 2,000 mixed updates well under budget and keeps a consistent final state', () => {
  let tab = setSession(createTab({ tabId: 'T', cwd: '/w' }), { sessionId: 's', configOptions: realConfigOptions })
  tab = setUserMessage(tab, 'long turn')
  const t0 = performance.now()
  for (let i = 0; i < 2_000; i++) {
    const k = i % 5
    if (k === 0) tab = applyUpdate(tab, { update: { sessionUpdate: 'agent_thought_chunk', messageId: `th${i}`, content: { type: 'text', text: 'thinking '.repeat(10) } } })
    else if (k === 1) tab = applyUpdate(tab, { update: { sessionUpdate: 'tool_call', toolCallId: `c${i}`, title: 'bash', kind: 'other', status: 'in_progress', rawInput: { command: `echo ${i}` } } })
    else if (k === 2) tab = applyUpdate(tab, { update: { sessionUpdate: 'tool_call_update', toolCallId: `c${i - 1}`, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: `out ${i}\n`.repeat(5) } }] } })
    else if (k === 3) tab = applyUpdate(tab, { update: { sessionUpdate: 'agent_message_chunk', messageId: `m${i}`, content: { type: 'text', text: `chunk ${i} ` } } })
    else tab = applyUpdate(tab, { update: { sessionUpdate: 'usage_update', used: i, size: 1_000_000 } })
  }
  const ms = performance.now() - t0
  const tools = tab.items.filter((it) => it.kind === 'tool')
  assert.equal(tools.length, 400)
  assert.ok(tools.every((t) => t.status === 'completed'), 'every tool call got its update')
  assert.equal(tab.usage.used, 1_999)
  assert.equal(tab.items.filter((it) => it.kind === 'thought').length, 400)
  assert.ok(tab.items.length > 1_000, `expected 1k+ items, got ${tab.items.length}`)
  assert.ok(ms < 400, `2,000 updates took ${ms.toFixed(0)}ms (budget 400ms)`)
})
