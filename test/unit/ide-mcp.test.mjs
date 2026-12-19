import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createIdeTools, startIdeMcpServer, formatDiagnostics } from '../../src/ide-mcp/server.js'
import { createLogger } from '../../src/log.js'

const quiet = () => createLogger({ sink: () => {}, trace: false })
const diag = (message, severity, range) => ({ message, severity, source: 'ts', code: 2322, range })

test('formatDiagnostics renders path:line:col [severity] message (source code) and a no-problems line', () => {
  const entries = [
    ['/w/src/a.ts', [diag('Type "x" is not assignable', 0, { start: { line: 4, character: 7 }, end: { line: 4, character: 9 } })]],
    ['/w/src/b.ts', []],
    [{ fsPath: '/w/src/c.ts', toString: () => 'file:///w/src/c.ts' }, [diag('unused', 1, undefined)]],
  ]
  const r = formatDiagnostics(entries, { asRelativePath: (p) => p.replace('/w/', '') })
  assert.equal(r.count, 2)
  assert.equal(r.text, 'src/a.ts:5:8 [error] Type "x" is not assignable (ts 2322)\nsrc/c.ts [warning] unused (ts 2322)')
  assert.deepEqual(formatDiagnostics([['/w/x', []]]), { count: 0, text: 'No problems detected.' })
})

test('getDiagnostics tool: omitted uri → all entries; relative path is passed through as a file-ish target', async () => {
  const seen = []
  const tools = createIdeTools({ getDiagnostics: (uri) => { seen.push(uri ?? null); return uri ? [['/w/' + (uri.fsPath ?? 'x'), [diag('one', 0)]]] : [['/w/a', [diag('a', 0)]], ['/w/b', [diag('b', 1)]]] }, asRelativePath: (p) => p })
  assert.equal(tools.length, 1)
  const all = await tools[0].handler({})
  assert.deepEqual(seen, [null])
  assert.match(all.content[0].text, /^\/w\/a \[error\] a \(ts 2322\)\n\/w\/b \[warning\] b \(ts 2322\)$/)
  assert.equal(all.structuredContent.count, 2)
  const one = await tools[0].handler({ uri: 'src/a.ts' })
  assert.equal(one.structuredContent.count, 1)
  assert.equal(createIdeTools({}).length, 0, 'no diagnostics provider → no tool')
})

test('server: rejects requests without the bearer token (401), accepts a valid initialize, reports port fallback', async () => {
  const log = quiet()
  const preferred = 47_321 + Math.floor(Math.random() * 1000)
  const first = await startIdeMcpServer({ port: preferred, token: 'tok-1', tools: createIdeTools({ getDiagnostics: () => [] }), log })
  assert.equal(first.port, preferred)
  assert.equal(first.fellBack, false)
  const second = await startIdeMcpServer({ port: preferred, token: 'tok-2', tools: [], log })
  assert.equal(second.fellBack, true)
  assert.notEqual(second.port, preferred)

  const bad = await fetch(first.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: '{}' })
  assert.equal(bad.status, 401)
  const none = await fetch(first.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(none.status, 401)

  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }
  const ok = await fetch(first.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer tok-1' }, body: JSON.stringify(init) })
  assert.equal(ok.status, 200)
  const body = await ok.text()
  assert.match(body, /protocolVersion|result/)
  assert.ok(first.hits.some((h) => /401/.test(h)))
  assert.ok(first.hits.some((h) => /200/.test(h)))

  await first.close(); await second.close()
})
