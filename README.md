# dsh-vscode-acp

DSH for VS Code — a native VS Code chat extension whose agent runtime is
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), driven
through the **official ACP profile** (`dsh --profile acp`, ACP v1 over stdio).
The extension owns the runtime as a child process and exposes a small loopback
MCP server so the agent can use the editor (diagnostics now; native diff review in Phase 2).

Status: **Phase 1 (MVP extension) complete** — verified on VS Code 1.151 against
DSH 0.3.0-rc.3 and 0.3.0-rc.4 (ACP contract unchanged between them).
Design, decisions and the phased plan live in [PLAN.md](./PLAN.md); the host↔UI
message contract is [docs/webview-protocol.md](./docs/webview-protocol.md).

## Layout

- `src/` — extension host: runtime resolver/process manager, ACP client, session store,
  permission policy, IDE MCP server, controller, webview bridge
- `webview/` — Preact chat UI (`dev.html` runs it outside VS Code with canned traffic)
- `test/` — `unit/` (node:test), `integration/` (fake ACP agent), `extension/` (real host smoke)
- `spike/` — Phase 0 protocol probes + sanitized fixtures; `scripts/contract.mjs` turns them
  into the ACP contract regression

## Prerequisites

- `dsh` reachable by the extension (any one of): `dshAcp.command` setting → `dsh` on `PATH` →
  the desktop app's bundled CLI (macOS: `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`)
  → `npx --yes @deepseek-ai/dsh@<dshAcp.pinVersion>`
- Node ≥ 20 for building

## Build, test, package

```sh
npm install
npm run build            # dist/extension.js + dist/webview.js
npm test                 # unit tests
npm run test:integration # ProcessManager + AcpClient against test/integration/fake-agent.mjs
npm run test:ext         # REAL extension host + REAL dsh (opens VS Code; ~20 s)
npm run package          # dsh-vscode-acp-<version>.vsix (local install only)
```

Install the VSIX with `code --install-extension dsh-vscode-acp-0.1.0.vsix`, then open the
**DSH** view in the Activity Bar. For development press F5 ("Run Extension").

## After every DSH upgrade: `npm run contract`

The extension depends on the exact ACP surface of `dsh --profile acp` (see
`spike/REPORT.md` §1). `npm run contract` re-runs the three probes against the
local `dsh`, asserts ~20 invariants the extension's adapter and reducer rely on,
and prints shape differences versus the previous version's fixture. Exit 1 means
the runtime drifted — fix `src/` before trusting the new version. Re-check the
assertions without re-running the probes with `npm run contract -- --fixtures-only`.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `dshAcp.command` | `""` | Explicit `dsh` path (empty = auto-resolve) |
| `dshAcp.profile` | `acp` | Profile to launch; derive a dedicated profile later to get plugins inside VS Code |
| `dshAcp.pinVersion` | `0.3.0-rc.4` | npx fallback version + "verified against" banner |
| `dshAcp.permissionMode` | `ask` | `ask`: every sandbox escalation shows a card; `allowSameKind`: once you allow a tool, that tool title is auto-allowed for the session |
| `dshAcp.ideMcpPort` | `47321` | Preferred loopback port for the IDE MCP server (random fallback when busy) |
| `dshAcp.attachOpenFile` / `dshAcp.attachSelection` | `true` | Append `<ide_opened_file>` / `<ide_selection>` to every prompt |
| `dshAcp.traceProtocol` | `false` | Redacted ACP wire trace in the "DSH (ACP)" output channel |

## Known limits (by design, see PLAN.md §1.3)

- No token-level streaming: messages/thoughts arrive as committed chunks; the UI shows a
  working indicator plus tool activity while waiting.
- No elicitation (agent questions) through ACP; no plan/todo/title views.
- Images are disabled in the `acp` profile (`promptCapabilities.image:false`).
- `acp` profile has the factory tool stack only (user plugins are not mounted — D-7).
- Resumed sessions do not replay earlier messages; the transcript stays in `~/.dsh`.
