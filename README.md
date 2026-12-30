# dsh-vscode-acp

DSH for VS Code — a native VS Code chat extension whose agent runtime is
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), driven
through the **official ACP profile** (`dsh --profile acp`, ACP v1 over stdio).
The extension owns the runtime as a child process and exposes a small loopback
MCP server so the agent can use the editor: diagnostics, open editors, open files,
and **native diff review** of proposed edits (nothing is written until you accept).

Status: **Phases 1–4 complete + two real-machine UX feedback rounds** — verified on VS Code 1.151
against DSH 0.3.0-rc.4 (macOS) and DSH 0.4.0-rc.2 (Windows, 2026-12-30), with the ACP contract
regression green on 0.3.0-rc.3, 0.3.0-rc.4 and 0.4.0-rc.2.
UI language follows VS Code's display language (English / 简体中文); the chat is drawn with the
DSH desktop design tokens (`docs/dsh-theme-tokens.json`) and Montserrat in two themes — **黑底**
and **白底** — following VS Code or forced with the header's sun/moon button.
Design, decisions and the phased plan live in [PLAN.md](./PLAN.md); the host↔UI message contract is
[docs/webview-protocol.md](./docs/webview-protocol.md); help for users is
[docs/troubleshooting.md](./docs/troubleshooting.md); building/releasing is [docs/packaging.md](./docs/packaging.md).

## Layout

- `src/` — extension host: runtime resolver/process manager, ACP client, session store,
  permission policy, IDE MCP server, controller, webview bridge
- `webview/` — Preact chat UI (`dev.html` runs it outside VS Code with canned traffic)
- `test/` — `unit/` (node:test), `integration/` (fake ACP agent), `extension/` (real host smoke)
- `spike/` — Phase 0 protocol probes + sanitized fixtures; `scripts/contract.mjs` turns them
  into the ACP contract regression

## Prerequisites

- `dsh` reachable by the extension (any one of): `dshAcp.command` setting → `dsh` on `PATH` →
  the desktop app's bundled CLI (macOS: `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`;
  Linux: `/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh`; Windows: the per-user / per-machine
  install dirs' `resources\runtime\cli\bin\dsh.cmd`, and — for an install into a custom folder such as
  `D:\DeepSeek Harness` — the `InstallLocation` the installer wrote to the Uninstall registry key)
  → `npx --yes @deepseek-ai/dsh@<dshAcp.pinVersion>`
- Node ≥ 20 for building

## Build, test, package

```sh
npm install
npm run build            # dist/extension.js + dist/webview.js
npm test                 # unit tests
npm run test:integration # ProcessManager + AcpClient against test/integration/fake-agent.mjs
npm run test:ext         # REAL extension host + REAL dsh (opens VS Code; end to end)
npm run test:reload      # two VS Code launches: sessions persisted by one process resume in the next
npm run test:nocred      # credential-free phase (VMs / CI / other platforms): runtime ready, eager session, ready snapshot, persistence
npm run test:installed   # the packaged VSIX (unpacks *.vsix), real ~/.dsh, zh-CN host strings via dshAcp.uiLanguage
npm run package          # dsh-vscode-acp-<version>.vsix (local install only)
```

### Platform status

| Platform | Status | Verified by |
| --- | --- | --- |
| macOS (arm64) | ✅ full suite | `test:ext` 41/41 · `test:installed` 7/7 · `layout_assert` |
| Linux (arm64, Ubuntu 24.04 VM) | ✅ build + unit + integration + real VS Code (no model keys) | `npm test` 82 · `test:integration` 27 · `test:nocred` 4/4 against both dsh 0.2.1-rc.2 (PATH) and 0.3.0-rc.4 (npx fallback) · `vsce package` |
| Windows 11 (x64, VS Code 1.151.1 user install, DSH 0.4.0-rc.2 desktop install in a custom dir) | ✅ full suite on a real machine (2026-12-30) | `npm test` 87 · `test:integration` 28 · `npm run contract` 25/25 invariants (5 probes, 51 steps) · `test:nocred` 4/4 · `test:ext` 41/41 · `test:installed` 7/7 · `test:reload` 5/5 · `vsce package` |

