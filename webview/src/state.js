/**
 * Webview-side store: host-owned data (runtime, tabs, sessions, toasts) plus the
 * UI-local state keyed by ids (drafts, collapsed thoughts, expanded tool cards,
 * "remember" flags) that must survive `patch` messages.
 *
 * Pure reducer — no DOM, no Preact — so it runs under plain node for quick checks.
 * Message shapes: docs/webview-protocol.md. Host messages are **state, not deltas**:
 * the UI renders `tab` objects as given and only keeps UI-local state by id.
 */
import { FROM_HOST } from '../../src/shared/protocol.js'

/** UI-local actions (never travel over postMessage). */
export const UI = Object.freeze({
  /** Wrap a validated host message so App can funnel everything through one dispatch. */
  HOST_MESSAGE: 'host/message',
  SET_DRAFT: 'ui/setDraft',
  SET_THOUGHT: 'ui/setThought',
  SET_TOOL: 'ui/setTool',
  SET_REMEMBER: 'ui/setRemember',
  SET_SESSION_PICKER: 'ui/setSessionPicker',
  /** Ask a Picker to open its dropdown: `{ configId }`; the reducer bumps a nonce. */
  REQUEST_PICKER: 'ui/requestPicker',
  TOAST_DISMISS: 'ui/toastDismiss',
  /** Composer image attachments (base64, per tab): add `{ tabId, images }`, remove `{ tabId, id }`, clear `{ tabId }` (after send). */
  ADD_IMAGES: 'ui/addImages',
  REMOVE_IMAGE: 'ui/removeImage',
  CLEAR_IMAGES: 'ui/clearImages',
  /** Picked-file attachments (workspace-relative paths, per tab): add `{ tabId, files }`, remove `{ tabId, path }`, clear `{ tabId }`. */
  ADD_FILES: 'ui/addFiles',
  REMOVE_FILE: 'ui/removeFile',
  CLEAR_FILES: 'ui/clearFiles',
})

const HOST_TYPES = new Set(Object.values(FROM_HOST))
const MAX_TOASTS = 2
let toastSeq = 0

export function initialState() {
  return {
    runtime: null,
    tabs: [],
    activeTabId: null,
    sessions: [],
    settings: null,
    activeFile: undefined, // latest `activeFile` message; undefined → fall back to settings.activeFile
    toasts: [], // [{ id, level, text }]
    ui: {
      drafts: {}, // tabId → composer text
      collapsedThoughts: {}, // item id → boolean
      expandedTools: {}, // item id → boolean
      remember: {}, // permission requestId → boolean
      sessionPickerOpen: false,
      pickerRequest: null, // { configId, nonce }
      images: {}, // tabId → [{ id, name, mimeType, data, size }] — picked/pasted, not yet sent
      files: {}, // tabId → [{ path, name, bytes }] — "添加文件…" picks, not yet sent
    },
  }
}

/** Apply a host → webview message; unknown `type`s are ignored (forward-compat). */
export function reduceMessage(state, msg) {
  if (!msg || !HOST_TYPES.has(msg.type)) return state
  return reducer(state, msg)
}

