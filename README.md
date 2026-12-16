# dsh-vscode-acp

DSH for VS Code — a native VS Code chat extension whose agent runtime is
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), driven
through the **official ACP profile** (`dsh --profile acp`, ACP v1 over stdio).
The extension owns the runtime as a child process and exposes a small loopback
MCP server so the agent can use the editor (diagnostics, native diff review).

Status: **Phase 0 spike** — proving the ACP loop against DSH 0.3.0-rc.3.
Design, decisions and the phased plan live in [PLAN.md](./PLAN.md); the Claude
Code reverse-engineering notes that shaped it are in
[`../research/claude-code-vscode-ide-protocol.md`](../research/claude-code-vscode-ide-protocol.md).

## Layout

- `spike/` — protocol probe and sanitized fixtures (Phase 0)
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
