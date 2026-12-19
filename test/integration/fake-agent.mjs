#!/usr/bin/env node
/**
 * Fake `dsh --profile acp` for integration tests. Speaks NDJSON JSON-RPC on stdio and
 * implements just enough of the ACP surface the extension uses. Behaviour switches:
 *
 *   --version             print "dsh <FAKE_VERSION|0.3.0-fake>" and exit (lets the resolver probe it)
 *   FAKE_CAPS=stock       advertise a stock ACP v1 agent: no session list/resume/close, no HTTP MCP
 *   FAKE_CAPS=proto2      answer initialize with protocolVersion 2 (protocol mismatch path)
 *   FAKE_CAPS=image       advertise promptCapabilities.image and accept `image` prompt blocks; without
 *                         it an image block is refused like dsh-acp does ("not advertised")
 *   FAKE_POLLUTE=1        print a stray non-JSON line to stdout before answering anything
 *   FAKE_CRASH_MS=N       exit(1) N ms after start (simulate a runtime crash)
 *   FAKE_IGNORE=1         never answer (simulate a hung runtime)
 *   FAKE_SESSION_ID=S     sessionId returned by session/new (default fake-<pid>)
 *
 * A prompt whose text contains "ESCALATE" triggers `session/request_permission` and waits
 * for the client's answer; a prompt containing "SLOW" never finishes until cancelled.
 */
import { createInterface } from 'node:readline'

const log = (...a) => process.stderr.write(`[fake-agent] ${a.join(' ')}\n`)
const send = (msg) => { if (!process.stdout.destroyed) process.stdout.write(JSON.stringify(msg) + '\n') }
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })
const notify = (method, params) => send({ jsonrpc: '2.0', method, params })

if (process.argv.includes('--version')) { process.stdout.write(`dsh ${process.env.FAKE_VERSION ?? '0.3.0-fake'}\n`); process.exit(0) }
if (process.env.FAKE_POLLUTE) process.stdout.write('Some stray deprecation warning from a plugin\n')
if (process.env.FAKE_CRASH_MS) setTimeout(() => { log('crash'); process.exit(1) }, Number(process.env.FAKE_CRASH_MS))

let sessionId = process.env.FAKE_SESSION_ID ?? `fake-${process.pid}`
const caps = process.env.FAKE_CAPS ?? 'dsh'
let seq = 0
const pending = new Map() // prompt id → { onPermission?, onCancel? }
const sessions = new Set()

function update(u) { notify('session/update', { sessionId, update: u }) }

