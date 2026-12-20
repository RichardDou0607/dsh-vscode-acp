# Webview ⇄ extension-host protocol

Single source of truth for the postMessage contract between the Preact chat UI
(`webview/`) and the extension host (`src/webview/bridge.js`, `src/extension.js`).
Both sides import the constants from `src/shared/protocol.js` (the webview bundle
builds it in). Everything is plain JSON; no functions, no Dates, no undefined
(use `null`).

Transport: `window.postMessage` inside the webview (VS Code serializes it), acquired
via `acquireVsCodeApi()` once. `dev.html` runs without VS Code and installs a mock
`acquireVsCodeApi` that echoes canned `snapshot`/`patch` traffic.

## Webview → host

| `type` | payload | notes |
| --- | --- | --- |
| `ready` | — | sent once on load; host answers with a full `snapshot` |
| `prompt` | `{ tabId, text, images?, files? }` | text is trimmed by the UI; host appends `<ide_opened_file>`/`<ide_selection>` context itself (D-11). `images: [{ name, mimeType, data }]` — canonical base64 (no `data:` prefix), PNG/JPEG/WebP/GIF, ≤ 10 MB each, ≤ 20 per message (`src/shared/images.js`, validated on both sides). The host refuses the whole prompt with a toast when the runtime did not advertise `promptCapabilities.image` (`settings.imagePrompts === false`); otherwise the blocks go on the wire images-first: `[{type:'image', mimeType, data}…, {type:'text', text}]`. Text may be empty for an image-only message. `files: [{ path }]` — picked through `pickFiles`, workspace-relative, ≤ 20 (`src/shared/attachments.js`); the host reads each one and appends an `<ide_opened_file path=…>` block after the active file (content inlined when it is text ≤ 32 KB and ≤ `dshAcp.attachFileContentMaxLines` lines and `dshAcp.attachFileContent`, otherwise path only; a path the active file already covers is skipped). A file outside the workspace, unreadable, or over the count refuses the whole prompt with a toast before any ACP call. |
| `cancel` | `{ tabId }` | stop the in-flight turn |
| `permission` | `{ tabId, requestId, optionId, rememberKind: boolean }` | answer one approval; `rememberKind=true` asks the policy to auto-allow this tool title for the rest of the session |
| `newSession` | — | open a fresh tab and make it active |
| `resumeSession` | `{ sessionId }` | open (or focus) a tab for a listed session |
| `closeSession` | `{ tabId }` | close the tab (and the server-side session) |
| `setActiveTab` | `{ tabId }` | user switched tab inside the webview |
| `setConfig` | `{ tabId, configId, value }` | `model` / `reasoning_effort` |
| `compact` | `{ tabId }` | `/compact`: the host asks the companion to run the runtime's compaction seam for this session (ACP has no compact method); refused with a toast without a connected companion, without a session, or mid-turn. The outcome lands on the tab as a `notice` (`tab.compacting` → `tab.compacted` / `tab.compactEmpty` / `tab.compactFailed.<code>` / `tab.compactTimeout`). |
| `openFile` | `{ path, line? }` | user clicked a file path in a message |
| `refreshSessions` | — | re-run `session/list` |
| `bannerAction` | `{ id }` | a runtime-banner button was clicked; `id` is a `BANNER_ACTION` (`install` / `npx` / `reconnect` / `logs`) |
| `answerQuestion` | `{ tabId, requestId, answers: [{ id, selected: string[], custom? }] }` | answer a companion-forwarded agent question (one item per question of the request) |
| `setTheme` | `{ theme: 'auto' \| 'dark' \| 'light' }` | header sun/moon button; the host persists `dshAcp.theme` and answers with a new `snapshot` (`settings.theme`) |
| `setAttachActiveFile` | `{ tabId, attach: boolean }` | the composer's "current file" chip × / re-enable; per tab (`tab.attachActiveFile`) |
| `setPermissionMode` | `{ mode: 'ask' \| 'allowSameKind' \| 'auto' }` | the composer's **Permissions** picker; the host persists `dshAcp.permissionMode` (global) — its config listener applies the policy, raises/lowers the auto-approve banner and answers with a `snapshot` (`settings.permissionMode`). Unknown modes are ignored (`false`). |
| `pickFiles` | `{ tabId }` | ➕ → "添加文件…": the host opens `vscode.window.showOpenDialog` (multi-select, workspace folder) and answers with `pickedFiles`; paths outside the workspace folder are refused with a toast. |
| `deleteSession` | `{ sessionId }` | history row trash: host closes the tab (if open), `session/close`, removes title/index entry and the persisted directory under `DSH_HOME/sessions/<encoded cwd>/<sessionId>/`; answers with `snapshot` + `sessions` |
| `deleteAllSessions` | `{}` | "清空历史": the same for every session in the index; answers with `snapshot` + `sessions` (empty history) |