export function reducer(state, action) {
  switch (action.type) {
    case UI.HOST_MESSAGE:
      return reduceMessage(state, action.msg)

    case FROM_HOST.SNAPSHOT: {
      const tabs = Array.isArray(action.tabs) ? action.tabs : []
      const liveTabs = new Set(tabs.map((t) => t.tabId))
      const liveItems = new Set(tabs.flatMap((t) => (t.items ?? []).map((i) => i.id)))
      return {
        ...state,
        runtime: action.runtime ?? null,
        tabs,
        activeTabId: pickActive(action.activeTabId, tabs),
        sessions: Array.isArray(action.sessions) ? action.sessions : [],
        settings: action.settings ?? null,
        activeFile: undefined, // full replace: settings.activeFile applies until the next live message
        ui: {
          ...state.ui,
          drafts: keepKeys(state.ui.drafts, liveTabs),
          images: keepKeys(state.ui.images, liveTabs),
          files: keepKeys(state.ui.files, liveTabs),
          collapsedThoughts: keepKeys(state.ui.collapsedThoughts, liveItems),
          expandedTools: keepKeys(state.ui.expandedTools, liveItems),
        },
      }
    }

    case FROM_HOST.PATCH: {
      const tab = action.tab
      if (!tab || typeof tab.tabId !== 'string') return state
      const index = state.tabs.findIndex((t) => t.tabId === tab.tabId)
      const tabs = index === -1 ? [...state.tabs, tab] : state.tabs.map((t) => (t.tabId === tab.tabId ? tab : t))
      return { ...state, tabs, activeTabId: state.activeTabId ?? tab.tabId }
    }

    case FROM_HOST.RUNTIME:
      return { ...state, runtime: action.runtime ?? null }

    case FROM_HOST.SESSIONS:
      return { ...state, sessions: Array.isArray(action.sessions) ? action.sessions : [] }

    case FROM_HOST.CLOSED: {
      const index = state.tabs.findIndex((t) => t.tabId === action.tabId)
      if (index === -1) return state
      const closed = state.tabs[index]
      const tabs = state.tabs.filter((t) => t.tabId !== action.tabId)
      const drafts = { ...state.ui.drafts }
      delete drafts[action.tabId]
      const images = { ...state.ui.images }
      delete images[action.tabId]
      const files = { ...state.ui.files }
      delete files[action.tabId]
      const dead = new Set((closed?.items ?? []).map((i) => i.id))
      return {
        ...state,
        tabs,
        // Closing the active tab focuses the neighbour at the same index (or the last one).
        activeTabId: state.activeTabId === action.tabId ? (tabs[Math.min(index, tabs.length - 1)]?.tabId ?? null) : state.activeTabId,
        ui: {
          ...state.ui,
          drafts,
          images,
          files,
          collapsedThoughts: dropKeys(state.ui.collapsedThoughts, dead),
          expandedTools: dropKeys(state.ui.expandedTools, dead),
        },
      }
    }

    case FROM_HOST.ACTIVE_FILE:
      return { ...state, activeFile: action.activeFile ?? null }

    case FROM_HOST.PICKED_FILES: {
      // The host answered "添加文件…": add every picked path once (dedupe by path, keep order).
      const tabId = action.tabId
      const next = addFiles(state.ui.files[tabId], action.paths)
      return next ? { ...state, ui: { ...state.ui, files: { ...state.ui.files, [tabId]: next } } } : state
    }

    case FROM_HOST.ACTIVE_TAB:
      return state.tabs.some((t) => t.tabId === action.tabId) ? { ...state, activeTabId: action.tabId } : state

    case FROM_HOST.TOAST:
      // At most two toasts stack: they sit in the flow above the composer, and a tall
      // stack would squeeze the stream until sticky cards can no longer fit.
      return {
        ...state,
        toasts: [...state.toasts.slice(-(MAX_TOASTS - 1)), { id: ++toastSeq, level: action.level ?? 'info', text: String(action.text ?? '') }],
      }

    case UI.TOAST_DISMISS:
      return { ...state, toasts: state.toasts.filter((t) => t.id !== action.id) }

    case UI.SET_DRAFT:
      return { ...state, ui: { ...state.ui, drafts: { ...state.ui.drafts, [action.tabId]: action.text } } }

    case UI.ADD_IMAGES: {
      const existing = state.ui.images[action.tabId] ?? []
      const known = new Set(existing.map((i) => i.id))
      const added = (Array.isArray(action.images) ? action.images : []).filter((i) => i && !known.has(i.id))
      if (!added.length) return state
      return { ...state, ui: { ...state.ui, images: { ...state.ui.images, [action.tabId]: [...existing, ...added] } } }
    }

    case UI.REMOVE_IMAGE: {
      const list = state.ui.images[action.tabId]
      if (!list?.some((i) => i.id === action.id)) return state
      return { ...state, ui: { ...state.ui, images: { ...state.ui.images, [action.tabId]: list.filter((i) => i.id !== action.id) } } }
    }

    case UI.CLEAR_IMAGES: {
      const list = state.ui.images[action.tabId]
      if (!list?.length) return state // an empty list is already "cleared"
      return { ...state, ui: { ...state.ui, images: { ...state.ui.images, [action.tabId]: [] } } }
    }

    case UI.ADD_FILES: {
      const next = addFiles(state.ui.files[action.tabId], action.files)
      return next ? { ...state, ui: { ...state.ui, files: { ...state.ui.files, [action.tabId]: next } } } : state
    }

    case UI.REMOVE_FILE: {
      const list = state.ui.files[action.tabId]
      if (!list?.some((f) => f.path === action.path)) return state
      return { ...state, ui: { ...state.ui, files: { ...state.ui.files, [action.tabId]: list.filter((f) => f.path !== action.path) } } }
    }

    case UI.CLEAR_FILES: {
      const list = state.ui.files[action.tabId]
      if (!list?.length) return state
      return { ...state, ui: { ...state.ui, files: { ...state.ui.files, [action.tabId]: [] } } }
    }

    case UI.SET_THOUGHT:
      return { ...state, ui: { ...state.ui, collapsedThoughts: { ...state.ui.collapsedThoughts, [action.id]: Boolean(action.collapsed) } } }

    case UI.SET_TOOL:
      return { ...state, ui: { ...state.ui, expandedTools: { ...state.ui.expandedTools, [action.id]: Boolean(action.expanded) } } }

    case UI.SET_REMEMBER:
      return { ...state, ui: { ...state.ui, remember: { ...state.ui.remember, [action.requestId]: Boolean(action.value) } } }

    case UI.SET_SESSION_PICKER:
      return { ...state, ui: { ...state.ui, sessionPickerOpen: Boolean(action.open) } }

    case UI.REQUEST_PICKER: {
      const previous = state.ui.pickerRequest?.configId === action.configId ? state.ui.pickerRequest.nonce : 0
      return { ...state, ui: { ...state.ui, pickerRequest: { configId: action.configId, nonce: previous + 1 } } }
    }

    default:
      return state
  }
}

