/**
 * Mock extension host for dev.html (never bundled: index.html does not load it).
 *
 * Installs `window.__DSH_MOCK__` and a fake `acquireVsCodeApi` BEFORE the webview
 * bundle runs, answers `ready` with canned traffic (snapshot with four tabs, runtime,
 * sessions, toast) and echoes the webview's messages with believable state changes.
 * Every posted message is appended to <pre id="mock-log">.
 *
 * Tabs cover the card states: active tab = open question (2 sub-questions) + answered
 * + expired + changed files; tab 3 = approval-intent + plan-review open questions
 * (stacked); tab 4 = pending permission. `stress(n)` is the Phase 3 perf hook.
 */
(() => {
  'use strict'

  const $ = (id) => document.getElementById(id)
  const logEl = $('mock-log')
  const frame = $('dev-frame')
  const lines = []
  /** Captured page errors so layout assertions can prove the UI booted cleanly. */
  const errors = []
  window.addEventListener('error', (e) => errors.push(String(e.message || e.error || e)))
  window.addEventListener('unhandledrejection', (e) => errors.push(`unhandledrejection: ${String(e.reason)}`))

  const record = (dir, msg) => {
    lines.push(`${dir} ${JSON.stringify(msg)}`)
    if (lines.length > 300) lines.shift()
    if (logEl) logEl.textContent = lines.join('\n') + '\n'
  }

  // ---------------------------------------------------------------------------
  // Canned state (shapes: docs/webview-protocol.md)
  // ---------------------------------------------------------------------------
  const CWD = '/Users/richard_dou/Desktop/插件工厂/dsh-vscode-acp'
  // Active editor states cycled by the harness "File" button (null = no editor).
  const ACTIVE_FILES = [
    { path: `${CWD}/webview/src/App.jsx`, line: 12, hasSelection: true, selectionLines: 4, lines: 600, bytes: 24000 },
    { path: `${CWD}/webview/src/components/Composer.jsx`, line: 40, hasSelection: false, selectionLines: 0, lines: 300, bytes: 12000 },
    null,
  ]
  const CONFIG_OPTIONS = [
    {
      id: 'model',
      name: 'Model',
      currentValue: 'deepseek-chat',
      options: [
        { value: 'deepseek-chat', name: 'DeepSeek V3.2 (chat)', groupName: 'DeepSeek' },
        { value: 'deepseek-reasoner', name: 'DeepSeek R1 (reasoner)', groupName: 'DeepSeek' },
        { value: 'dsh-agent', name: 'DSH Agent (profile default)', groupName: 'DSH' },
        { value: 'deepseek-chat-alt', name: 'DeepSeek V3.2 (chat)', groupName: 'Other provider' }, // same name, another provider → one row
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'low', description: 'Fast answers' },
        { value: 'high', name: 'high', description: 'More thinking' },
      ],
    },
  ]
  const config = (model, effort) => ({ options: CONFIG_OPTIONS, model, effort })
  const usage = (used, size = 200000) => ({ used, size })

  // --- questions (ask_user_question forwarded by the companion) ---
  const OPEN_QUESTION = {
    requestId: 'qq-open-1',
    callId: 'call-q1',
    status: 'open',
    intent: null,
    questions: [
      {
        id: 'q-strategy',
        header: 'Approach',
        question: 'Which strategy should I use for the **bridge handshake**?',
        detail:
          'Option A reuses the existing `hello` frame and adds a `protocol` field.\nOption B introduces a `handshake` frame pair.\n\nBoth stay backwards compatible because the companion already ignores unknown frames; the token check in src/bridge/server.js:50 runs first either way.',
        options: [
          { label: 'Extend hello', description: 'Add `protocol` to the existing **hello** frame. Smallest change, no new frame type.' },
          { label: 'Dedicated handshake', description: 'New `handshake` request/response pair before `hello`. More explicit, slightly more code.' },
          { label: 'No handshake', description: 'Keep the current behaviour and rely on the token check alone.' },
        ],
        multiSelect: false,
      },
      {
        id: 'q-scope',
        header: 'Scope',
        question: 'Which parts should the first cut cover? Pick any that apply.',
        detail: null,
        options: [
          { label: 'Questions', description: 'Forward `ask_user_question` and render the card.' },
          { label: 'Changed files', description: 'Forward `workspace/changes` and show the chip.' },
        ],
        multiSelect: true,
      },
    ],
    answer: null,
  }
  const ANSWERED_QUESTION = {
    requestId: 'qq-answered-1',
    callId: 'call-q0',
    status: 'answered',
    intent: null,
    questions: [
      { id: 'q-lang', header: null, question: 'Which language should the docs use?', detail: null, options: [{ label: 'English', description: null }, { label: 'Chinese', description: null }], multiSelect: false },
    ],
    answer: [{ id: 'q-lang', selected: ['English'] }],
  }
  const EXPIRED_QUESTION = {
    requestId: 'qq-expired-1',
    callId: 'call-qx',
    status: 'expired',
    intent: null,
    questions: [
      { id: 'q-timeout', header: null, question: 'Should I also update the troubleshooting page?', detail: null, options: [{ label: 'Yes', description: null }, { label: 'No', description: null }], multiSelect: false },
    ],
    answer: null,
  }
  const APPROVAL_QUESTION = {
    requestId: 'qq-approval-1',
    callId: 'call-qa',
    status: 'open',
    intent: { kind: 'approval', approve: 'Approve', reject: 'Reject', remember: { label: "Don't ask again for this session", approve: 'Approve and remember', reject: 'Reject and remember' }, display: { title: 'Run the migration script?' } },
    questions: [
      {
        id: 'q-approve',
        header: null,
        question: 'The agent wants to run `scripts/migrate.js` against the workspace index.',
        detail: 'The script rewrites `~/.dsh/sessions/index.json` in place and keeps a `.bak` copy. It runs for about two seconds and touches nothing else.',
        options: [
          { label: 'Approve', description: null },
          { label: 'Reject', description: null },
        ],
        multiSelect: false,
      },
    ],
    answer: null,
  }
  const PLAN_QUESTION = {
    requestId: 'qq-plan-1',
    callId: 'call-qp',
    status: 'open',
    intent: { kind: 'plan-review', approve: 'Approve plan', display: { title: 'Review the plan' } },
    questions: [
      {
        id: 'q-plan',
        header: null,
        question: 'Plan for the handshake refactor — approve to proceed.',
        detail: '1. **Companion**: send `protocol: 2` in `hello`.\n2. **Extension**: validate it in `src/bridge/server.js`; fall back to protocol 1.\n3. **Tests**: add a contract probe for the negotiation.\n\n```js\nconst hello = { type: BRIDGE.HELLO, protocol: 2, token }\n```',
        options: [
          { label: 'Approve plan', description: null },
          { label: 'Reject', description: null },
        ],
        multiSelect: false,
      },
    ],
    answer: null,
  }

  const askTool = (id, callId, title, status) => ({ kind: 'tool', id, toolCallId: callId, title, status, input: '{"questions":1}', output: status === 'in_progress' ? [] : ['answered'], cancelled: false })

  const STREAMING_TAB = {
    tabId: 'tab-1',
    sessionId: 'sess-1',
    title: 'Build the webview',
    cwd: CWD,
    status: 'streaming',
    items: [
      {
        kind: 'user',
        id: 'u-1',
        text: 'Build the Preact chat webview described in docs/webview-protocol.md. Keep every color on VS Code theme variables.',
        attachments: [{ path: 'docs/webview-protocol.md', lines: null, kind: 'file' }],
      },
      {
        kind: 'thought',
        id: 'th-1',
        messageId: 'm-1',
        text: 'The protocol is state, not deltas, so the UI needs a tiny reducer that replaces tabs wholesale and keeps drafts by tabId.\nThen: App layout, Message/Thought/ToolCard/PermissionCard, UsageBar, Picker, Tabs, Banner, SessionPicker.\nThe composer must stay pinned while the stream scrolls.',
        partial: false,
      },
      {
        kind: 'tool',
        id: 'tool-1',
        toolCallId: 'call-1',
        title: 'Read file docs/webview-protocol.md',
        status: 'completed',
        input: '{"path":"docs/webview-protocol.md"}',
        output: [
          '## Webview ⇄ extension-host protocol',
          '',
          'Single source of truth for the postMessage contract between the Preact chat UI',
          '(`webview/`) and the extension host (`src/webview/bridge.js`).',
          'Messages are **state, not deltas**: the UI renders `tab` objects as given…',
        ],
        cancelled: false,
      },
      {
        kind: 'tool',
        id: 'tool-2',
        toolCallId: 'call-2',
        title: 'Grep: acquireVsCodeApi (webview/)',
        status: 'in_progress',
        input: '{"pattern":"acquireVsCodeApi","path":"webview"}',
        output: [],
        cancelled: false,
      },
      {
        kind: 'assistant',
        id: 'a-1',
        messageId: 'm-2',
        text: "Here's the layout I'm going with:\n\n1. **Runtime banner** — only when `runtime.banner` is non-null.\n2. **Tab strip** — rendered when there is more than one tab (docs/webview-protocol.md:37).\n3. **Stream** — the one flex child that scrolls; the composer stays pinned.\n\n```jsx\n<App>\n  <Banner />\n  <Tabs />\n  <Stream />\n  <Composer />\n</App>\n",
        partial: true,
      },
    ],
    permissions: [],
    questions: [],
    changedFiles: [],
    usage: usage(148000),
    config: config('deepseek-reasoner', 'high'),
    error: null,
    lastStopReason: null,
    notice: 'Session resumed. Earlier messages are not replayed by ACP.',
  }
// A completed message that exercises the markdown renderer: heading, GFM table, lists/tasks, quote, math.
const RICH_ITEM = {
  kind: 'assistant',
  id: 'a-rich',
  messageId: 'm-rich',
  partial: false,
  text: [
    '## Rendering check',
    '',
    'Inline math $a^2 + b^2 = c^2$ and a display one:',
    '',
    '$$',
    '\\int_0^1 x^2\\,dx = \\frac{1}{3}',
    '$$',
    '',
    '| File | Lines | Status |',
    '|:-----|------:|:------:|',
    '| `src/controller.js` | 915 | **done** |',
    '| `webview/styles.css` | 1900 | wip |',
    '',
    '1. First',
    '2. Second with $e = mc^2$',
    '',
    '- [x] shipped',
    '- [ ] pending',
    '',
    '> Quoted *text* with a path: src/acp/client.js:12',
    '',
    '---',
    '',
    'After the rule.',
  ].join('\n'),
}
STREAMING_TAB.items.splice(STREAMING_TAB.items.length - 1, 0, RICH_ITEM)

  /** Shared conversation for the question tab and the permission tab. */
  const SPIKE_ITEMS = [
    {
      kind: 'user',
      id: 'u-2',
      text: 'Summarize what the Phase 0 spike proved, then remove the scratch workspace under spike/tmp.',
      attachments: [
        { path: 'spike/REPORT.md', lines: 8, kind: 'selection' },
        { path: 'package.json', lines: null, kind: 'file' },
      ],
    },
    {
      kind: 'thought',
      id: 'th-2',
      messageId: 'm-3',
      text: 'Two steps: summarize spike/REPORT.md, then delete spike/tmp. Read the report first and check what is inside before deleting anything.',
      partial: false,
    },
    {
      kind: 'tool',
      id: 'tool-3',
      toolCallId: 'call-3',
      title: 'Read file spike/REPORT.md',
      status: 'completed',
      input: '{"path":"spike/REPORT.md"}',
      output: ['# ACP probe report', '', '| probe | steps | result |', '| --- | --- | --- |', '| full | 20 | 20/20 |', '| edge | 6 | 6/6 |', '| patch-mcp | 9 | 9/9 |'],
      cancelled: false,
    },
    {
      kind: 'assistant',
      id: 'a-2',
      messageId: 'm-4',
      text: 'The spike proved the whole loop against **dsh 0.3.0-rc.4**:\n\n- `initialize` negotiates protocol 1 and advertises `session/list`, `resume` and `close` (src/shared/protocol.js:5).\n- stdout stays clean: zero non-JSON lines across every process.\n- Cancelling a multi-step turn yields `stopReason: "cancelled"` and the aborted tool shows as **cancelled**, not failed.\n\nDocs: [ACP spec](https://agentclientprotocol.com) and the local notes in PLAN.md:119.\n\nNext I\'ll check what is in `spike/tmp` before removing it.',
      partial: false,
    },
    {
      kind: 'user',
      id: 'u-3',
      text: 'Good. Delete spike/tmp — it only holds probe scratch files. Then summarize the protocol in one paragraph.',
    },
    {
      kind: 'tool',
      id: 'tool-4',
      toolCallId: 'call-5',
      title: 'Bash: npm run contract',
      status: 'failed',
      input: '{"command":"npm run contract"}',
      output: ['Error: tool call aborted'],
      cancelled: true,
    },
  ]

  /** Active tab: an open question (2 sub-questions), an answered and an expired one, plus changed files. */
  const QUESTION_TAB = {
    tabId: 'tab-2',
    sessionId: 'sess-2',
    title: 'Clean up the spike workspace',
    cwd: CWD,
    status: 'awaiting_permission',
    items: [
      ...SPIKE_ITEMS,
      askTool('tool-q0', 'call-q0', 'ask_user_question: docs language', 'completed'),
      askTool('tool-qx', 'call-qx', 'ask_user_question: troubleshooting page', 'completed'),
      askTool('tool-q1', 'call-q1', 'ask_user_question: bridge strategy', 'in_progress'),
    ],
    permissions: [],
    questions: [ANSWERED_QUESTION, EXPIRED_QUESTION, OPEN_QUESTION],
    changedFiles: [
      { path: `${CWD}/src/bridge/server.js`, display: 'src/bridge/server.js', kind: 'modified' },
      { path: `${CWD}/docs/webview-protocol.md`, display: 'docs/webview-protocol.md', kind: 'added' },
      { path: `${CWD}/webview/src/components/QuestionCard.jsx`, display: 'webview/src/components/QuestionCard.jsx', kind: 'deleted' },
    ],
    usage: usage(84000),
    config: config('deepseek-chat', 'low'),
    error: null,
    lastStopReason: 'end_turn',
    notice: 'Reconnected.',
  }

  /** Approval intent, open (the card fits the stream, so it exercises the "no sticky at the bottom" path). */
  const APPROVAL_TAB = {
    tabId: 'tab-3',
    sessionId: 'sess-3',
    title: 'Run the migration script',
    cwd: CWD,
    status: 'awaiting_permission',
    items: [
      ...SPIKE_ITEMS,
      { kind: 'user', id: 'u-4', text: 'Refactor the companion handshake so both sides negotiate the protocol version. Then run the migration script.' },
      { kind: 'thought', id: 'th-3', messageId: 'm-5', text: 'Negotiation first, then the migration needs explicit approval because it rewrites the session index.', partial: false },
      askTool('tool-qa', 'call-qa', 'ask_user_question: run migration', 'in_progress'),
    ],
    permissions: [],
    questions: [APPROVAL_QUESTION],
    changedFiles: [{ path: `${CWD}/src/bridge/server.js`, display: 'src/bridge/server.js', kind: 'modified' }],
    usage: usage(31000),
    config: config('deepseek-chat', 'high'),
    error: null,
    lastStopReason: null,
    notice: null,
  }

  /** Plan-review intent, open: the card renders the plan (`detail`) above the approve button. */
  const PLAN_TAB = {
    tabId: 'tab-5',
    sessionId: 'sess-5',
    title: 'Review the handshake plan',
    cwd: CWD,
    status: 'awaiting_permission',
    items: [
      { kind: 'user', id: 'u-5', text: 'Draft a plan for the handshake refactor and wait for my review before touching any file.' },
      askTool('tool-qp', 'call-qp', 'ask_user_question: review plan', 'in_progress'),
    ],
    permissions: [],
    questions: [PLAN_QUESTION],
    changedFiles: [],
    usage: usage(18000),
    config: config('deepseek-reasoner', 'high'),
    error: null,
    lastStopReason: null,
    notice: null,
  }

  const PERMISSION = {
    requestId: 'req-1',
    toolCallId: 'call-7',
    title: 'Bash: rm -rf spike/tmp',
    input: JSON.stringify({ command: 'rm -rf spike/tmp', cwd: CWD }, null, 2),
    options: [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
    ],
  }
  const PERMISSION_TAB = {
    tabId: 'tab-4',
    sessionId: 'sess-4',
    title: 'Remove the probe scratch files',
    cwd: CWD,
    status: 'awaiting_permission',
    items: [
      ...SPIKE_ITEMS,
      { kind: 'tool', id: 'tool-5', toolCallId: 'call-7', title: 'Bash: rm -rf spike/tmp', status: 'in_progress', input: '{"command":"rm -rf spike/tmp"}', output: [], cancelled: false },
    ],
    permissions: [PERMISSION],
    questions: [],
    changedFiles: [],
    usage: usage(84000),
    config: config('deepseek-chat', 'low'),
    error: null,
    lastStopReason: 'end_turn',
    notice: 'Reconnected.',
  }

  const tabs = [STREAMING_TAB, QUESTION_TAB, APPROVAL_TAB, PERMISSION_TAB, PLAN_TAB]
  for (const tb of tabs) {
    tb.attachActiveFile = true // composer carries the active editor file (chip × turns it off)
    tb.pendingConfig = {} // choices made before the session existed
  }
  // `dev.html#tab=tab-1` starts on another tab (tab-1 = streaming, no sticky card → clean composer audits).
  const initialTab = new URLSearchParams(location.hash.replace(/^#/, '')).get('tab')
  let activeTabId = tabs.some((t) => t.tabId === initialTab) ? initialTab : 'tab-2'
  // `dev.html#menu=model|mode` opens a composer menu once the snapshot has rendered (screenshots / audits cannot click).
  const initialMenu = new URLSearchParams(location.hash.replace(/^#/, '')).get('menu')
  if (initialMenu === 'model' || initialMenu === 'mode') {
    setTimeout(() => document.querySelector(initialMenu === 'model' ? '.model-pill' : '.perm-chip')?.click(), 150)
  }
  const BRIDGE_STATES = ['connected', 'disconnected', 'unavailable']
  let runtime = { state: 'ready', attempt: 0, version: '0.3.0-rc.4', source: 'desktop', banner: null, bridge: 'connected' }
  // Global history (every folder the extension has seen): folder = basename(cwd); updatedAt = ms epoch (null = unknown).
  const MIN = 60 * 1000
  const HOUR = 60 * MIN
  const DAY = 24 * HOUR
  const at = (ago) => Date.now() - ago
  const sessions = [
    { sessionId: 'sess-1', cwd: CWD, folder: 'dsh-vscode-acp', title: 'Build the webview', open: true, updatedAt: at(20 * 1000) },
    // every open tab is in the global history (open = true), like the real host
    { sessionId: 'sess-2', cwd: CWD, folder: 'dsh-vscode-acp', title: 'Clean up the spike workspace', open: true, updatedAt: at(5 * MIN) },
    { sessionId: 'sess-3', cwd: CWD, folder: 'dsh-vscode-acp', title: 'Run the migration script', open: true, updatedAt: at(8 * MIN) },
    { sessionId: 'sess-4', cwd: CWD, folder: 'dsh-vscode-acp', title: 'Remove the probe scratch files', open: true, updatedAt: at(11 * MIN) },
    { sessionId: 'sess-5', cwd: CWD, folder: 'dsh-vscode-acp', title: 'Review the handshake plan', open: true, updatedAt: at(14 * MIN) },
    { sessionId: 'sess-9a', cwd: CWD, folder: 'dsh-vscode-acp', title: 'Why does session/list omit the active session?', open: false, updatedAt: at(3 * MIN) },
    { sessionId: 'sess-7c', cwd: '/Users/richard_dou/Projects/other', folder: 'other', title: 'Add the IDE MCP server', open: false, updatedAt: at(1 * DAY + 2 * HOUR) },
    { sessionId: 'sess-3b', cwd: '/Users/richard_dou/Desktop/插件工厂/research', folder: 'research', title: 'Claude Code IDE protocol notes', open: false, updatedAt: at(26 * HOUR) },
    { sessionId: 'sess-5d', cwd: '/Users/richard_dou/Desktop/插件工厂/research', folder: 'research', title: 'ZCode statusline ecosystem', open: false, updatedAt: at(4 * DAY) },
    { sessionId: 'sess-2e', cwd: '/Users/richard_dou/Desktop/插件工厂', folder: '插件工厂', title: 'Plan the plugin factory layout', open: false, updatedAt: null },
    { sessionId: 'sess-8f', cwd: '/Users/richard_dou/Desktop/插件工厂', folder: '插件工厂', title: 'Review PLAN.md phases', open: false, updatedAt: at(2 * HOUR) },
    { sessionId: 'sess-4a', cwd: '/Users/richard_dou/Desktop/插件工厂/research', folder: 'research', title: 'Software engineering standards', open: false, updatedAt: at(12 * DAY) },
  ]
  // Resuming a closed session moves it into a tab (open = true).
  // imagePrompts = the runtime's `promptCapabilities.image` (decided at initialize from the profile's default model).
  let settings = { permissionMode: 'ask', attachOpenFile: true, attachSelection: true, locale: 'en', theme: 'auto', cachedConfigOptions: CONFIG_OPTIONS, activeFile: ACTIVE_FILES[0], imagePrompts: true }

  // ---------------------------------------------------------------------------
  // Transport
  // ---------------------------------------------------------------------------
  const send = (msg) => {
    record('→', msg)
    window.postMessage(msg, '*') // async like the real bridge (and a structured clone)
  }

  const findTab = (tabId) => tabs.find((t) => t.tabId === tabId)

  const patchTab = (tabId, update) => {
    const index = tabs.findIndex((t) => t.tabId === tabId)
    if (index === -1) return null
    const next = update(tabs[index])
    tabs[index] = next
    send({ type: 'patch', tab: next })
    return next
  }

  const snapshot = () => send({ type: 'snapshot', runtime, tabs, activeTabId, sessions, settings })

  /** Stress (PLAN Phase 3 perf): replace the active tab's items with `n` synthetic ones and post a full snapshot. */
  const stress = (n = 1000) => {
    const tab = tabs.find((t) => t.tabId === activeTabId) ?? tabs[0]
    const items = []
    for (let i = 0; i < n; i++) {
      const k = i % 4
      if (k === 0) items.push({ kind: 'user', id: `su-${i}`, text: `Question ${i}: summarize module ${i} and list its public API.` })
      else if (k === 1) items.push({ kind: 'assistant', id: `sa-${i}`, messageId: `sm-${i}`, text: `Answer ${i}: the module exports \`run${i}\`, see src/mod${i}.ts:${(i % 200) + 1} for details.`, partial: false })
      else if (k === 2) items.push({ kind: 'tool', id: `st-${i}`, toolCallId: `sc-${i}`, title: `Read file src/mod${i}.ts`, status: 'completed', input: `{"path":"src/mod${i}.ts"}`, output: [`export function run${i}() { return ${i} }`], cancelled: false })
      else items.push({ kind: 'thought', id: `sth-${i}`, messageId: `stm-${i}`, text: `Thinking about step ${i}…`, partial: false })
    }
    tab.items = items
    tab.status = 'idle'
    tab.notice = null
    tab.permissions = []
    tab.questions = []
    tab.changedFiles = []
    snapshot()
    return items.length
  }

  const toast = (level, text) => send({ type: 'toast', level, text })

  const replay = () => {
    snapshot()
    setTimeout(() => send({ type: 'runtime', runtime }), 40)
    setTimeout(() => send({ type: 'sessions', sessions }), 80)
    setTimeout(() => toast('info', 'Runtime ready · dsh 0.3.0-rc.4 (desktop)'), 250)
  }

  /** A tab is "awaiting" while a permission or an open question is pending; otherwise the turn continues streaming. */
  const statusAfter = (t) =>
    t.permissions.length || t.questions.some((q) => q.status === 'open') ? 'awaiting_permission' : t.status === 'awaiting_permission' ? 'streaming' : t.status

  // ---------------------------------------------------------------------------
  // Webview → host handlers (believable state changes, no real runtime)
  // ---------------------------------------------------------------------------
  let seq = 0

  const handle = (msg) => {
    record('←', msg)
    switch (msg?.type) {
      case 'ready':
        replay()
        break
      case 'setActiveTab':
        if (findTab(msg.tabId)) {
          activeTabId = msg.tabId
          send({ type: 'activeTab', tabId: msg.tabId })
        }
        break
      case 'setConfig': {
        const key = msg.configId === 'model' ? 'model' : 'effort'
        patchTab(msg.tabId, (t) =>
          t.config?.options?.length
            ? { ...t, config: { ...t.config, [key]: msg.value } }
            : { ...t, pendingConfig: { ...(t.pendingConfig ?? {}), [msg.configId]: msg.value } }, // queued until the session exists
        )
        toast('info', `${msg.configId} → ${msg.value}`)
        break
      }
      case 'setAttachActiveFile':
        patchTab(msg.tabId, (t) => ({ ...t, attachActiveFile: Boolean(msg.attach) }))
        break
      case 'pickFiles': {
        // Host: vscode.window.showOpenDialog (multi-select) → pickedFiles with workspace-relative paths.
        const paths = [
          { path: 'src/controller.js', name: 'controller.js', bytes: 41000 },
          { path: 'webview/src/components/Composer.jsx', name: 'Composer.jsx', bytes: 22000 },
          { path: 'docs/webview-protocol.md', name: 'webview-protocol.md', bytes: 12000 },
        ]
        record('⚙', { type: 'pickFiles', tabId: msg.tabId })
        setTimeout(() => send({ type: 'pickedFiles', tabId: msg.tabId, paths }), 150)
        break
      }
      case 'compact': {
        // Host → companion → runtime compaction seam; the outcome lands on the tab as a notice.
        patchTab(msg.tabId, (t) => ({ ...t, notice: 'Compacting older history…' }))
        record('⚙', { type: 'compact', tabId: msg.tabId })
        setTimeout(() => patchTab(msg.tabId, (t) => (t.notice === 'Compacting older history…' ? { ...t, notice: 'Compacted 12 history items (~3,400 tokens).' } : t)), 700)
        break
      }
      case 'setPermissionMode': {
        // Host: persist dshAcp.permissionMode → config listener sets the policy, shows the auto banner, broadcasts a snapshot.
        settings = { ...settings, permissionMode: msg.mode }
        const texts = { auto: 'Auto-approve is ON: every sandbox escalation is allowed without asking (dshAcp.permissionMode = auto).' }
        runtime = { ...runtime, banner: texts[msg.mode] ? { kind: 'warn', text: texts[msg.mode] } : null }
        record('⚙', { type: 'permissionMode', mode: msg.mode })
        snapshot()
        break
      }
      case 'permission': {
        let allowed = false
        patchTab(msg.tabId, (t) => {
          const perm = t.permissions.find((p) => p.requestId === msg.requestId)
          allowed = perm?.options.some((o) => o.optionId === msg.optionId && o.kind === 'allow_once') ?? false
          return {
            ...t,
            permissions: [],
            status: allowed ? 'streaming' : 'idle',
            lastStopReason: allowed ? null : 'cancelled',
            items: t.items.map((i) =>
              i.toolCallId === perm?.toolCallId
                ? allowed
                  ? { ...i, status: 'completed', output: ['removed 14 files', 'spike/tmp → gone'] }
                  : { ...i, status: 'failed', cancelled: true, output: ['Error: tool call aborted'] }
                : i,
            ),
          }
        })
        toast(allowed ? 'info' : 'warn', allowed ? `Allowed (${msg.rememberKind ? 'remembered for this session' : 'once'})` : 'Rejected')
        break
      }
      case 'answerQuestion': {
        let answered = null
        patchTab(msg.tabId, (t) => {
          const open = t.questions.filter((q) => q.requestId === msg.requestId && q.status === 'open')
          answered = open[0] ?? null
          if (!answered) return t
          const questions = t.questions.map((q) => (q.requestId === msg.requestId ? { ...q, status: 'answered', answer: msg.answers } : q))
          const stillOpen = questions.some((q) => q.status === 'open')
          return {
            ...t,
            questions,
            status: t.permissions.length || stillOpen ? 'awaiting_permission' : 'streaming',
            items: t.items.map((i) => (i.toolCallId === answered.callId ? { ...i, status: 'completed', output: ['answered'] } : i)),
          }
        })
        if (!answered) break
        toast('info', `Answered: ${(msg.answers ?? []).map((a) => [...(a.selected ?? []), ...(a.custom ? [`"${a.custom}"`] : [])].join(' / ')).join('; ') || '(nothing)'}`)
        const tabId = msg.tabId
        setTimeout(() => patchTab(tabId, (t) => (t.status === 'streaming' ? { ...t, status: 'idle', lastStopReason: 'end_turn' } : t)), 700)
        break
      }
      case 'cancel':
        patchTab(msg.tabId, (t) => ({ ...t, status: 'idle', lastStopReason: 'cancelled' }))
        break
      case 'prompt': {
        const id = `u-m${++seq}`
        const images = Array.isArray(msg.images) ? msg.images : []
        if (images.length) record('⚙', { type: 'prompt.images', images: images.map((i) => ({ name: i.name, mimeType: i.mimeType, bytes: Math.floor((i.data?.length ?? 0) * 0.75) })) })
        const picked = Array.isArray(msg.files) ? msg.files : []
        if (picked.length) record('⚙', { type: 'prompt.files', files: picked.map((f) => f.path) })
        patchTab(msg.tabId, (t) => ({
          ...t,
          status: 'streaming',
          lastStopReason: null,
          notice: null,
          items: [
            ...t.items,
            {
              kind: 'user',
              id,
              text: msg.text,
              ...(images.length || picked.length
                ? { attachments: [...picked.map((f) => ({ kind: 'file', path: f.path, lines: null })), ...images.map((i) => ({ kind: 'image', path: i.name, lines: null }))] }
                : {}),
            },
            { kind: 'assistant', id: `a-${id}`, messageId: `m-${id}`, text: 'Working on it', partial: true },
          ],
        }))
        setTimeout(() => {
          patchTab(msg.tabId, (t) => ({
            ...t,
            items: t.items.map((i) =>
              i.id === `a-${id}`
                ? {
                    ...i,
                    text: "Working on it — **mock reply**.\n\n```js\n// canned response from dev/mock.js\nconst reply = 'ok'\n```\nDone.",
                    partial: false,
                  }
                : i,
            ),
          }))
          patchTab(msg.tabId, (t) => (statusAfter(t) === 'streaming' ? { ...t, status: 'idle', lastStopReason: 'end_turn' } : t))
        }, 900)
        break
      }
      case 'closeSession': {
        const index = tabs.findIndex((t) => t.tabId === msg.tabId)
        if (index === -1) break
        tabs.splice(index, 1)
        if (activeTabId === msg.tabId) activeTabId = tabs[Math.min(index, tabs.length - 1)]?.tabId ?? null
        send({ type: 'closed', tabId: msg.tabId })
        break
      }
      case 'newSession': {
        const tabId = `tab-new-${++seq}`
        const sessionId = `sess-new-${seq}`
        tabs.push({
          tabId,
          sessionId,
          title: 'New session',
          cwd: CWD,
          status: 'idle',
          items: [],
          permissions: [],
          questions: [],
          changedFiles: [],
          usage: { used: 0, size: 200000 },
          config: { options: [], model: '', effort: '' }, // options arrive once session/new settles
          pendingConfig: {},
          attachActiveFile: true,
          error: null,
          lastStopReason: null,
          notice: 'Connecting to the runtime to load the model list…', // shown under the composer while the pickers wait
        })
        sessions.unshift({ sessionId, cwd: CWD, folder: 'dsh-vscode-acp', title: 'New session', open: true, updatedAt: Date.now() })
        activeTabId = tabId
        snapshot()
        setTimeout(
          () =>
            patchTab(tabId, (t) => ({
              ...t,
              config: config(t.pendingConfig?.model ?? 'deepseek-chat', t.pendingConfig?.reasoning_effort ?? 'high'),
              pendingConfig: {},
              notice: null,
            })),
          1200,
        )
        break
      }
      case 'resumeSession': {
        const session = sessions.find((s) => s.sessionId === msg.sessionId)
        if (!session) break
        let tab = tabs.find((t) => t.sessionId === session.sessionId)
        if (!tab) {
          tab = {
            tabId: `tab-res-${++seq}`,
            sessionId: session.sessionId,
            title: session.title,
            cwd: session.cwd,
            status: 'idle',
            items: [{ kind: 'assistant', id: `a-res-${seq}`, messageId: `m-res-${seq}`, text: `Resumed session ${session.sessionId}.`, partial: false }],
            permissions: [],
            questions: [],
            changedFiles: [],
            usage: usage(12000),
            config: config('deepseek-chat', 'high'),
            error: null,
            lastStopReason: 'end_turn',
            notice: 'Session resumed. Earlier messages are not replayed by ACP.',
          }
          tabs.push(tab)
        }
        session.open = true
        activeTabId = tab.tabId
        snapshot()
        break
      }
      case 'deleteSession': {
        // Host: close an open tab, remove the persisted directory, answer snapshot + sessions.
        const index = tabs.findIndex((tb) => tb.sessionId === msg.sessionId)
        if (index !== -1) {
          tabs.splice(index, 1)
          if (!tabs.some((tb) => tb.tabId === activeTabId)) activeTabId = tabs[Math.min(index, tabs.length - 1)]?.tabId ?? null
        }
        const si = sessions.findIndex((x) => x.sessionId === msg.sessionId)
        if (si !== -1) sessions.splice(si, 1)
        record('⚙', { type: 'deleteSession', sessionId: msg.sessionId, tabsLeft: tabs.length })
        setTimeout(() => {
          snapshot()
          send({ type: 'sessions', sessions })
        }, 150) // a little latency so the row's "deleting…" state is observable
        break
      }
      case 'deleteAllSessions':
        tabs.splice(0, tabs.length)
        sessions.splice(0, sessions.length)
        activeTabId = null
        record('⚙', { type: 'deleteAllSessions' })
        setTimeout(() => {
          snapshot()
          send({ type: 'sessions', sessions })
        }, 150)
        break
      case 'refreshSessions':
        send({ type: 'sessions', sessions })
        toast('info', 'Sessions refreshed')
        break
      case 'openFile':
        toast('info', `openFile ${msg.path}${msg.line ? `:${msg.line}` : ''}`)
        break
      case 'setTheme': {
        // Host persists dshAcp.theme and answers with a fresh snapshot; log the effective theme.
        settings = { ...settings, theme: msg.theme }
        const effective = settings.theme === 'auto' ? (document.body.dataset.vscodeThemeKind === 'dark' ? 'dark' : 'light') : settings.theme
        record('⚙', { type: 'theme', setting: settings.theme, effective })
        snapshot()
        break
      }
      case 'bannerAction':
        if (msg.id === 'reconnect') {
          runtime = { ...runtime, state: 'ready', attempt: 0, version: '0.3.0-rc.4', source: 'desktop', banner: null }
          send({ type: 'runtime', runtime })
          toast('info', 'Reconnected · dsh 0.3.0-rc.4 (desktop)')
        } else {
          toast('info', `bannerAction "${msg.id}" (host opens install / logs / desktop)`)
        }
        break
      default:
        break
    }
  }

  let savedState = null
  window.acquireVsCodeApi = () => ({
    postMessage: handle,
    getState: () => savedState,
    setState: (state) => {
      savedState = state
    },
  })
  // Dev fallback used by main.jsx when acquireVsCodeApi is missing but the mock exists.
  window.__DSH_MOCK__ = {
    postMessage: handle,
    errors,
    send,
    stress,
    /** Dev: flip the runtime's advertised image capability (host snapshot `settings.imagePrompts`). */
    setImagePrompts(on) {
      settings = { ...settings, imagePrompts: Boolean(on) }
      snapshot()
      return settings.imagePrompts
    },
    /** Dev: drop/restore the cached option list to exercise the skeleton + host-notice state. */
    setCachedConfigOptions(list) {
      settings = { ...settings, cachedConfigOptions: list }
      snapshot()
    },
  }

  // ---------------------------------------------------------------------------
  // Harness toolbar
  // ---------------------------------------------------------------------------
  // Frame widths the "Width" button cycles: 200 is the limit-stop state (controls compact to the bolt-only
  // permission chip and the pill nearly vanishes — nothing scrolls sideways, nothing wraps), 320 is a
  // narrow side bar, 416 a side bar, 900 an editor tab.
  const WIDTHS = [200, 320, 416, 900]
  let widthIndex = 2
  // `dev.html?width=900` starts at a given width (audits and screenshots do not click the toolbar).
  const wantedWidth = Number(new URLSearchParams(location.search).get('width'))
  if (WIDTHS.includes(wantedWidth)) widthIndex = WIDTHS.indexOf(wantedWidth)
  if (widthIndex !== 2) {
    frame.style.width = `${WIDTHS[widthIndex]}px`
    frame.classList.toggle('wide', WIDTHS[widthIndex] >= 900)
    $('btn-width').textContent = `Width: ${WIDTHS[widthIndex]}px`
  }
  // `dev.html#light` (or `?theme=light`) starts in the light theme — handy for screenshots / audits; default is dark.
  const initialTheme = new URLSearchParams(location.search).get('theme') ?? (location.hash === '#light' ? 'light' : 'dark')
  let dark = initialTheme !== 'light'
  applyTheme(dark)
  let errored = false
  let bridgeIndex = 0

  function applyTheme(isDark) {
    document.body.dataset.vscodeThemeKind = isDark ? 'dark' : 'light'
    document.body.dataset.vscodeThemeName = isDark ? 'dev-dark' : 'dev-light'
    $('btn-theme').textContent = isDark ? 'Theme: dark' : 'Theme: light'
  }

  $('btn-width').addEventListener('click', (e) => {
    widthIndex = (widthIndex + 1) % WIDTHS.length
    frame.style.width = `${WIDTHS[widthIndex]}px`
    frame.classList.toggle('wide', WIDTHS[widthIndex] >= 900)
    e.currentTarget.textContent = `Width: ${WIDTHS[widthIndex]}px`
  })

  $('btn-theme').addEventListener('click', () => {
    dark = !dark
    applyTheme(dark)
  })

  $('btn-error').addEventListener('click', (e) => {
    errored = !errored
    runtime = errored
      ? {
          ...runtime,
          state: 'reconnecting',
          attempt: 2,
          version: null,
          source: 'desktop',
          banner: {
            kind: 'warn',
            text: 'Runtime disconnected, reconnecting (2)…',
            actions: [{ id: 'reconnect', label: 'Reconnect' }],
          },
        }
      : { ...runtime, state: 'ready', attempt: 0, version: '0.3.0-rc.4', source: 'desktop', banner: null }
    e.currentTarget.textContent = errored ? 'Back to ready' : 'Show error/disconnected'
    send({ type: 'runtime', runtime })
  })

  // Cycles runtime.bridge: connected → disconnected → unavailable (companion plugin reachability).
  $('btn-bridge').addEventListener('click', (e) => {
    bridgeIndex = (bridgeIndex + 1) % BRIDGE_STATES.length
    runtime = { ...runtime, bridge: BRIDGE_STATES[bridgeIndex] }
    e.currentTarget.textContent = `Bridge: ${runtime.bridge}`
    send({ type: 'runtime', runtime })
  })

  // Toggles the runtime's image capability: the ➕ menu's "Add image…" caption and the send-side refusal depend on it.
  $('btn-image').addEventListener('click', (e) => {
    const next = window.__DSH_MOCK__.setImagePrompts(!settings.imagePrompts)
    e.currentTarget.textContent = `Image input: ${next ? 'on' : 'off'}`
  })

  // Flips the UI language: the host sends `settings.locale` (BCP-47) in every snapshot.
  $('btn-lang').addEventListener('click', (e) => {
    const zh = !settings.locale.startsWith('zh')
    settings = { ...settings, locale: zh ? 'zh-cn' : 'en' }
    e.currentTarget.textContent = zh ? 'Lang: 中文' : 'Lang: EN'
    snapshot()
  })

  let fileIndex = 0
  const fileLabel = (f) => 'File: ' + (f ? f.path.split('/').pop() : 'none')
  $('btn-file').textContent = fileLabel(ACTIVE_FILES[0])
  // Live active-editor change (host pushes `activeFile` as the user switches editors).
  $('btn-file').addEventListener('click', (e) => {
    fileIndex = (fileIndex + 1) % ACTIVE_FILES.length
    const f = ACTIVE_FILES[fileIndex]
    settings = { ...settings, activeFile: f }
    e.currentTarget.textContent = fileLabel(f)
    send({ type: 'activeFile', activeFile: f })
  })

  $('btn-log').addEventListener('click', (e) => {
    logEl.hidden = !logEl.hidden
    e.currentTarget.textContent = logEl.hidden ? 'Show mock log' : 'Hide mock log'
  })
})()
