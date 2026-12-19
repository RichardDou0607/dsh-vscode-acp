import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { ProcessManager } from '../../src/runtime/process.js'
import { AcpClient } from '../../src/acp/client.js'
import { createLogger } from '../../src/log.js'
import { ERROR_KIND } from '../../src/acp/errors.js'

const fakeAgent = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url))
/** 1x1 transparent PNG, canonical base64 (what the composer hands over for a pasted image). */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const quiet = () => createLogger({ sink: () => {}, trace: false })
const until = (em, event, ms = 10_000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms)
  em.once(event, (p) => { clearTimeout(t); resolve(p) })
})
/** Poll a predicate every 5 ms (no fixed sleeps). */
const waitFor = (predicate, ms = 10_000) => new Promise((resolve, reject) => {
  const t0 = Date.now()
  const tick = () => { if (predicate()) resolve(); else if (Date.now() - t0 > ms) reject(new Error('waitFor timeout')); else setTimeout(tick, 5) }
  tick()
})

/** Spin up ProcessManager + AcpClient against the fake agent and initialize. */
async function boot(env = {}) {
  const pm = new ProcessManager({ command: { path: process.execPath, args: [fakeAgent] }, cwd: fileURLToPath(new URL('.', import.meta.url)), log: quiet(), env: { ...process.env, ...env }, backoffMs: [50], eofGraceMs: 2_000 })
  const acp = new AcpClient({ log: quiet() })
  const updates = []
  acp.onUpdate = (p) => updates.push(p)
  pm.on('stream', ({ input, output }) => acp.connect({ input, output }))
  const ready = until(acp, 'ready')
  const streaming = until(pm, 'stream')
  pm.start()
  await streaming
  const features = await acp.initialize()
  await ready
  return { pm, acp, updates, features }
}

test('initialize → feature detection mirrors the rc.4 contract', async () => {
  const { pm, acp, features } = await boot()
  assert.deepEqual(features.session, { close: true, list: true, resume: true })
  assert.equal(features.mcp.http, true)
  assert.equal(features.prompt.image, false, 'the stock fake agent advertises no image input (like the acp profile)')
  assert.equal(acp.connected, true)
  await pm.stop()
})

test('prompt with images sends ACP image blocks in wire order (images first, then text) when the runtime advertises image input', async () => {
  const { pm, acp, updates, features } = await boot({ FAKE_CAPS: 'image' })
  try {
    assert.equal(features.prompt.image, true)
    const { sessionId } = await acp.newSession({ cwd: process.cwd() })
    const images = [{ mimeType: 'image/png', data: PNG }, { mimeType: 'image/jpeg', data: '/9j/' + PNG }]
    const r = await acp.prompt({ sessionId, text: 'what is this?', images })
    assert.deepEqual(r, { stopReason: 'end_turn' })
    const text = updates.find((u) => u.update.sessionUpdate === 'agent_message_chunk').update.content.text
    assert.ok(text.startsWith('Done[image:image/png,image:image/jpeg,text]: what is this?'), text)
  } finally { await pm.stop() }
})

test('prompt with images on a runtime without image input is refused by the agent exactly like dsh-acp ("not advertised")', async () => {
  const { pm, acp } = await boot()
  try {
    const { sessionId } = await acp.newSession({ cwd: process.cwd() })
    await assert.rejects(acp.prompt({ sessionId, text: 'x', images: [{ mimeType: 'image/png', data: PNG }] }), (e) => /not advertised/.test(e.message))
  } finally { await pm.stop() }
})