One VSIX for every platform (`engines.vscode ^1.101.0`); platform differences live only in the runtime
resolver / spawn options. `dshAcp.command` accepts a bare path or a command line
(`npx --yes @deepseek-ai/dsh@0.3.0-rc.4`, `"/opt/DeepSeek Harness/…/dsh" --profile acp`). On Linux the
desktop-app CLI path (`/opt/DeepSeek Harness/…`) is a best guess — set `dshAcp.command` if yours differs.

Install the VSIX with `code --install-extension dsh-vscode-acp-0.6.8.vsix`, then open the **DSH**
view — it lives in the **Secondary Side Bar** on the right (top-right "DSH" icon). One compact
header: the current session's title (click to switch or close open sessions), **+** for a new
session and a **history** button listing every session across all folders; the model / reasoning
menu is usable the moment a session is created (a cached model list shows instantly while the
runtime connects, and a model chosen before the session exists is applied as soon as it does). The
composer is Claude Code shaped: one rounded box with the text on top and, inside it at the bottom, the
control bar `➕ | model effort pill | 📎 chips … ⚡ mode chip | ↑` — the 32 px rounded-square
brand-filled **send** button at the right edge (a **stop** square while the agent works; Enter sends,
Shift+Enter is a newline, no hint line). **The bar never wraps**: a long model name is ellipsized, and
attachment chips beyond what fits fold into a `+N` chip (with a count badge on ➕) that opens the list.
The view is a **limit stop**: it never scrolls sideways and nothing ever paints outside the box. As the
side bar gets narrower the bar compacts in tiers (pill 200 → 140 → 110 px, the permission chip drops its
label and becomes a bolt-only control, the `+N` chip gives way to the ➕ badge) — the bar stays one line
down to a 200 px view. **No native popups**: the pill is one control (after Claude Code's "Switch model
or effort") — its menu lists the models (grouped by provider) and, below a divider, the effort section
(a header that cycles the level on click plus a chip row to pick one); the `⚡` chip opens the same kind
of menu for the permission modes, and **Shift+Tab** in the message box cycles them. Nothing draws a
focus ring. **`/compact`** condenses the older history on demand (through the companion plugin, see
below; the tab reports how many items were compacted). `/model` and `/effort` open the model menu.
`➕` attaches the
**current file** (the file VS Code restored on startup is already there as a 📎 chip — × keeps it out of
that session), **adds files** (multi-select from the workspace; small text files are inlined as
`<ide_opened_file>` blocks, larger or binary ones travel by path; ≤ 20 per message) or **adds images**
(file picker, paste, or drop; PNG/JPEG/WebP/GIF, ≤ 10 MB each, ≤ 20 per message, shown as thumbnail
chips until sent). The bar carries the model / reasoning-effort pill and the **permissions** chip (writes
`dshAcp.permissionMode`). The same **DSH icon also sits in the editor
title bar, top right** (where Claude Code puts its button) — it shows even when the Secondary Side
Bar is hidden and opens it; hide it with `dshAcp.hideTitleBarButton`. For development press F5
("Run Extension").

Deep link: `vscode://richarddou.dsh-vscode-acp/open?prompt=<urlencoded>&session=<id>` opens a
new (or the given) session and sends the prompt.

## IDE tools the agent can call

| Tool | What it does |
| --- | --- |
| `openDiff(old, new, contents, tab_name)` | Opens a native diff tab and waits for you: ✓ Accept writes the file (`FILE_SAVED`), ✗ Reject or closing the tab writes nothing (`DIFF_REJECTED`). Still thinking after ~55 s → `DIFF_PENDING`, the agent keeps waiting with `getDiffResult`. |
| `getDiffResult(tab_name)` | Waits (≤55 s) for your decision on an open proposal. |
| `close_tab` / `closeAllDiffTabs` | Close proposal tabs (closing = rejecting). |
| `getDiagnostics(uri?)` | VS Code problems for one file or the workspace. |
| `getOpenEditors()` | Open editors with cursor lines (gated by `dshAcp.attachOpenFile`). |
| `openFile(uri, line?)` | Takes you to a file/line the agent mentions. |

**DSH: Review Session Changes** (tree view toolbar) shows a read-only diff of everything you accepted.
Paths outside the workspace folders are refused (`PATH_OUTSIDE_WORKSPACE`).

## After every DSH upgrade: `npm run contract`

The extension depends on the exact ACP surface of `dsh --profile acp` (see
`spike/REPORT.md` §1). `npm run contract` re-runs the three probes against the
local `dsh`, asserts 21 invariants the extension's adapter and reducer rely on,
and prints shape differences versus the previous version's fixture. Exit 1 means
the runtime drifted — fix `src/` before trusting the new version. Re-check the
assertions without re-running the probes with `npm run contract -- --fixtures-only`.
Run it against several builds with `npm run contract:matrix -- --npx 0.3.0-rc.3`
(downloads that version on first use) or `DSH_MATRIX="label=/path/to/dsh"`.

Current matrix: **rc.4 (mac, local) 21/21 · rc.3 (mac, npx) 21/21 · 0.4.0-rc.2 (Windows, desktop CLI) 25/25**.
On Windows a bare `DSH_BIN=dsh` is resolved to the `dsh.cmd` on PATH (`where.exe`); a `.cmd` launcher
runs through cmd.exe as one quoted command line, and the probes link your credentials into the isolated
DSH_HOME with a hard link / junction when the symlink privilege is absent (Developer Mode off).

## Agent questions (Phase 4, optional)

ACP has no elicitation, so by default the agent can only ask in prose. The companion plugin
[`companion/dsh-vscode-bridge`](./companion/dsh-vscode-bridge) adds the `ask_user_question` tool to a
**derived** profile and forwards questions to the extension over a loopback WebSocket; they render as
cards in the chat. Enable it (additive, reversible) with two commands — see
[docs/companion.md](./docs/companion.md).

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `dshAcp.command` | `""` | Explicit `dsh` path (empty = auto-resolve) |
| `dshAcp.profile` | `acp` | Profile to launch; derive a dedicated profile later to get plugins inside VS Code |
| — (DSH profile) | — | The model list comes from the profile's LLM providers. The `vscode` profile used on this machine composes DeepSeek **and** the GLM provider (`@deepseek-ai/dsh-llm-pi-ai`, `zai-coding-cn`: GLM-5.3 / 5.3-Flash / 5.4 / 5.3-FlashX) via `~/.dsh/profiles/vscode/cordis.patch.yml`; add other providers the same way (copy the block from the desktop profile's patch). |
| `dshAcp.pinVersion` | `0.4.0-rc.2` | npx fallback version + "verified against" banner |
| `dshAcp.permissionMode` | `ask` | `ask`: every sandbox escalation shows a card; `allowSameKind`: once you allow a tool, that tool title is auto-allowed for the session; `auto`: **nothing is asked** — explicit opt-in with a persistent warning banner. Switchable from the chat: the composer's **Permissions** picker writes this setting (global). |
| `dshAcp.ideMcpPort` | `47321` | Preferred loopback port for the IDE MCP server (random fallback when busy — e.g. a second VS Code instance) |
| `dshAcp.attachOpenFile` / `dshAcp.attachSelection` | `true` | Append `<ide_opened_file>` / `<ide_selection>` to every prompt |
| `dshAcp.attachFileContent` | `true` | Inline the active file's content inside the `<ide_opened_file>` attachment (Claude Code style "add this file to the session"); files above `dshAcp.attachFileContentMaxLines` (400) are attached by path only |
| `dshAcp.traceProtocol` | `false` | Redacted ACP wire trace in the "DSH (ACP)" output channel; toggling takes effect immediately |
| `dshAcp.uiLanguage` | `auto` | UI language for chat, banners, tree and quick picks: `auto` follows VS Code's display language (zh* → 简体中文), or force `en` / `zh-CN`; takes effect immediately |
| `dshAcp.theme` | `auto` | Chat theme: `auto` follows the VS Code theme kind (dark = DSH black `#151517`, light = DSH white), or force `dark` / `light`. The header's sun/moon button writes this setting |
| `dshAcp.focusOnStartup` | `true` | On every window startup, show the DSH chat in the Secondary Side Bar — a window restores whatever view was last visible there (e.g. Copilot) and some extensions re-focus theirs late, so the view is asserted again after 1.5 / 3 / 5 / 8 s until it is visible |
| `dshAcp.purgeHistoryOnStartup` | `false` | One-time cleanup: on the next activation delete every session in the chat history (persisted files under `~/.dsh/sessions` included, open tabs closed), then reset itself to `false` |

