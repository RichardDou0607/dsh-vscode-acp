import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve, sep } from 'node:path'
import { createIdeTools, resolveInsideWorkspace, formatDiagnostics, formatOpenEditors } from '../../src/ide-mcp/tools.js'
import { startIdeMcpServer } from '../../src/ide-mcp/server.js'
import { PermissionPolicy } from '../../src/session/permission.js'
import { createLogger } from '../../src/log.js'

const quiet = () => createLogger({ sink: () => {}, trace: false })
const diag = (message, severity, range) => ({ message, severity, source: 'ts', code: 2322, range })
// A native absolute root: `/w` on POSIX, `C:\w` on Windows (same strings the tests below spell out via join()).
const ROOT = resolve(sep, 'w')
const vals = { roots: [ROOT], cwd: ROOT }
const base = { roots: () => vals.roots, cwd: () => vals.cwd }

test('resolveInsideWorkspace accepts files under a root and rejects escapes with PATH_OUTSIDE_WORKSPACE', () => {
  assert.equal(resolveInsideWorkspace('src/a.ts', vals), join(ROOT, 'src', 'a.ts'))
  assert.equal(resolveInsideWorkspace(join(ROOT, 'x', 'y.md'), vals), join(ROOT, 'x', 'y.md'))
  assert.throws(() => resolveInsideWorkspace('../etc/passwd', vals), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE' && /outside/.test(e.message))
  assert.throws(() => resolveInsideWorkspace(resolve(sep, 'other', 'a.ts'), vals), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE')
  assert.throws(() => resolveInsideWorkspace('', vals), (e) => e.code === 'INVALID_PATH')
  // A sibling folder sharing the prefix must not count as inside.
  assert.throws(() => resolveInsideWorkspace(join(ROOT + '2', 'a.ts'), vals), (e) => e.code === 'PATH_OUTSIDE_WORKSPACE')
  // Windows is case-insensitive: a differently-cased root still owns the file.
  if (process.platform === 'win32') assert.equal(resolveInsideWorkspace(join(ROOT.toUpperCase(), 'src', 'a.ts'), { roots: [ROOT], cwd: ROOT }), join(ROOT.toUpperCase(), 'src', 'a.ts'))
})

test('formatDiagnostics renders path:line:col [severity] message (source code) and a no-problems line', () => {
  const entries = [['/w/src/a.ts', [diag('Type "x" is not assignable', 0, { start: { line: 4, character: 7 }, end: { line: 4, character: 9 } })]], ['/w/src/b.ts', []], [{ fsPath: '/w/src/c.ts' }, [diag('unused', 1, undefined)]]]
  const r = formatDiagnostics(entries, { asRelativePath: (p) => p.replace('/w/', '') })
  assert.equal(r.count, 2)
  assert.equal(r.text, 'src/a.ts:5:8 [error] Type "x" is not assignable (ts 2322)\nsrc/c.ts [warning] unused (ts 2322)')
  assert.deepEqual(formatDiagnostics([['/w/x', []]]), { count: 0, text: 'No problems detected.' })
})

test('formatOpenEditors marks the active editor and mentions selections', () => {
  assert.equal(formatOpenEditors([]), 'No editors are open.')
  assert.equal(formatOpenEditors([{ path: 'src/a.ts', line: 3 }, { path: 'b.md', line: 1, isActive: true, isSelected: true }]), '  src/a.ts:3\n* b.md:1 (selection present)')
})

test('getDiagnostics: omitted uri → all entries; relative path resolved inside the workspace; outside → isError', async () => {
  const seen = []
  const tools = createIdeTools({ ...base, getDiagnostics: (uri) => { seen.push(uri ?? null); return uri ? [[uri.fsPath, [diag('one', 0)]]] : [[join(ROOT, 'a'), [diag('a', 0)]], [join(ROOT, 'b'), [diag('b', 1)]]] }, asRelativePath: (p) => p })
  const t = tools.find((x) => x.name === 'getDiagnostics')
  const all = await t.handler({})
  assert.deepEqual(seen, [null])
  assert.equal(all.structuredContent.count, 2)
  assert.equal(all.isError, undefined)
  const one = await t.handler({ uri: 'src/a.ts' })
  assert.equal(one.structuredContent.count, 1)
  assert.equal(seen.at(-1).fsPath, join(ROOT, 'src', 'a.ts'))
  const bad = await t.handler({ uri: '../outside.ts' })
  assert.equal(bad.isError, true)
  assert.match(bad.content[0].text, /^PATH_OUTSIDE_WORKSPACE/)
  assert.equal(createIdeTools({ ...base }).filter((x) => x.name === 'getDiagnostics').length, 0)
})

test('getOpenEditors is gated at call time: list when enabled, GET_OPEN_EDITORS_DISABLED when the user opted out', async () => {
  let enabled = true
  const tools = createIdeTools({ ...base, getOpenEditors: () => (enabled ? [{ path: 'README.md', line: 2, isActive: true }] : null) })
  const t = tools.find((x) => x.name === 'getOpenEditors')
  assert.equal((await t.handler({})).content[0].text, '* README.md:2')
  enabled = false
  const off = await t.handler({})
  assert.equal(off.isError, true)
  assert.match(off.content[0].text, /^GET_OPEN_EDITORS_DISABLED/)
  assert.equal(createIdeTools({ ...base }).filter((x) => x.name === 'getOpenEditors').length, 0)
})

test('openDiff resolves both paths inside the workspace, derives the tab name, and returns two text parts', async () => {
  const calls = []
  const tools = createIdeTools({ ...base, openDiff: async (a) => { calls.push(a); return a.newAbs.endsWith('ok.md') ? { status: 'FILE_SAVED', detail: a.newAbs } : { status: 'DIFF_REJECTED', detail: a.tabName } } })
  const t = tools.find((x) => x.name === 'openDiff')
  const saved = await t.handler({ old_file_path: 'ok.md', new_file_path: 'ok.md', new_file_contents: 'new\n' })
  assert.deepEqual(calls[0], { oldAbs: join(ROOT, 'ok.md'), newAbs: join(ROOT, 'ok.md'), newFileContents: 'new\n', tabName: 'ok.md' })
  assert.deepEqual(saved.content, [{ type: 'text', text: 'FILE_SAVED' }, { type: 'text', text: join(ROOT, 'ok.md') }])
  const rejected = await t.handler({ old_file_path: 'docs/x.md', new_file_path: 'docs/x.md', new_file_contents: 'x', tab_name: 'X change' })
  assert.deepEqual(rejected.content.map((c) => c.text), ['DIFF_REJECTED', 'X change'])
  const outside = await t.handler({ old_file_path: 'a.md', new_file_path: '../a.md', new_file_contents: 'x' })
  assert.equal(outside.isError, true)
  assert.match(outside.content[0].text, /^PATH_OUTSIDE_WORKSPACE/)
})

test('close_tab / closeAllDiffTabs / openFile map injected results to the Claude Code text protocol', async () => {
  const tools = createIdeTools({
    ...base,
    openDiff: async () => ({ status: 'DIFF_REJECTED', detail: 't' }),
    diffResult: async (n) => (n === 'README.md' ? { status: 'DIFF_PENDING', detail: n } : { status: 'TAB_NOT_FOUND', detail: n }),
    closeTab: async (n) => (n === 'README.md' ? { status: 'TAB_CLOSED', text: 'edited text' } : { status: 'TAB_NOT_FOUND' }),
    closeAllDiffTabs: async () => 3,
    openFile: async ({ abs, line }) => `OPENED ${abs}:${line ?? 1}`,
  })
  const by = (n) => tools.find((x) => x.name === n).handler
  assert.deepEqual((await by('close_tab')({ tab_name: 'README.md' })).content.map((c) => c.text), ['TAB_CLOSED', 'edited text'])
  assert.deepEqual((await by('close_tab')({ tab_name: 'nope' })).content.map((c) => c.text), ['TAB_NOT_FOUND', 'nope'])
  assert.deepEqual((await by('getDiffResult')({ tab_name: 'README.md' })).content.map((c) => c.text), ['DIFF_PENDING', 'README.md'])
  assert.deepEqual((await by('getDiffResult')({ tab_name: 'nope' })).content.map((c) => c.text), ['TAB_NOT_FOUND', 'nope'])
  assert.deepEqual((await by('closeAllDiffTabs')({})).content.map((c) => c.text), ['CLOSED_3_DIFF_TABS'])
  assert.deepEqual((await by('openFile')({ uri: 'src/a.ts', line: 12 })).content.map((c) => c.text), [`OPENED ${join(ROOT, 'src', 'a.ts')}:12`])
  assert.equal((await by('openFile')({ uri: '/etc/passwd' })).isError, true)
  // close_tab only exists alongside openDiff; openFile is independent
  assert.equal(createIdeTools({ ...base }).length, 0)
})

test('PermissionPolicy (auto): every request is allowed immediately, nothing is parked, and answers are idempotent', async () => {
  const p = new PermissionPolicy({ mode: 'auto' })
  const opts = [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }]
  assert.deepEqual(await p.decide({ requestId: 'a', sessionId: 's', title: 'bash', options: opts }), { outcome: 'selected', optionId: 'allow-once' })
  assert.equal(p.pending.size, 0)
  assert.equal(p.answer({ requestId: 'a', optionId: 'allow-once' }), false)
  // reject-only requests still auto-reject
  assert.deepEqual(await p.decide({ requestId: 'b', sessionId: 's', title: 'bash', options: [{ optionId: 'reject', kind: 'reject_once' }] }), { outcome: 'selected', optionId: 'reject' })
})

test('server: rejects requests without the bearer token (401), accepts a valid initialize, reports port fallback', async () => {
  const log = quiet()
  const preferred = 47_321 + Math.floor(Math.random() * 1000)
  const tools = createIdeTools({ ...base, getDiagnostics: () => [] })
  const first = await startIdeMcpServer({ port: preferred, token: 'tok-1', tools, log })
  assert.equal(first.port, preferred)
  assert.equal(first.fellBack, false)
  const second = await startIdeMcpServer({ port: preferred, token: 'tok-2', tools: [], log })
  assert.equal(second.fellBack, true)
  assert.notEqual(second.port, preferred)
  const bad = await fetch(first.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: '{}' })
  assert.equal(bad.status, 401)
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }
  const okRes = await fetch(first.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer tok-1' }, body: JSON.stringify(init) })
  assert.equal(okRes.status, 200)
  assert.match(await okRes.text(), /protocolVersion|result/)
  await first.close(); await second.close()
})
