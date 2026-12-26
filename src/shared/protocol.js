/**
 * Webview ⇄ host message contract. See docs/webview-protocol.md.
 * Imported by both src/webview/bridge.js and webview/src/* (bundled by esbuild).
 */
export const FROM_WEBVIEW = Object.freeze({
  READY: 'ready',
  PROMPT: 'prompt',
  CANCEL: 'cancel',
  PERMISSION: 'permission',
  NEW_SESSION: 'newSession',
  RESUME_SESSION: 'resumeSession',
  CLOSE_SESSION: 'closeSession',
  SET_ACTIVE_TAB: 'setActiveTab',
  SET_CONFIG: 'setConfig',
  OPEN_FILE: 'openFile',
  REFRESH_SESSIONS: 'refreshSessions',
  ANSWER_QUESTION: 'answerQuestion',
  SET_THEME: 'setTheme',
  SET_ATTACH_ACTIVE_FILE: 'setAttachActiveFile',
  /** Composer "权限" picker: writes `dshAcp.permissionMode` (the existing config-change path applies it). */
  SET_PERMISSION_MODE: 'setPermissionMode',
  /** ➕ → "添加文件…": the host opens a workspace file dialog and answers with `pickedFiles`. */
  PICK_FILES: 'pickFiles',
  /** `/compact`: condense the session's older history now (through the companion; ACP has no compact method). */
  COMPACT: 'compact',
  DELETE_SESSION: 'deleteSession',
  DELETE_ALL_SESSIONS: 'deleteAllSessions',
})

/** `dshAcp.theme`: follow VS Code's theme kind or force one of the two DSH token sets. */
export const THEME = Object.freeze({
  AUTO: 'auto',
  DARK: 'dark',
  LIGHT: 'light',
})

export const FROM_HOST = Object.freeze({
  SNAPSHOT: 'snapshot',
  PATCH: 'patch',
  RUNTIME: 'runtime',
  SESSIONS: 'sessions',
  CLOSED: 'closed',
  ACTIVE_TAB: 'activeTab',
  TOAST: 'toast',
  ACTIVE_FILE: 'activeFile',
  /** Answer to `pickFiles`: `{ tabId, paths: [{ path, name, bytes }] }` (workspace-relative; the UI adds them as chips). */
  PICKED_FILES: 'pickedFiles',
})

export const RUNTIME_STATE = Object.freeze({
  UNRESOLVED: 'unresolved',
  STARTING: 'starting',
  READY: 'ready',
  RECONNECTING: 'reconnecting',
  STOPPED: 'stopped',
  FAILED: 'failed',
})

export const TAB_STATUS = Object.freeze({
  IDLE: 'idle',
  STREAMING: 'streaming',
  AWAITING_PERMISSION: 'awaiting_permission',
  ERROR: 'error',
  DISCONNECTED: 'disconnected',
})

/** Companion ⇄ extension sidecar (WebSocket, extension is the server; see src/bridge/). */
export const BRIDGE = Object.freeze({
  PATH: '/bridge',
  /** companion → extension */
  HELLO: 'hello',
  QUESTION: 'question',
  QUESTION_EXPIRED: 'question-expired',
  CHANGES: 'changes',
  /** companion → extension: the result of a `compact` request (`ManualCompactionError.code` on failure). */
  COMPACTED: 'compacted',
  /** extension → companion */
  WELCOME: 'welcome',
  ANSWER: 'answer',
  /** extension → companion: run `compaction.compactNow` for a session and answer with `compacted`. */
  COMPACT: 'compact',
  /** Environment the extension hands to the runtime so the companion can dial back. */
  ENV_URL: 'DSH_VSCODE_BRIDGE_URL',
  ENV_TOKEN: 'DSH_VSCODE_BRIDGE_TOKEN',
})

export const QUESTION_STATUS = Object.freeze({
  OPEN: 'open',
  ANSWERED: 'answered',
  EXPIRED: 'expired', // timed wait ended; the question stays answerable ("continued") on the runtime
 })

export const BANNER_ACTION = Object.freeze({
  INSTALL: 'install',
  NPX: 'npx',
  RECONNECT: 'reconnect',
  LOGS: 'logs',
  OPEN_DESKTOP: 'openDesktop',
})

export const PERMISSION_MODE = Object.freeze({
  ASK: 'ask',
  ALLOW_SAME_KIND: 'allowSameKind',
  /** Explicit opt-in: every sandbox escalation is allowed without a card; the composer's ⚡ chip shows the warning colour. */
  AUTO: 'auto',
})

/** Slash commands are parsed in the webview; the host never sees the raw text. */
export const SLASH_COMMANDS = Object.freeze([
  { name: '/new', about: 'Start a new session' },
  { name: '/resume', about: 'Pick a session to resume' },
  { name: '/close', about: 'Close the current session' },
  { name: '/model', about: 'Switch model' },
  { name: '/effort', about: 'Switch reasoning effort' },
  { name: '/compact', about: 'Compact older conversation history (needs the companion plugin)' },
  { name: '/cancel', about: 'Stop the current turn' },
])