## Known limits (by design, see PLAN.md §1.3)

- Assistant markdown is rendered with `marked` + KaTeX (MathML output, no KaTeX stylesheet or fonts):
  headings, ordered/unordered and task lists, GFM tables (aligned, scroll inside their own box when
  wide), blockquotes, horizontal rules, inline code, links, clickable `path/to/file.ts:12` references,
  and math — `$…$` / `\(…\)` inline, `$$…$$` / `\[…\]` display (a formula KaTeX cannot parse is shown
  as its source). Raw HTML in a message is displayed as text, never injected; remote images are not
  fetched (the alt text becomes a link).
- No token-level streaming: messages/thoughts arrive as committed chunks; the UI shows a
  working indicator plus tool activity while waiting.
- No elicitation (agent questions) through ACP; no plan/todo/title views.
- Images depend on the runtime's `promptCapabilities.image`, which `dsh-acp` decides **at initialize from
  the profile's default model** (the `acp` row inserted by `dsh-acp-app` is hard-coded to
  `deepseek-official/deepseek-v4-flash`, text-only → `image:false`). With `image:false` the composer still
  lets you attach images but the host refuses to send them with a toast that says why; to enable them, add
  an `acp` row override to your profile (`~/.dsh/profiles/<profile>/cordis.patch.yml`, e.g.
  `- id: acp` / `config: { provider: zai-coding-cn, model: glm-5.4 }`) — the side effect is that new
  sessions default to that model; the session picker can still switch to any other model, and a text-only
  model then rejects image prompts with the runtime's own "does not declare image input" error on the tab.
