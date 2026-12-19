/**
 * SessionStore — one pure reducer per chat tab. Takes the exact `session/update` shapes
 * recorded in spike/fixtures (rc.4) and produces the `tab` object the webview renders
 * (docs/webview-protocol.md). No I/O, no clocks, no randomness: same inputs → same output.
 */
import { TAB_STATUS, QUESTION_STATUS } from '../shared/protocol.js'

export const DEFAULT_TITLE = 'New session'
const TITLE_MAX = 48

let counter = 0
const nextId = (prefix) => `${prefix}${++counter}`

export function createTab({ tabId, cwd, title = DEFAULT_TITLE }) {
  return {
    tabId, sessionId: null, title, cwd,
    status: TAB_STATUS.IDLE,
    items: [], permissions: [],
    questions: [], changedFiles: [],
    usage: { used: 0, size: 0 },
    config: { options: [], model: '', effort: '' },
    error: null, notice: null, lastStopReason: null, inFlight: false,
    /** Model / effort chosen before the runtime session existed; applied right after it is created. */
    pendingConfig: {},
    /** Attach the active editor file to prompts sent from this tab (feedback: "把当前文件加进来"). */
    attachActiveFile: true,
  }
}

/** Flatten ACP `configOptions` (grouped model list) into the webview shape (D-5 / protocol). */
export function flattenConfigOptions(configOptions = []) {
  return configOptions.map((o) => ({
    id: o.id, name: o.name ?? o.id, currentValue: o.currentValue ?? null,
    options: (o.options ?? []).flatMap((opt) => {
      if (opt.group !== undefined || Array.isArray(opt.options)) {
        return (opt.options ?? []).map((leaf) => ({ value: leaf.value, name: leaf.name, description: leaf.description ?? null, group: opt.group ?? null, groupName: opt.name ?? null }))
      }
      return [{ value: opt.value, name: opt.name, description: opt.description ?? null, group: null, groupName: null }]
    }),
  }))
}

function configState(options) {
  const pick = (id) => options.find((o) => o.id === id)
  const nameOf = (o) => o?.options?.find((x) => x.value === o.currentValue)?.name ?? (o?.currentValue ? String(o.currentValue) : '')
  return { options, model: nameOf(pick('model')), effort: nameOf(pick('reasoning_effort')) }
}

const patch = (tab, p) => ({ ...tab, ...p })

export function setTitle(tab, title) {
  const t = String(title ?? '').trim()
  return t && t !== tab.title ? patch(tab, { title: t.slice(0, TITLE_MAX) }) : tab
}

export function setSession(tab, { sessionId, configOptions }) {
  const options = configOptions ? flattenConfigOptions(configOptions) : tab.config.options
  return patch(tab, { sessionId, config: configState(options) })
}

export function setConfig(tab, configOptions) {
  const options = flattenConfigOptions(configOptions)
  return patch(tab, { config: configState(options) })
}

export function setPendingConfig(tab, configId, value) {
  return patch(tab, { pendingConfig: { ...tab.pendingConfig, [configId]: value } })
}

export function clearPendingConfig(tab) {
  return Object.keys(tab.pendingConfig ?? {}).length ? patch(tab, { pendingConfig: {} }) : tab
}

export function setAttachActiveFile(tab, attach) {
  return patch(tab, { attachActiveFile: Boolean(attach) })
}

/**
 * User sent a message: append the bubble (with its context attachments, Claude Code style), mark the
 * turn in flight, derive the title (D-16). An image-only message (no text) is still a message.
 */
export function setUserMessage(tab, text, attachments = []) {
  const clean = String(text ?? '').trim()
  const markers = attachments.map((a) => ({ path: a.path, lines: a.lines ?? null, kind: a.kind ?? 'file' }))
  if (!clean && !markers.some((a) => a.kind === 'image')) return tab
  const items = [...tab.items, { kind: 'user', id: nextId('u'), text: clean, attachments: markers }]
  // The first user message names the tab (D-16) — "first" means no items yet, independent of the
  // localized default title the controller passed in.
  const titled = tab.items.length === 0 ? setTitle(tab, clean.replace(/\s+/g, ' ')) : tab
  return patch(titled, { items, status: TAB_STATUS.STREAMING, inFlight: true, error: null, notice: null, lastStopReason: null })
}