Slash commands (`/new`, `/resume`, `/close`, `/model`, `/effort`, `/compact`, `/cancel`) are
parsed **inside the webview** and mapped onto the messages above; the host never
sees slash text.

`/model` and `/effort` open the same composer menu (`UI.REQUEST_PICKER` with the config id; `/effort`
focuses the effort header).

## Host → webview

| `type` | payload | notes |
| --- | --- | --- |
| `snapshot` | `{ runtime, tabs, activeTabId, sessions, settings }` | full replace; sent on `ready` and after any host-side reset |
| `patch` | `{ tab }` | replace the tab with this id (reducer produced a new state) |
| `runtime` | `{ runtime }` | runtime state/banner changed |
| `sessions` | `{ sessions }` | resumable session list changed |
| `closed` | `{ tabId }` | a tab was closed host-side (command palette, tree) |
| `activeTab` | `{ tabId }` | active tab changed host-side |
| `toast` | `{ level: 'info' \| 'warn' \| 'error', text }` | transient notice |
| `activeFile` | `{ activeFile }` | the active editor changed: `{ path, line, hasSelection, selectionLines, lines, bytes } \| null` (null = no editor / outside the workspace); also in `snapshot.settings.activeFile`. The host re-reads the active editor when a webview says `ready`, so the **first** snapshot already carries the file VS Code restored on startup (no editor event fires for it). |
| `pickedFiles` | `{ tabId, paths: [{ path, name, bytes }] }` | answer to `pickFiles`; the webview adds them to that tab's draft attachments (deduped by path, cleared on send). |

Messages are **state, not deltas**: the UI renders `tab` objects as given and
keeps only UI-local state (input draft, collapsed thoughts, open tool cards) keyed
by item ids so a `patch` does not reset them.

## Layout contract (feedback 2026-12-19)

The view is a single chat surface (no session tree above it). A slim 40 px **header** sits at the
top — one compact row that must fit a ~260–420 px wide sidebar: `[DSH wordmark] [current session
title ▾] … [+ new session] [history]`. The title is a ghost button that opens the **session
picker**; open sessions are listed there (group "已打开 / Open sessions", switch via `setActiveTab`,
close via `closeSession`), followed by the history grouped by `folder` (most recent first). No tab
strip: tabs never render as chips. The composer carries no "resume" button; the native view toolbar
only contributes stop / logs / reconnect.

The composer (feedback 2026-12-19, second round) is Claude Code shaped: `[toolbar: usage · changed-files
chip · runtime chip · bridge dot]`, then one rounded box whose bottom bar
is `➕ | model effort pill | 📎 chips … ⚡ mode chip | ↑` — the right button is a 32 px rounded-square
brand-filled **send** (arrow) that becomes a **stop** (square) while the turn runs. **No hint line**: the
"Enter to send" text is gone; the companion state is a tooltip-only dot. `➕` opens a menu above the box:
the attachment list (every chip with its own ×), *attach current file* (disabled while attached / no
editor), *add files…* and *add image…* (file picker; paste and drop work too). When
`settings.imagePrompts` is false the image item stays visible but its caption says the runtime does not
accept images.

**No native `<select>` anywhere** (feedback, fifth round — "redesign the menu, not the macOS popup"). All
three composer menus are redrawn listboxes (`Menu.jsx`: header · rows with label/description/check ·
divider) floating above the box, one open at a time (`data-menu` names them for outside-pointer
dismissal; Escape closes; nothing draws a focus ring):

