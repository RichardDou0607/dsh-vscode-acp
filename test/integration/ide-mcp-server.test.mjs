import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve, sep } from 'node:path'
import { createIdeTools } from '../../src/ide-mcp/tools.js'
import { startIdeMcpServer } from '../../src/ide-mcp/server.js'
import { createLogger } from '../../src/log.js'

const quiet = () => createLogger({ sink: () => {}, trace: false })
const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

/** Minimal Streamable-HTTP MCP client: initialize → initialized → call. */
async function mcpClient(url, token) {
  const headers = { ...JSON_HEADERS, authorization: `Bearer ${token}` }
  let session = null
  const post = async (body) => {
    const res = await fetch(url, { method: 'POST', headers: { ...headers, ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify(body) })
    const sid = res.headers.get('mcp-session-id')
    if (sid) session = sid
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`)
    // Responses may be JSON or SSE; take the first JSON-RPC message either way.
    const line = text.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim() ?? text
    return JSON.parse(line)
  }
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-client', version: '0' } } })
  await fetch(url, { method: 'POST', headers: { ...headers, ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  return { init, post }
}

test('real MCP transport: tools/list exposes the IDE tool schemas and tools/call openDiff round-trips', async () => {
  const calls = []
  // A native absolute root (`/w` on POSIX, `C:\w` on Windows), as VS Code would hand over.
  const ROOT = resolve(sep, 'w')
  const tools = createIdeTools({
    roots: () => [ROOT], cwd: () => ROOT, asRelativePath: (p) => p.replace(ROOT + sep, ''),
    getDiagnostics: () => [], getOpenEditors: () => [{ path: 'README.md', line: 2, isActive: true }],
    openDiff: async (a) => { calls.push(a); return { status: 'FILE_SAVED', detail: a.newAbs } },
    diffResult: async (n) => ({ status: 'DIFF_PENDING', detail: n }),
    closeTab: async () => ({ status: 'TAB_NOT_FOUND' }), closeAllDiffTabs: async () => 0,
    openFile: async ({ abs }) => `OPENED ${abs}`,
  })
  const server = await startIdeMcpServer({ port: 0, token: 't0k', tools, log: quiet() })
  try {
    const { init, post } = await mcpClient(server.url, server.token)
    assert.match(init.result.protocolVersion, /^20\d\d-/)
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const names = list.result.tools.map((t) => t.name)
    assert.deepEqual(names.sort(), ['closeAllDiffTabs', 'close_tab', 'getDiagnostics', 'getDiffResult', 'getOpenEditors', 'openDiff', 'openFile'])
    const openDiff = list.result.tools.find((t) => t.name === 'openDiff')
    assert.ok(openDiff.inputSchema && openDiff.inputSchema.required.includes('new_file_contents'), 'inputSchema is advertised as JSON schema')

    const call = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'openDiff', arguments: { old_file_path: 'README.md', new_file_path: 'README.md', new_file_contents: '# new\n' } } })
    assert.equal(call.error, undefined, `tools/call failed: ${JSON.stringify(call.error)}`)
    assert.deepEqual(call.result.content.map((c) => c.text), ['FILE_SAVED', join(ROOT, 'README.md')])
    assert.equal(calls[0].tabName, 'README.md')

    const outside = await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'openDiff', arguments: { old_file_path: '../x.md', new_file_path: '../x.md', new_file_contents: 'x' } } })
    assert.equal(outside.result.isError, true)
    assert.match(outside.result.content[0].text, /^PATH_OUTSIDE_WORKSPACE/)

    const badArgs = await post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'openDiff', arguments: { old_file_path: 'README.md' } } })
    assert.ok(badArgs.error || badArgs.result?.isError, 'missing required arguments must be rejected by the schema')
  } finally {
    await server.close()
  }
})