const closePartials = (items) => items.map((it) => ((it.kind === 'assistant' || it.kind === 'thought') && it.partial ? { ...it, partial: false } : it))

function appendChunk(tab, kind, messageId, text) {
  const items = tab.items
  const last = items.at(-1)
  if (last && last.kind === kind && last.messageId === messageId) {
    return patch(tab, { items: [...items.slice(0, -1), { ...last, text: last.text + text }] })
  }
  return patch(tab, { items: [...closePartials(items), { kind, id: nextId(kind === 'thought' ? 'th' : 'm'), messageId, text, partial: true }] })
}

const textOf = (entry) => {
  if (!entry) return null
  if (typeof entry === 'string') return entry
  if (typeof entry.text === 'string') return entry.text
  if (entry.content && typeof entry.content === 'object' && typeof entry.content.text === 'string') return entry.content.text
  return null
}

/** Find the tool item for a toolCallId (last one wins). */
export function toolItemOf(tab, toolCallId) {
  for (let i = tab.items.length - 1; i >= 0; i--) if (tab.items[i].kind === 'tool' && tab.items[i].toolCallId === toolCallId) return tab.items[i]
  return null
}

export function toolTitleOf(tab, toolCallId) {
  return toolItemOf(tab, toolCallId)?.title ?? null
}

/** Apply one `session/update` notification. Unknown kinds are returned unchanged (forward-compat). */
export function applyUpdate(tab, params) {
  const u = params?.update
  if (!u) return tab
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
      return appendChunk(tab, 'assistant', u.messageId, u.content?.text ?? '')
    case 'agent_thought_chunk':
      return appendChunk(tab, 'thought', u.messageId, u.content?.text ?? '')
    case 'tool_call': {
      const item = { kind: 'tool', id: nextId('t'), toolCallId: u.toolCallId, title: u.title ?? u.toolCallId, status: u.status ?? 'in_progress', input: u.rawInput === undefined ? null : prettyInput(u.rawInput), output: [], cancelled: false }
      return patch(tab, { items: [...closePartials(tab.items), item] })
    }
    case 'tool_call_update': {
      const existing = toolItemOf(tab, u.toolCallId)
      const texts = (Array.isArray(u.content) ? u.content : []).map(textOf).filter((t) => t !== null)
      if (!existing) {
        const item = { kind: 'tool', id: nextId('t'), toolCallId: u.toolCallId, title: u.title ?? u.toolCallId, status: u.status ?? 'completed', input: u.rawInput === undefined ? null : prettyInput(u.rawInput), output: texts, cancelled: false }
        return patch(tab, { items: [...tab.items, item] })
      }
      const output = [...existing.output, ...texts]
      const cancelled = u.status === 'failed' && /tool call aborted/i.test(texts.join('\n'))
      const item = { ...existing, status: u.status ?? existing.status, output, cancelled: existing.cancelled || cancelled }
      return patch(tab, { items: tab.items.map((it) => (it === existing ? item : it)) })
    }
    case 'usage_update':
      return patch(tab, { usage: { used: Number(u.used ?? tab.usage.used), size: Number(u.size ?? tab.usage.size) } })
    default:
      return tab
  }
}

function prettyInput(rawInput) {
  if (typeof rawInput === 'string') return rawInput
  try { return JSON.stringify(rawInput, null, 2) } catch { return String(rawInput) }
}

/** `session/request_permission` arrived: expose it on the tab, titled from the cached tool_call (D-6). */
export function addPermission(tab, params) {
  const toolCallId = params.toolCall?.toolCallId ?? null
  const tool = toolCallId ? toolItemOf(tab, toolCallId) : null
  const options = (params.options ?? []).map((o) => ({ optionId: String(o.optionId), kind: o.kind, name: o.name ?? o.kind }))
  const permission = {
    requestId: String(params.requestId),
    toolCallId,
    title: tool?.title ?? params.toolCall?.title ?? 'Tool',
    input: tool?.input ?? (params.toolCall?.rawInput !== undefined ? prettyInput(params.toolCall.rawInput) : null),
    options,
  }
  if (tab.permissions.some((p) => p.requestId === permission.requestId)) return tab
  return patch(tab, { permissions: [...tab.permissions, permission], status: TAB_STATUS.AWAITING_PERMISSION })
}