- **Model · effort — one control** (after Claude Code's "Switch model or effort"): a pill `button
  role=combobox` showing the model name with the effort right behind it. Its listbox holds the model
  rows grouped by provider (description, check on the current one), a divider, then the effort section:
  a header that cycles the level on click and a chip row to pick one directly. Every pick applies at
  once and KEEPS the menu open — model and effort are adjusted together in one go; outside click or
  Escape closes. `state` ('live' | 'cached' | 'pending') is the pill's dot.
- **Mode**: the `⚡ <mode>` chip opens a right-aligned listbox of the three permission modes
  (label · description · check); **Shift+Tab** in the textarea cycles them.
- **➕**: the attachment menu above.

**The bar never wraps, and the view is a limit stop** (feedback, third round). The pill shrinks with an
ellipsized model name; the attachment viewport renders only the chips that fit (measured from a hidden row
that always holds every chip) and folds the rest into a `+N` chip that opens the menu; ➕ carries a badge
with the hidden count. The view never scrolls sideways and nothing paints outside the box: `body` is
`overflow: hidden`, `.app` has no min-width, and the box (a `container-type: inline-size`) compacts in
tiers — ≤ 380 px pill ≤ 140 / mode label ≤ 80; ≤ 300 px pill ≤ 110 / label ≤ 56; ≤ 240 px the
mode chip is bolt-only — and the `+N` chip is
dropped when it no longer fits (the badge carries the count). Verified down to a 200 px view.

## Shapes

```js
// Runtime (process) status — one per window.
runtime = {
  state: 'unresolved' | 'starting' | 'ready' | 'reconnecting' | 'stopped' | 'failed',
  attempt: number,            // reconnect attempt counter (0 until first retry)
  version: string | null,     // `dsh --version`
  source: string | null,      // 'setting' | 'path' | 'desktop' | 'npx'
  banner: null | {
    kind: 'info' | 'warn' | 'error',
    text: string,
    actions?: [{ id: string, label: string }],  // ids: 'install' | 'npx' | 'reconnect' | 'logs' | 'openDesktop'
  },
}

// One chat tab. Items are in display order.
tab = {
  tabId: string,
  sessionId: string | null,      // null until session/new succeeded
  title: string,                 // first user message digest, client-side (D-16)
  cwd: string,
  status: 'idle' | 'streaming' | 'awaiting_permission' | 'error' | 'disconnected',
  items: item[],
  permissions: permission[],     // pending approvals (1 at a time in practice)
  questions: question[],          // agent questions forwarded by the companion plugin (Phase 4); 1 open at a time in practice
  changedFiles: { path: string, display: string, kind: 'added' | 'modified' | 'deleted' }[],  // files the last turn changed on disk (companion snapshot diff; last wins)
  usage: { used: number, size: number },
  config: { options: configOption[], model: string, effort: string },  // current values
  error: null | string,          // human-readable, already localized by host
  notice: null | string,         // host-side info line ("Reconnected.", "Connecting to the runtime to load the model list…"); cleared by the next user message
  pendingConfig: { model?: string, reasoning_effort?: string },  // chosen before the session existed; applied right after creation
  attachActiveFile: boolean,     // whether prompts from this tab carry the active editor file (composer chip)
  lastStopReason: null | 'end_turn' | 'max_tokens' | 'refusal' | 'cancelled',
}

item =
  | { kind: 'user',      id, text, attachments?: [{ path, lines: number | null, kind: 'file' | 'selection' | 'image' }] }  // markers under the bubble (Claude Code style); kind=image → path = file name, text may be '' (image-only message, no bubble)
  | { kind: 'assistant', id, messageId, text, partial: boolean }   // partial = still streaming chunks with this messageId; rendered as markdown (webview/src/markdown.js: fenced code split here, math lifted into placeholders, the rest lexed by `marked` → headings, lists/tasks, tables, blockquotes, hr; `Markdown.jsx` maps the tree to vnodes, math via KaTeX MathML). Raw HTML is shown as text.
  | { kind: 'thought',   id, messageId, text, partial: boolean }
  | { kind: 'tool',      id, toolCallId, title, status: 'in_progress' | 'completed' | 'failed',
                        input: string | null,          // rawInput pretty-printed, may be long
                        output: string[],              // text parts of tool_call_update.content
                        cancelled: boolean }           // failed + "tool call aborted" (D-15)

permission = {
  requestId: string,            // JSON-RPC id; answers are deduped by this
  toolCallId: string,
  title: string,                // from the cached tool_call (D-6)
  input: string | null,
  options: [{ optionId, kind: 'allow_once' | 'reject_once', name }],
}

// The agent called ask_user_question; the companion plugin forwarded it and waits for `answerQuestion`.
question = {
  requestId: string,            // correlates the answer with the companion
  callId: string | null,        // tool call id (timed asks)
  status: 'open' | 'answered' | 'expired',   // expired = the runtime's timed wait ended; keep it visible, no longer answerable here
  intent: null | { kind: 'approval' | 'plan-review', approve: string, reject?: string, remember?: {...}, display?: {...} },
  questions: [{
    id: string,                 // echo in answers[].id
    question: string,
    detail: string | null,      // markdown; for plan-review it is the plan
    header: string | null,
    options: { label: string, description: string | null }[],
    multiSelect: boolean,
  }],
  answer: [{ id, selected: string[], custom? }] | null,   // what was sent
}

Intent answers follow DSH's own contract: `intent.approve` / `intent.reject` and, for approval,
`intent.remember.approve` / `.reject` are option labels — "remember" is expressed by selecting the
remember variant instead of the plain action label (no extra wire field).

runtime.bridge = 'unavailable' | 'disconnected' | 'connected'   // companion plugin reachability (questions/changes)
// Companion ⇄ extension frames (src/bridge/server.js, companion/dsh-vscode-bridge): companion → extension
// `hello` · `question` · `question-expired` · `changes` · `compacted`; extension → companion `welcome` · `answer`
// · `compact { requestId, sessionId }`. `compacted` answers a compact with `ok` + (`items`,`tokens` | `empty`) or
// `ok:false` + `code` (`busy|cancelled|changed|summary|commit|persistence` from ManualCompactionError, or
// `no-agent|unavailable|internal` from the plugin) + `message`; the host localizes known codes.

// Visual language: DSH desktop tokens (docs/dsh-theme-tokens.json), light + dark. Effective theme =
// settings.theme when it is 'dark'/'light', else body[data-vscode-theme-kind] (VS Code). The webview
// sets `data-dsh-theme="dark|light"` on its root from that and the token blocks key off it.
// Brand font Montserrat ships in webview/fonts (OFL).

configOption = { id: 'model' | 'reasoning_effort', name, currentValue,
                 options: [{ value, name, description?, group?, groupName? }] }  // groups flattened
// Pickers: use `tab.config.options` when non-empty; otherwise fall back to `settings.cachedConfigOptions`
// (marked "cached" visually) and show `tab.pendingConfig` values as the current selection. Selecting
// always posts `setConfig`; the host queues it until the session exists.

sessions = [{ sessionId, cwd, folder, title, open: boolean, updatedAt: number | null }]
// Global history (every workspace folder the extension has seen): open = already a tab (switch to it
// with setActiveTab), otherwise resumeSession(sessionId). `folder` = basename(cwd) for grouping.

settings = { locale: string, theme: 'auto' | 'dark' | 'light',
  cachedConfigOptions: configOption[] | null,   // last model/effort list seen from this runtime version → instant pickers
  activeFile: { path, line, hasSelection, lines, bytes } | null,
  permissionMode: 'ask' | 'allowSameKind' | 'auto', attachOpenFile: boolean, attachSelection: boolean,
  imagePrompts: boolean }   // the runtime's initialize-time `promptCapabilities.image` (dsh-acp derives it from the profile's default model)
// locale: VS Code display language (BCP-47); the UI treats zh* as Chinese, anything else as English.
```

## ids and ordering

- `user`/`assistant`/`thought` ids are stable strings the host assigns; a `patch`
  with the same `id` means "same item, maybe more text".
- Assistant chunks that share a `messageId` are concatenated into one item.
- A new `messageId` after a previous assistant item starts a new item.
- Tool `output` grows via `tool_call_update` matched on `toolCallId`.

## Errors the UI must show without host help

- `acquireVsCodeApi` missing → render a one-line "open inside VS Code" notice.
- Unknown message `type` → ignore (forward-compat).