/** Selectors shared by App and components. */
export const activeTab = (state) => state.tabs.find((t) => t.tabId === state.activeTabId) ?? state.tabs[0] ?? null
export const draftOf = (state, tabId) => state.ui.drafts[tabId] ?? ''
export const imagesOf = (state, tabId) => state.ui.images[tabId] ?? []
export const filesOf = (state, tabId) => state.ui.files[tabId] ?? []
/** Thoughts show while streaming and collapse once complete, unless the user toggled them. */
export const isThoughtCollapsed = (state, item) => state.ui.collapsedThoughts[item.id] ?? !item.partial
/** Tool cards open by default only for real failures (a cancelled call is not an error, D-15). */
export const isToolExpanded = (state, item) => state.ui.expandedTools[item.id] ?? (item.status === 'failed' && !item.cancelled)

function pickActive(tabId, tabs) {
  if (tabs.some((t) => t.tabId === tabId)) return tabId
  return tabs[0]?.tabId ?? null
}

function keepKeys(map, live) {
  return Object.fromEntries(Object.entries(map).filter(([key]) => live.has(key)))
}

/** Append picked files to a tab's list, deduping by path (existing + within the batch); null when nothing is new. */
function addFiles(existing, incoming) {
  const list = Array.isArray(existing) ? existing : []
  const known = new Set(list.map((f) => f.path))
  const added = []
  for (const f of Array.isArray(incoming) ? incoming : []) {
    if (!f || typeof f.path !== 'string' || known.has(f.path)) continue
    known.add(f.path)
    added.push({ path: f.path, name: f.name ?? f.path, bytes: f.bytes ?? 0 })
  }
  return added.length ? [...list, ...added] : null
}

function dropKeys(map, dead) {
  return Object.fromEntries(Object.entries(map).filter(([key]) => !dead.has(key)))
}