- `acp` profile has the factory tool stack only (user plugins are not mounted — D-7).
- Resumed sessions do not replay earlier messages; the transcript stays in `~/.dsh`.
- A session whose files were deleted elsewhere (e.g. **Clear history** in another window) cannot be
  resumed — the tab recovers as a fresh session with a notice instead of an error, and such entries
  are pruned from the history picker.
- Agent questions and changed-file notifications need the companion plugin (above); without it the
  composer hint says *questions unavailable* and no changed-files chip appears.
- `/compact` also needs the companion plugin: ACP has no compact method, so the extension asks the
  plugin to run the runtime's own compaction seam. Without it the command is refused with a toast.
- DSH's MCP tool calls time out after 60 s, hence the `DIFF_PENDING` / `getDiffResult` dance for
  slow reviews; asking the runtime to wait longer is an upstream (Phase 4-A) item.
- The agent decides whether to use `openDiff` (the tool description steers it); DSH's own file
  tools still write directly. Sub-agent calls cannot be told apart through ACP, so `getOpenEditors`
  is gated by setting only.
- Runtimes without `session/resume` or HTTP MCP (stock ACP v1) get a warning banner, open sessions
  show an actionable "cannot resume" error, chat still works; a `protocolVersion` mismatch is
  surfaced as a banner instead of a crash (both covered by the smoke suite).
