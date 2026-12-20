import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { detectFeatures } from '../../src/acp/feature-detect.js'
import { classifyError, AcpError, ERROR_KIND, userMessage } from '../../src/acp/errors.js'

const full = JSON.parse(readFileSync(new URL('../../spike/fixtures/acp-probe-full-0.3.0-rc.4.json', import.meta.url), 'utf8'))
const edge = JSON.parse(readFileSync(new URL('../../spike/fixtures/acp-probe-edge-0.3.0-rc.4.json', import.meta.url), 'utf8'))

test('detectFeatures reads the real rc.4 initialize response', () => {
  const f = detectFeatures(full.initialize)
  assert.equal(f.protocolVersion, 1)
  assert.deepEqual(f.agentInfo, { name: 'deepseek-harness-acp', version: '0.0.1' })
  assert.deepEqual(f.session, { close: true, list: true, resume: true })
  assert.deepEqual(f.mcp, { http: true })
  assert.deepEqual(f.prompt, { image: false, audio: false, embeddedContext: false })
  assert.equal(f.needsAuth, false)
  assert.deepEqual(f.warnings, [])
})

test('detectFeatures degrades a stock v1 agent to warnings instead of throwing', () => {
  const f = detectFeatures({ protocolVersion: 1, agentCapabilities: {} })
  assert.deepEqual(f.session, { close: false, list: false, resume: false })
  assert.equal(f.mcp.http, false)
  assert.equal(f.warnings.length, 2)
  assert.equal(detectFeatures({}).protocolVersion, null)
  assert.equal(detectFeatures({ protocolVersion: 2 }).warnings[0], 'Runtime speaks ACP protocol 2; this extension was built against 1.')
})

test('classifyError maps JSON-RPC codes and the D-17 single-writer details', () => {
  const sw = full.singleWriter.error // { code:-32603, message:'Internal error', data:{ details:'…already owned by an active write handle' } }
  const e1 = classifyError(Object.assign(new Error(sw.message), { code: sw.code, data: sw.data }))
  assert.equal(e1.kind, ERROR_KIND.SINGLE_WRITER)
  assert.match(userMessage(e1), /desktop app or another window/)

  const e2 = classifyError(Object.assign(new Error('"Method not found": session/set_title'), { code: -32601, data: { method: 'session/set_title' } }))
  assert.equal(e2.kind, ERROR_KIND.METHOD_NOT_FOUND)
  assert.equal(e2.details, 'session/set_title')

  assert.equal(classifyError({ code: -32800, message: 'Request cancelled' }).kind, ERROR_KIND.CANCELLED)
  assert.equal(classifyError({ code: -32002, message: 'Resource not found' }).kind, ERROR_KIND.NOT_FOUND)
  assert.equal(classifyError({ code: -32022, message: 'Unsupported' }).kind, ERROR_KIND.PROTOCOL)
  assert.equal(classifyError({ code: -32000, message: 'Auth' }).kind, ERROR_KIND.AUTH)
  assert.equal(classifyError(Object.assign(new Error('x'), { name: 'TimeoutError' })).kind, ERROR_KIND.TIMEOUT)
  assert.equal(classifyError(new Error('Connection closed')).kind, ERROR_KIND.DISCONNECTED)
  assert.equal(classifyError(Object.assign(new Error('Internal error'), { code: -32603, data: { details: 'mcp-client(x): initial connection or tool synchronization failed' } })).kind, ERROR_KIND.RUNTIME)
  assert.equal(classifyError('boom').kind, ERROR_KIND.RUNTIME)
  // dsh-acp refuses session/resume for a session with no persisted header (or a subagent's) with -32602.
  const notResumable = classifyError({ code: -32602, message: 'Invalid params: session is not resumable: 225e090b-80a5-4b96-a1ff-ec0a3a49c4d2' })
  assert.equal(notResumable.kind, ERROR_KIND.NOT_RESUMABLE)
  assert.equal(classifyError({ code: -32602, message: 'Invalid params: cwd must be an absolute path' }).kind, ERROR_KIND.RUNTIME, 'other invalid-params errors stay generic')
  assert.match(userMessage(notResumable), /no longer be resumed/)
  const already = new AcpError(ERROR_KIND.TIMEOUT, 't')
  assert.equal(classifyError(already), already)
})

test('edge fixture permissions classify as allow_once/reject_once only (sanity for D-6)', () => {
  assert.ok(edge.permissions.length >= 1)
  for (const p of edge.permissions) {
    assert.ok(p.toolCallId)
    for (const o of p.optionNames ?? []) assert.match(o, /^(allow_once|reject_once):/)
  }
})