const configOptions = (overrides = {}) => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: overrides.model ?? '["deepseek-official","deepseek-v4-flash"]',
    options: [{ group: 'deepseek-official', name: 'DeepSeek API', options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }, { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' }] }] },
  { id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: overrides.reasoning_effort ?? 'high',
    options: [{ value: 'off', name: 'Off' }, { value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' }] },
]

function runPrompt(id, text, blocks = []) {
  const toolCallId = `call_${++seq}`
  // Echo the wire shape of the prompt so tests can assert block order: "Done[image:image/png,text]: …".
  const images = blocks.filter((p) => p.type === 'image')
  const shape = blocks.map((p) => (p.type === 'image' ? `image:${p.mimeType}` : p.type)).join(',')
  const prefix = images.length ? `Done[${shape}]` : 'Done'
  update({ sessionUpdate: 'usage_update', used: 1000 + seq, size: 1_000_000 })
  update({ sessionUpdate: 'agent_thought_chunk', messageId: `th_${seq}`, content: { type: 'text', text: 'Thinking about the request.' } })
  update({ sessionUpdate: 'tool_call', toolCallId, title: 'read', kind: 'other', status: 'in_progress', rawInput: { file_path: 'README.md' } })
  const finish = () => {
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '<path>README.md</path>\n<content>hello</content>' } }] })
    update({ sessionUpdate: 'agent_message_chunk', messageId: `msg_${seq}`, content: { type: 'text', text: `${prefix}: ${text.slice(0, 40)}` } })
    update({ sessionUpdate: 'usage_update', used: 2000 + seq, size: 1_000_000 })
    reply(id, { stopReason: 'end_turn' })
  }
  if (/ESCALATE/.test(text)) {
    const reqId = `perm_${seq}`
    send({ jsonrpc: '2.0', id: reqId, method: 'session/request_permission', params: {
      sessionId,
      toolCall: { toolCallId },
      options: [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
    } })
    pending.get(id).onPermission = (answer) => {
      const allowed = answer?.outcome === 'selected' && answer.optionId === 'allow-once'
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: allowed ? 'ran' : 'Error: tool call aborted' } }] })
      if (allowed) { finish(); return }
      update({ sessionUpdate: 'agent_message_chunk', messageId: `msg_${seq}`, content: { type: 'text', text: 'Rejected, so I stopped.' } })
      reply(id, { stopReason: 'end_turn' })
    }
    return
  }
  if (/SLOW/.test(text)) {
    pending.get(id).onCancel = () => {
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'Error: tool call aborted' } }] })
      reply(id, { stopReason: 'cancelled' })
    }
    return
  }
  setTimeout(finish, Number(process.env.FAKE_PROMPT_DELAY_MS ?? 20))
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (process.env.FAKE_IGNORE) { log('ignoring', msg.method); return }
  // A message with an id but no method is the client's *response* to our permission request.
  if (msg.method === undefined) {
    const p = [...pending.values()].find((v) => v.onPermission)
    p?.onPermission?.(msg.result?.outcome ?? { outcome: 'cancelled' })
    return
  }
  const { id, method, params = {} } = msg
  switch (method) {
    case 'initialize': {
      if (caps === 'proto2') { reply(id, { protocolVersion: 2, agentCapabilities: {}, authMethods: [] }); break }
      const sessionCapabilities = caps === 'stock' ? {} : { close: {}, list: {}, resume: {} }
      const mcpCapabilities = caps === 'stock' ? {} : { http: true }
      reply(id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities, mcpCapabilities, promptCapabilities: { image: caps === 'image', audio: false, embeddedContext: false } }, authMethods: [] })
      break
    }
    case 'session/new':
      sessionId = params.sessionId ?? sessionId
      sessions.add(sessionId)
      reply(id, { sessionId, configOptions: configOptions() })
      break
    case 'session/list':
      if (process.env.FAKE_CAPS === 'stock') { fail(id, -32601, `Method not found: ${method}`); break }
      reply(id, { sessions: [...sessions].map((s) => ({ sessionId: s, cwd: params.cwd ?? process.cwd() })) })
      break
    case 'session/resume':
      if (process.env.FAKE_CAPS === 'stock') { fail(id, -32601, `Method not found: ${method}`); break }
      if (params.sessionId === 'held') { fail(id, -32603, 'Internal error', { details: 'session "held" is already owned by an active write handle' }); break }
      sessions.add(params.sessionId); sessionId = params.sessionId
      reply(id, {})
      break
    case 'session/close': sessions.delete(params.sessionId); reply(id, {}); break
    case 'session/set_config_option':
      reply(id, { configOptions: configOptions({ [params.configId]: params.value }) })
      break
    case 'session/prompt': {
      const blocks = Array.isArray(params.prompt) ? params.prompt : []
      const images = blocks.filter((p) => p?.type === 'image')
      // Same refusals as the real adapter (dsh-acp admitAcpPrompt), in the same order.
      if (images.length && caps !== 'image') { fail(id, -32602, 'inline image prompts were not advertised by this connection'); break }
      if (images.some((i) => typeof i.mimeType !== 'string' || typeof i.data !== 'string')) { fail(id, -32602, 'image data must be canonical base64'); break }
      pending.set(id, {})
      runPrompt(id, blocks.filter((p) => p.type === 'text').map((p) => p.text ?? '').join(' '), blocks)
      break
    }
    case 'session/cancel': {
      const [pid, p] = [...pending.entries()][0] ?? []
      if (p?.onCancel) { p.onCancel(); pending.delete(pid) }
      break
    }
    case 'authenticate': reply(id, {}); break
    default:
      if (id !== undefined) fail(id, -32601, `Method not found: ${method}`)
  }
})
rl.on('close', () => { log('stdin EOF → exit'); process.exit(0) })