test('newSession → prompt → ordered updates (usage, thought, tool_call, tool_call_update, message) → end_turn', async () => {
  const { pm, acp, updates } = await boot()
  const { sessionId, configOptions } = await acp.newSession({ cwd: process.cwd(), mcpServers: [] })
  assert.ok(sessionId.startsWith('fake-'))
  assert.deepEqual(configOptions.map((o) => o.id), ['model', 'reasoning_effort'])
  const r = await acp.prompt({ sessionId, text: 'hello there' })
  assert.deepEqual(r, { stopReason: 'end_turn' })
  assert.deepEqual(updates.map((u) => u.update.sessionUpdate), ['usage_update', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk', 'usage_update'])
  assert.ok(updates.every((u) => u.sessionId === sessionId))
  await pm.stop()
})

test('permission request is routed through onPermission and the chosen option reaches the agent', async () => {
  const { pm, acp, updates } = await boot()
  const asked = []
  acp.onPermission = async (params) => {
    asked.push(params)
    return { outcome: 'selected', optionId: 'allow-once' }
  }
  const { sessionId } = await acp.newSession({ cwd: process.cwd() })
  const r = await acp.prompt({ sessionId, text: 'please ESCALATE this' })
  assert.equal(r.stopReason, 'end_turn')
  assert.equal(asked.length, 1)
  assert.equal(asked[0].toolCall.toolCallId, updates.find((u) => u.update.sessionUpdate === 'tool_call').update.toolCallId)
  assert.deepEqual(asked[0].options.map((o) => o.kind), ['allow_once', 'reject_once'])
  assert.ok(updates.some((u) => u.update.sessionUpdate === 'agent_message_chunk' && /Done:/.test(u.update.content.text)))
  await pm.stop()
})

test('rejecting a permission makes the agent stop gracefully (end_turn, not an error)', async () => {
  const { pm, acp } = await boot()
  acp.onPermission = async () => ({ outcome: 'selected', optionId: 'reject' })
  const { sessionId } = await acp.newSession({ cwd: process.cwd() })
  const r = await acp.prompt({ sessionId, text: 'ESCALATE please' })
  assert.equal(r.stopReason, 'end_turn')
  await pm.stop()
})

test('cancel mid-turn resolves with stopReason cancelled (D-15)', async () => {
  const { pm, acp, updates } = await boot()
  const { sessionId } = await acp.newSession({ cwd: process.cwd() })
  const pending = acp.prompt({ sessionId, text: 'this is SLOW' })
  await waitFor(() => updates.some((u) => u.update.sessionUpdate === 'tool_call'))
  assert.equal(acp.notifyCancel({ sessionId }), true)
  assert.deepEqual(await pending, { stopReason: 'cancelled' })
  await pm.stop()
})

test('setConfigOption returns refreshed configOptions (rc.4 response carries them)', async () => {
  const { pm, acp } = await boot()
  const { sessionId } = await acp.newSession({ cwd: process.cwd() })
  const opts = await acp.setConfigOption({ sessionId, configId: 'reasoning_effort', value: 'low' })
  assert.equal(opts.find((o) => o.id === 'reasoning_effort').currentValue, 'low')
  await pm.stop()
})

test('resume of a held session throws AcpError(single-writer) with the D-17 details', async () => {
  const { pm, acp } = await boot()
  await assert.rejects(acp.resumeSession({ sessionId: 'held', cwd: process.cwd() }), (e) => e.kind === ERROR_KIND.SINGLE_WRITER && /already owned/.test(e.details))
  await pm.stop()
})

test('runtime dying mid-turn rejects the prompt as disconnected and emits closed', async () => {
  const { pm, acp } = await boot({ FAKE_CRASH_MS: '600' })
  const { sessionId } = await acp.newSession({ cwd: process.cwd() })
  const closed = until(acp, 'closed', 5_000)
  const pending = acp.prompt({ sessionId, text: 'this is SLOW' })
  await assert.rejects(pending, (e) => e.kind === ERROR_KIND.DISCONNECTED)
  await closed
  assert.equal(acp.connected, false)
  await pm.stop()
})

test('reconnect: a superseded connection does not emit closed; the current one still does (no restart loop)', async () => {
  const make = () => new ProcessManager({ command: { path: process.execPath, args: [fakeAgent] }, cwd: fileURLToPath(new URL('.', import.meta.url)), log: quiet(), env: { ...process.env }, backoffMs: [50], eofGraceMs: 2_000 })
  const acp = new AcpClient({ log: quiet() })
  const closed = []
  acp.on('closed', () => closed.push('closed'))
  const pm1 = make(); const s1 = until(pm1, 'stream'); pm1.start()
  acp.connect(await s1); await acp.initialize()
  const pm2 = make(); const s2 = until(pm2, 'stream'); pm2.start()
  acp.connect(await s2) // supersedes connection #1 exactly like ProcessManager.reconnect() does
  await acp.initialize()
  await pm1.stop() // old process exits → the OLD connection's `closed` resolves now
  await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(closed, [], 'a stale connection must not report closed')
  assert.equal(acp.connected, true)
  const closedP = until(acp, 'closed', 3_000) // register first: the event fires during stop()
  await pm2.stop() // the CURRENT process exits → closed must fire
  await closedP
  assert.equal(acp.connected, false)
  assert.deepEqual(closed, ['closed'])
})
