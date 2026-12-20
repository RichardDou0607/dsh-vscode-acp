import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runCompact } from '../../companion/dsh-vscode-bridge/index.js'

test('runCompact: looks the agent up by session id, calls compactNow(agent, signal, source) and normalizes the result', async () => {
  const seen = []
  const services = {
    agents: { get: (id) => (id === 's1' ? { id: 'a1' } : null) },
    compaction: { compactNow: async (agent, signal, source) => { seen.push({ agent: agent.id, aborted: signal.aborted, source }); return { shadowedSeqs: [5, 6], shadowedTokenCount: 777 } } },
  }
  const controller = new AbortController()
  assert.deepEqual(await runCompact(services, 's1', controller.signal), { ok: true, items: 2, tokens: 777 })
  assert.deepEqual(seen, [{ agent: 'a1', aborted: false, source: 'dsh-vscode-acp:compact' }])
  assert.equal((await runCompact(services, 's1', controller.signal, 'custom')).ok, true)
  assert.equal(seen[1].source, 'custom')
})

test('runCompact: no agent / no seam / null result / aborted / coded error are reported, unknown errors propagate', async () => {
  const compaction = { compactNow: async () => null }
  assert.deepEqual(await runCompact({ agents: { get: () => null }, compaction }, 'nope'), { ok: false, code: 'no-agent', message: 'No agent owns session nope in this process.' })
  assert.equal((await runCompact({ agents: { get: () => ({}) } }, 's')).code, 'unavailable')
  assert.deepEqual(await runCompact({ agents: { get: () => ({}) }, compaction }, 's'), { ok: true, empty: true })
  const controller = new AbortController()
  controller.abort()
  const aborted = await runCompact({ agents: { get: () => ({}) }, compaction: { compactNow: async () => { throw new Error('stopped') } } }, 's', controller.signal)
  assert.equal(aborted.code, 'cancelled')
  const coded = await runCompact({ agents: { get: () => ({}) }, compaction: { compactNow: async () => { throw Object.assign(new Error('mid-turn'), { code: 'busy' }) } } }, 's')
  assert.deepEqual(coded, { ok: false, code: 'busy', message: 'mid-turn' })
  await assert.rejects(runCompact({ agents: { get: () => ({}) }, compaction: { compactNow: async () => { throw new TypeError('boom') } } }, 's'), /boom/)
  assert.equal((await runCompact({}, 's')).code, 'unavailable', 'no agents service at all → unavailable (distinct from a session without an agent)')
  assert.equal((await runCompact({ agents: null, compaction }, 's')).code, 'unavailable')
})
