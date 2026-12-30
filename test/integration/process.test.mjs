import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { ProcessManager, JsonLineFilter, shellCommand, spawnOptions } from '../../src/runtime/process.js'
import { createLogger } from '../../src/log.js'

const fakeAgent = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url))
const quiet = () => createLogger({ sink: () => {}, trace: false })
const until = (pm, event, ms = 10_000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms)
  pm.once(event, (p) => { clearTimeout(t); resolve(p) })
})

function manager(env = {}, overrides = {}) {
  return new ProcessManager({
    command: { path: process.execPath, args: [fakeAgent] },
    cwd: fileURLToPath(new URL('.', import.meta.url)),
    log: quiet(),
    env: { ...process.env, ...env },
    backoffMs: [50, 100],
    eofGraceMs: 2_000,
    ...overrides,
  })
}

/** Round-trip helper: write a request, await the next response line. */
function rpc(output, input) {
  const rl = createInterface({ input: output, crlfDelay: Infinity })
  const waiting = []
  rl.on('line', (line) => { const w = waiting.shift(); if (w) w.resolve(JSON.parse(line)) })
  return (msg) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('rpc timeout')), 10_000)
    waiting.push({ resolve: (v) => { clearTimeout(t); resolve(v) } })
    input.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  })
}

test('JsonLineFilter passes JSON lines through, drops and counts non-JSON lines', () => {
  const out = []
  const bad = []
  const f = new JsonLineFilter({ onNonJson: (l, n) => bad.push([l, n]) })
  f.on('data', (d) => out.push(d.toString()))
  f.write('{"a":1}\nnot json\n{"b":')
  f.write('2}\n   \n')
  f.end()
  assert.equal(out.join(''), '{"a":1}\n{"b":2}\n')
  assert.deepEqual(bad, [['not json', 1]])
  assert.equal(f.nonJsonLines, 1)
})

test('start → stream → stop: runtime exits 0 on stdin EOF without a signal', async () => {
  const pm = manager()
  const streaming = until(pm, 'stream')
  pm.start()
  const { input, output, attempt } = await streaming
  assert.equal(attempt, 0)
  assert.equal(pm.state, 'running')
  const call = rpc(output, input)
  const init = await call({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
  assert.equal(init.result.protocolVersion, 1)
  const stopped = until(pm, 'stopped')
  const info = await pm.stop()
  assert.equal(info.code, 0)
  assert.equal(info.signal, null)
  assert.equal((await stopped).reason, 'user')
  assert.equal(pm.state, 'stopped')
})

test('non-JSON stdout lines are filtered (D-9): counted, reported, transport still works', async () => {
  const pm = manager({ FAKE_POLLUTE: '1' })
  const pollution = []
  pm.on('pollution', (p) => pollution.push(p))
  const streaming = until(pm, 'stream')
  pm.start()
  const { input, output } = await streaming
  const init = await rpc(output, input)({ id: 1, method: 'initialize', params: {} })
  assert.equal(init.result.protocolVersion, 1)
  assert.equal(pm.filter.nonJsonLines, 1)
  assert.equal(pollution.length, 1)
  assert.match(pollution[0].line, /stray/)
  await pm.stop()
})

test('pollution-warning fires once when the threshold is crossed', async () => {
  const pm = manager({ FAKE_POLLUTE: '1' }, { pollutionThreshold: 1 })
  const warnings = []
  pm.on('pollution-warning', (w) => warnings.push(w))
  try {
    pm.start()
    await until(pm, 'stream')
    // The stray line is written by the child at startup, which on Windows (slower process
    // creation, Defender scans) can take well over 100 ms after `stream` fires: wait for it.
    await until(pm, 'pollution-warning', 10_000)
    await new Promise((r) => setTimeout(r, 100)) // no second warning for the single stray line
    assert.deepEqual(warnings, [{ count: 1, threshold: 1 }])
  } finally {
    await pm.stop()
  }
})

test('shellCommand quotes a .cmd launcher path (and spaced args) for the cmd.exe command line; other commands pass through', () => {
  const spaced = 'D:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
  // One quoted command line in `file`, no `args` (DEP0190: args are not escaped under shell: true).
  assert.deepEqual(shellCommand(spaced, ['--profile', 'acp'], 'win32'), { file: `"${spaced}" --profile acp`, args: [] })
  assert.deepEqual(shellCommand(spaced, ['--profile', 'a b'], 'win32'), { file: `"${spaced}" --profile "a b"`, args: [] })
  assert.deepEqual(shellCommand('C:\\tools\\dsh.cmd', [], 'win32'), { file: 'C:\\tools\\dsh.cmd', args: [] })
  assert.deepEqual(shellCommand('/opt/DeepSeek Harness/dsh', ['--profile', 'acp'], 'darwin'), { file: '/opt/DeepSeek Harness/dsh', args: ['--profile', 'acp'] })
  assert.deepEqual(shellCommand(spaced, [], 'darwin'), { file: spaced, args: [] }, 'a .cmd on a non-Windows platform is not a shell command')
  assert.equal(spawnOptions(spaced, { cwd: 'C:\\w', env: {} }, 'win32').shell, true)
  assert.equal(spawnOptions('C:\\tools\\dsh.exe', { cwd: 'C:\\w', env: {} }, 'win32').shell, undefined)
})

test('crash → exit(reason=crash) → reconnect with backoff → second stream has attempt 1', async () => {
  const pm = manager({ FAKE_CRASH_MS: '150' })
  const streaming = until(pm, 'stream')
  pm.start()
  const first = await streaming
  const exit = await until(pm, 'exit')
  assert.equal(exit.reason, 'crash')
  assert.equal(exit.code, 1)
  assert.equal(pm.state, 'reconnecting')
  const second = await until(pm, 'stream', 5_000)
  assert.equal(second.attempt, 1)
  assert.notEqual(second.pid, first.pid)
  assert.equal(pm.state, 'running')
  await pm.stop()
})

test('reconnect() after a manual stop restarts with attempt reset to 0', async () => {
  const pm = manager()
  const streaming = until(pm, 'stream')
  pm.start()
  await streaming
  await pm.stop()
  const again = until(pm, 'stream', 5_000)
  pm.reconnect()
  const s = await again
  assert.equal(s.attempt, 0)
  await pm.stop()
})

test('events are deferred: a listener attached right after start() still receives stream', async () => {
  const pm = manager()
  pm.start()
  const s = await until(pm, 'stream', 5_000) // registered after start() on purpose
  assert.equal(s.attempt, 0)
  await pm.stop()
})
