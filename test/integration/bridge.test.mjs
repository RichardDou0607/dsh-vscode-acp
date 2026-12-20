import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocket } from 'ws'
import { mkdtempSync, writeFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attachBridgeServer } from '../../src/bridge/server.js'
import { startIdeMcpServer } from '../../src/ide-mcp/server.js'
import { createLogger } from '../../src/log.js'
import { BRIDGE } from '../../src/shared/protocol.js'
import { createClient, apply } from '../../companion/dsh-vscode-bridge/index.js'

const quiet = () => createLogger({ sink: () => {}, trace: false })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (predicate, ms = 5_000, label = 'condition') => {
  const t0 = Date.now()
  while (!predicate()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${label}`); await sleep(10) }
}

/** A raw ws client that records messages and close codes. */
function rawClient(url) {
  const ws = new WebSocket(url)
  const messages = []
  let closed = null
  ws.on('message', (data) => messages.push(JSON.parse(String(data))))
  const closedP = new Promise((r) => ws.on('close', (code, reason) => { closed = { code, reason: String(reason) }; r(closed) }))
  const opened = new Promise((r, j) => { ws.on('open', r); ws.on('error', j) })
  const next = async (type, ms = 5_000) => { await waitFor(() => messages.some((m) => m.type === type), ms, type); return messages.find((m) => m.type === type) }
  return { ws, messages, opened, closedP, get closed() { return closed }, next }
}

async function fixture() {
  const log = quiet()
  const mcp = await startIdeMcpServer({ port: 0, token: 'tok-1', tools: [], log })
  const received = { questions: [], expired: [], changes: [], compacted: [], connections: 0, disconnections: 0 }
  const bridge = attachBridgeServer(mcp.server, {
    token: 'tok-1', log,
    onQuestion: (m) => received.questions.push(m),
    onQuestionExpired: (m) => received.expired.push(m),
    onChanges: (m) => received.changes.push(m),
    onCompacted: (m) => received.compacted.push(m),
    onConnection: () => { received.connections += 1 },
    onDisconnect: () => { received.disconnections += 1 },
  })
  return { mcp, bridge, received, close: async () => { await bridge.close(); await mcp.close() } }
}

test('bridge server: wrong token or a non-hello first frame is refused with 4401; hello → welcome', async () => {
  const f = await fixture()
  try {
    const bad = rawClient(f.bridge.url)
    await bad.opened
    bad.ws.send(JSON.stringify({ type: BRIDGE.HELLO, token: 'wrong' }))
    const closed = await bad.closedP
    assert.equal(closed.code, 4401)
    assert.equal(f.bridge.connected, false)

    const rude = rawClient(f.bridge.url)
    await rude.opened
    rude.ws.send(JSON.stringify({ type: BRIDGE.QUESTION, requestId: 'x' }))
    assert.equal((await rude.closedP).code, 4401)

    const ok = rawClient(f.bridge.url)
    await ok.opened
    ok.ws.send(JSON.stringify({ type: BRIDGE.HELLO, token: 'tok-1', pid: 42, version: '0.3.0-rc.4', protocol: 1 }))
    const welcome = await ok.next(BRIDGE.WELCOME)
    assert.equal(welcome.protocol, 1)
    await waitFor(() => f.bridge.connected)
    assert.equal(f.received.connections, 1)
    ok.ws.close(1000)
    await waitFor(() => !f.bridge.connected)
    assert.equal(f.received.disconnections, 1)
  } finally { await f.close() }
})

test('bridge server: question / question-expired / changes are routed, answers reach the companion, foreign upgrades are dropped', async () => {
  const f = await fixture()
  try {
    const c = rawClient(f.bridge.url)
    await c.opened
    c.ws.send(JSON.stringify({ type: BRIDGE.HELLO, token: 'tok-1' }))
    await c.next(BRIDGE.WELCOME)
    c.ws.send(JSON.stringify({ type: BRIDGE.QUESTION, requestId: 'q1', sessionId: 's', questions: [{ id: 'a', question: '?' }] }))
    c.ws.send(JSON.stringify({ type: BRIDGE.QUESTION_EXPIRED, requestId: 'q1', sessionId: 's' }))
    c.ws.send(JSON.stringify({ type: BRIDGE.CHANGES, sessionId: 's', seq: 3, files: [{ path: '/w/a.ts' }] }))
    c.ws.send('not json')
    c.ws.send(JSON.stringify({ type: 'unknown-kind' }))
    await waitFor(() => f.received.questions.length === 1 && f.received.expired.length === 1 && f.received.changes.length === 1)
    assert.equal(f.received.questions[0].requestId, 'q1')
    assert.equal(f.received.changes[0].files[0].path, '/w/a.ts')
    assert.equal(f.bridge.answer('q1', [{ id: 'a', selected: ['yes'] }]), 1, 'one connected companion received it')
    const answer = await c.next(BRIDGE.ANSWER)
    assert.deepEqual(answer, { type: BRIDGE.ANSWER, requestId: 'q1', answers: [{ id: 'a', selected: ['yes'] }] })
    // A different upgrade path is not ours: the socket is destroyed and nothing crashes.
    const foreign = rawClient(f.bridge.url.replace('/bridge', '/other'))
    await assert.rejects(foreign.opened)
    assert.equal(f.bridge.foreignUpgrades, 1)
  } finally { await f.close() }
})

test('companion client: connects with hello, ask() resolves with the extension answer, ask() while disconnected rejects', async () => {
  const f = await fixture()
  let client
  try {
    client = createClient({ url: f.bridge.url, token: 'tok-1', log: quiet(), reconnectMs: 50 })
    client.start()
    await waitFor(() => client.connected, 5_000, 'client connected')
    const pending = client.ask({ requestId: 'q9', sessionId: 's', callId: null, questions: [{ id: 'a', question: '?' }], intent: null, timed: false })
    await waitFor(() => f.received.questions.length === 1)
    assert.equal(f.received.questions[0].requestId, 'q9')
    assert.equal(f.received.questions[0].questions[0].question, '?')
    f.bridge.answer('q9', [{ id: 'a', selected: ['B'] }])
    assert.deepEqual(await pending, [{ id: 'a', selected: ['B'] }])
    await f.bridge.close()
    await waitFor(() => !client.connected, 3_000, 'client noticed disconnect')
    await assert.rejects(client.ask({ requestId: 'q10', sessionId: 's', callId: null, questions: [], intent: null, timed: false }), /not connected/)
  } finally { client?.stop(); await f.close().catch(() => {}) }
})

/** Minimal cordis-like context for exercising apply(). */
function fakeCtx(overrides = {}) {
  const handlers = new Map()
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    effect(fn) { return fn() },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
    get(name) { return overrides[name] },
    handlers,
  }
}

test('companion apply(): forwards user-questions/request when connected and resolves with the answer; calls next() when not', async () => {
  const f = await fixture()
  const prevUrl = process.env.DSH_VSCODE_BRIDGE_URL, prevToken = process.env.DSH_VSCODE_BRIDGE_TOKEN
  process.env.DSH_VSCODE_BRIDGE_URL = f.bridge.url
  process.env.DSH_VSCODE_BRIDGE_TOKEN = 'tok-1'
  const ctx = fakeCtx({ workspaceChanges: { summary: (sessionId, seq) => (seq === 7 ? { files: [{ path: '/w/x.ts', display: 'x.ts' }] } : undefined) } })
  try {
    apply(ctx, {})
    const handler = ctx.handlers.get('user-questions/request')
    assert.equal(typeof handler, 'function')
    await waitFor(() => f.bridge.connected, 5_000, 'plugin connected')
    let nextCalled = 0
    const request = { agent: { id: 'sess-1' }, questions: [{ id: 'q1', question: 'Pick', detail: 'd', header: 'H', options: [{ label: 'A', description: 'a' }, { label: 'B' }], multiSelect: false }], wait: { callId: 'call_7', timed: true }, timeout: { id: 't' }, signal: new AbortController().signal }
    const outcome = handler(request, async () => { nextCalled += 1; return { answers: [] } })
    await waitFor(() => f.received.questions.length === 1)
    const forwarded = f.received.questions[0]
    assert.equal(forwarded.requestId, 'call_7', 'timed asks are keyed by the tool call id')
    assert.equal(forwarded.sessionId, 'sess-1')
    assert.equal(forwarded.timed, true)
    assert.deepEqual(forwarded.questions[0].options, [{ label: 'A', description: 'a' }, { label: 'B', description: null }])
    f.bridge.answer('call_7', [{ id: 'q1', selected: ['A'] }])
    assert.deepEqual(await outcome, { answers: [{ id: 'q1', selected: ['A'] }] })
    assert.equal(nextCalled, 0)
    // workspace/changes → forwarded with the recorder's summary
    ctx.handlers.get('session/event')({ header: { id: 'sess-1' } }, { type: 'workspace/changes', seq: 7 })
    await waitFor(() => f.received.changes.length === 1)
    assert.deepEqual(f.received.changes[0], { type: BRIDGE.CHANGES, sessionId: 'sess-1', seq: 7, files: [{ path: '/w/x.ts', display: 'x.ts' }] })
    // Abort of the runtime signal (timeout/cancel) → expired notice + the dangling ask settles empty
    const ctrl = new AbortController()
    const outcome2 = handler({ agent: { id: 'sess-1' }, questions: [{ id: 'q2', question: 'Timed?' }], signal: ctrl.signal }, async () => ({ answers: [] }))
    await waitFor(() => f.received.questions.length === 2)
    ctrl.abort(Object.assign(new Error('timed out'), { code: 'ASK_TIMED_OUT' }))
    assert.deepEqual(await outcome2, { answers: [{ id: 'q2', selected: [] }] })
    await waitFor(() => f.received.expired.length >= 1)
    assert.equal(f.received.expired.at(-1).reason, 'ASK_TIMED_OUT')
  } finally {
    process.env.DSH_VSCODE_BRIDGE_URL = prevUrl; process.env.DSH_VSCODE_BRIDGE_TOKEN = prevToken
    if (prevUrl === undefined) delete process.env.DSH_VSCODE_BRIDGE_URL
    if (prevToken === undefined) delete process.env.DSH_VSCODE_BRIDGE_TOKEN
    for (const [, h] of ctx.handlers) { /* plugins dispose through ctx.effect; nothing else to tear down */ }
    await f.close()
  }
})

test('companion apply(): inert without the environment; next() is used while the extension is unreachable', async () => {
  const prevUrl = process.env.DSH_VSCODE_BRIDGE_URL, prevToken = process.env.DSH_VSCODE_BRIDGE_TOKEN
  delete process.env.DSH_VSCODE_BRIDGE_URL; delete process.env.DSH_VSCODE_BRIDGE_TOKEN
  try {
    const inert = fakeCtx()
    apply(inert, {})
    assert.equal(inert.handlers.size, 0, 'no listeners registered when not launched by the extension')
    process.env.DSH_VSCODE_BRIDGE_URL = 'ws://127.0.0.1:9/bridge'
    process.env.DSH_VSCODE_BRIDGE_TOKEN = 't'
    const ctx = fakeCtx({})
    apply(ctx, { reconnectMs: 50 })
    const handler = ctx.handlers.get('user-questions/request')
    let nextCalled = 0
    const result = await handler({ agent: { id: 's' }, questions: [] }, async () => { nextCalled += 1; return { answers: [{ id: 'x', selected: [] }] } })
    assert.equal(nextCalled, 1, 'falls through to the next answerer (plain acp behaviour)')
    assert.deepEqual(result, { answers: [{ id: 'x', selected: [] }] })
  } finally {
    process.env.DSH_VSCODE_BRIDGE_URL = prevUrl; process.env.DSH_VSCODE_BRIDGE_TOKEN = prevToken
    if (prevUrl === undefined) delete process.env.DSH_VSCODE_BRIDGE_URL
    if (prevToken === undefined) delete process.env.DSH_VSCODE_BRIDGE_TOKEN
  }
})

test('companion apply(): files written during a turn are forwarded as changes at turn/end (added / modified / deleted)', async () => {
  const f = await fixture()
  const prevUrl = process.env.DSH_VSCODE_BRIDGE_URL, prevToken = process.env.DSH_VSCODE_BRIDGE_TOKEN
  process.env.DSH_VSCODE_BRIDGE_URL = f.bridge.url
  process.env.DSH_VSCODE_BRIDGE_TOKEN = 'tok-1'
  const cwd = mkdtempSync(join(tmpdir(), 'bridge-turn-'))
  writeFileSync(join(cwd, 'existing.txt'), 'v1')
  const ctx = fakeCtx({})
  try {
    apply(ctx, {})
    const onEvent = ctx.handlers.get('session/event')
    await waitFor(() => f.bridge.connected, 5_000, 'plugin connected')
    const session = { header: { id: 'sess-turn', cwd }, id: 'sess-turn' }
    onEvent(session, { type: 'turn/start', seq: 100, data: { turn: 1 } })
    writeFileSync(join(cwd, 'new.txt'), 'created by bash or a tool')
    writeFileSync(join(cwd, 'existing.txt'), 'v2 with more content')
    unlinkSync(join(cwd, 'existing.txt')) // modified then deleted within the turn → net effect: deleted
    onEvent(session, { type: 'turn/end', seq: 101, data: { turn: 1 } })
    await waitFor(() => f.received.changes.length === 1, 3_000, 'changes forwarded')
    assert.equal(f.received.changes[0].sessionId, 'sess-turn')
    assert.equal(f.received.changes[0].seq, 101)
    assert.deepEqual(f.received.changes[0].files.map((x) => [x.path, x.kind]), [['existing.txt', 'deleted'], ['new.txt', 'added']])
    // A turn with no changes forwards nothing; a turn/end without a start is ignored.
    onEvent(session, { type: 'turn/start', seq: 102, data: { turn: 2 } })
    onEvent(session, { type: 'turn/end', seq: 103, data: { turn: 2 } })
    onEvent(session, { type: 'turn/end', seq: 104, data: { turn: 3 } })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(f.received.changes.length, 1)
  } finally {
    process.env.DSH_VSCODE_BRIDGE_URL = prevUrl; process.env.DSH_VSCODE_BRIDGE_TOKEN = prevToken
    if (prevUrl === undefined) delete process.env.DSH_VSCODE_BRIDGE_URL
    if (prevToken === undefined) delete process.env.DSH_VSCODE_BRIDGE_TOKEN
    rmSync(cwd, { recursive: true, force: true })
    await f.close()
  }
})

test('bridge server: compact(requestId, sessionId) reaches the companion and compacted is routed back to the controller', async () => {
  const f = await fixture()
  try {
    const c = rawClient(f.bridge.url)
    await c.opened
    c.ws.send(JSON.stringify({ type: BRIDGE.HELLO, token: 'tok-1' }))
    await c.next(BRIDGE.WELCOME)
    assert.equal(f.bridge.compact('c-1', 'sess-9'), 1, 'one connected companion received it')
    assert.deepEqual(await c.next(BRIDGE.COMPACT), { type: BRIDGE.COMPACT, requestId: 'c-1', sessionId: 'sess-9' })
    c.ws.send(JSON.stringify({ type: BRIDGE.COMPACTED, requestId: 'c-1', sessionId: 'sess-9', ok: true, items: 3, tokens: 1200 }))
    await waitFor(() => f.received.compacted.length === 1)
    assert.deepEqual(f.received.compacted[0], { type: BRIDGE.COMPACTED, requestId: 'c-1', sessionId: 'sess-9', ok: true, items: 3, tokens: 1200 })
    c.ws.close(1000)
    await waitFor(() => !f.bridge.connected)
    assert.equal(f.bridge.compact('c-2', 'sess-9'), 0, 'nobody connected → 0')
  } finally { await f.close() }
})

test('companion apply(): a compact request runs compaction.compactNow for the session’s agent and reports items/tokens, the empty case, and ManualCompactionError codes', async () => {
  const f = await fixture()
  const prevUrl = process.env.DSH_VSCODE_BRIDGE_URL, prevToken = process.env.DSH_VSCODE_BRIDGE_TOKEN
  process.env.DSH_VSCODE_BRIDGE_URL = f.bridge.url
  process.env.DSH_VSCODE_BRIDGE_TOKEN = 'tok-1'
  const calls = []
  const ctx = fakeCtx({
    agents: { get: (id) => (id === 'sess-1' ? { id: 'agent-1' } : id === 'sess-busy' ? { id: 'agent-busy' } : id === 'sess-empty' ? { id: 'agent-empty' } : null) },
    compaction: {
      compactNow: async (agent, signal, sourceCommandId) => {
        calls.push({ agent: agent.id, sourceCommandId })
        if (agent.id === 'agent-busy') throw Object.assign(new Error('busy'), { code: 'busy' })
        if (agent.id === 'agent-empty') return null
        return { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 1200 }
      },
    },
  })
  try {
    apply(ctx, {})
    await waitFor(() => f.bridge.connected, 5_000, 'plugin connected')
    f.bridge.compact('c-1', 'sess-1')
    f.bridge.compact('c-2', 'sess-busy')
    f.bridge.compact('c-3', 'sess-empty')
    f.bridge.compact('c-4', 'sess-unknown')
    await waitFor(() => f.received.compacted.length === 4)
    const byId = Object.fromEntries(f.received.compacted.map((m) => [m.requestId, m]))
    assert.deepEqual(pick(byId['c-1'], ['type', 'requestId', 'sessionId', 'ok', 'items', 'tokens']), { type: BRIDGE.COMPACTED, requestId: 'c-1', sessionId: 'sess-1', ok: true, items: 3, tokens: 1200 })
    assert.equal(byId['c-2'].ok, false)
    assert.equal(byId['c-2'].code, 'busy', 'ManualCompactionError codes travel unchanged so the host can localize them')
    assert.equal(byId['c-3'].ok, true)
    assert.equal(byId['c-3'].empty, true, 'compactNow() → null means nothing to compact')
    assert.equal(byId['c-4'].ok, false)
    assert.equal(byId['c-4'].code, 'no-agent')
    assert.deepEqual(calls.map((c) => c.agent), ['agent-1', 'agent-busy', 'agent-empty'], 'the seam is only called for sessions with an agent')
    assert.equal(calls[0].sourceCommandId, 'dsh-vscode-acp:compact')
  } finally {
    process.env.DSH_VSCODE_BRIDGE_URL = prevUrl; process.env.DSH_VSCODE_BRIDGE_TOKEN = prevToken
    if (prevUrl === undefined) delete process.env.DSH_VSCODE_BRIDGE_URL
    if (prevToken === undefined) delete process.env.DSH_VSCODE_BRIDGE_TOKEN
    await f.close()
  }
})

function pick(object, keys) {
  return Object.fromEntries(keys.map((k) => [k, object[k]]))
}