export function resolvePermission(tab, requestId) {
  const key = String(requestId)
  if (!tab.permissions.some((p) => p.requestId === key)) return tab
  const permissions = tab.permissions.filter((p) => p.requestId !== key)
  return patch(tab, { permissions, status: permissions.length ? TAB_STATUS.AWAITING_PERMISSION : (tab.inFlight ? TAB_STATUS.STREAMING : TAB_STATUS.IDLE) })
}

/** Companion forwarded a `user-questions/request` (PLAN Phase 4): expose it on the tab. */
export function addQuestion(tab, { requestId, callId, questions, intent }) {
  if (tab.questions.some((q) => q.requestId === requestId)) return tab
  const question = { requestId, callId: callId ?? null, status: QUESTION_STATUS.OPEN, questions, intent: intent ?? null, answer: null }
  return patch(tab, { questions: [...tab.questions, question], status: TAB_STATUS.AWAITING_PERMISSION })
}

export function resolveQuestion(tab, requestId, answer) {
  let changed = false
  const questions = tab.questions.map((q) => {
    if (q.requestId !== requestId || q.status === QUESTION_STATUS.ANSWERED) return q
    changed = true
    return { ...q, status: QUESTION_STATUS.ANSWERED, answer }
  })
  if (!changed) return tab
  const open = questions.some((q) => q.status === QUESTION_STATUS.OPEN)
  return patch(tab, { questions, status: open ? TAB_STATUS.AWAITING_PERMISSION : (tab.permissions.length ? TAB_STATUS.AWAITING_PERMISSION : (tab.inFlight ? TAB_STATUS.STREAMING : TAB_STATUS.IDLE)) })
}

/** The runtime's timed wait ended before the user answered; the question stays answerable. */
export function expireQuestion(tab, requestId) {
  let changed = false
  const questions = tab.questions.map((q) => {
    if (q.requestId !== requestId || q.status !== QUESTION_STATUS.OPEN) return q
    changed = true
    return { ...q, status: QUESTION_STATUS.EXPIRED }
  })
  if (!changed) return tab
  return patch(tab, { questions, status: tab.permissions.length ? TAB_STATUS.AWAITING_PERMISSION : (tab.inFlight ? TAB_STATUS.STREAMING : TAB_STATUS.IDLE) })
}

/** `workspace/changes` from the companion: keep the latest per-session summary (last wins). */
export function setChangedFiles(tab, { seq, files }) {
  return patch(tab, { changedFiles: files.map((f) => ({ path: f.path, display: f.display ?? f.path, kind: f.kind ?? 'modified' })) })
}

/** Questions still open when the turn ends can no longer be answered in this turn; keep them visible as expired. */
const expireOpenQuestions = (questions) => questions.map((q) => (q.status === QUESTION_STATUS.OPEN ? { ...q, status: QUESTION_STATUS.EXPIRED } : q))

/** Prompt settled normally (end_turn / cancelled / max_tokens / refusal). Cancelled is not an error (D-15). */
export function endTurn(tab, stopReason) {
  return patch(tab, { items: closePartials(tab.items), questions: expireOpenQuestions(tab.questions), status: TAB_STATUS.IDLE, inFlight: false, lastStopReason: stopReason ?? 'end_turn' })
}

export function failTurn(tab, message) {
  return patch(tab, { items: closePartials(tab.items), questions: expireOpenQuestions(tab.questions), status: TAB_STATUS.ERROR, inFlight: false, error: String(message), notice: null })
}

/** Host-side informational line ("Reconnected.", "Session resumed…"), cleared by the next user message. */
export function setNotice(tab, notice) {
  return tab.notice === notice ? tab : patch(tab, { notice })
}

export function setDisconnected(tab) {
  return patch(tab, { status: TAB_STATUS.DISCONNECTED, inFlight: false, permissions: [], questions: expireOpenQuestions(tab.questions), items: closePartials(tab.items) })
}

export function clearError(tab) {
  return tab.error === null ? tab : patch(tab, { error: null })
}
