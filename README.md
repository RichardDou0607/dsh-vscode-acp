# dsh-vscode-acp

DSH for VS Code — a native VS Code chat extension whose agent runtime is
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), driven
through the **official ACP profile** (`dsh --profile acp`, ACP v1 over stdio).
The extension owns the runtime as a child process and exposes a small loopback
MCP server so the agent can use the editor (diagnostics, native diff review).

Status: **Phase 0 spike complete** — ACP loop proven against DSH 0.3.0-rc.3 and
re-verified unchanged on 0.3.0-rc.4. Phase 1 (the extension) is next.
Design, decisions and the phased plan live in [PLAN.md](./PLAN.md); the Claude
Code reverse-engineering notes that shaped it are in
[`../research/claude-code-vscode-ide-protocol.md`](../research/claude-code-vscode-ide-protocol.md).

## Layout

- `spike/` — protocol probe and sanitized fixtures (Phase 0)
- `scripts/contract.mjs` — ACP contract regression (run after every DSH upgrade)
- `src/`, `webview/`, `test/` — extension (Phase 1+)

## Prerequisites

- `dsh` on `PATH` (the desktop app's bundled CLI works; on macOS install it via
  the app menu "DeepSeek Harness → 管理 dsh 命令", or symlink
  `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`
  into `/usr/local/bin`)
- Node ≥ 20

## Spike

```sh
npm install
npm run spike
```

## After every DSH upgrade: `npm run contract`

The extension depends on the exact ACP surface of `dsh --profile acp` (see
`spike/REPORT.md` §1). `npm run contract` re-runs the three probes against the
local `dsh`, asserts ~20 invariants the extension's adapter and reducer rely on,
and prints shape differences versus the previous version's fixture. Exit 1 means
the runtime drifted — fix `src/` before trusting the new version.
