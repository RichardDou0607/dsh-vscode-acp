# Packaging and release (local-only MVP)

The MVP is **not** published to the Marketplace (PLAN §0 non-goal ⑤). Everything below happens on
your machine.

## Build the VSIX

```sh
npm install
npm run build      # dist/extension.js (ESM, deps inlined) + dist/webview.js (Preact IIFE)
npm test           # unit
npm run test:integration
npm run test:ext      # real extension host + real dsh (opens VS Code)
npm run test:reload   # two VS Code launches: server-side session persistence + resume
npm run test:installed  # the packaged VSIX itself (unpacked), real ~/.dsh, Chinese host strings
npm run contract:matrix -- --npx <previous-version>   # ACP contract on several dsh builds
npm run package       # → dsh-vscode-acp-<version>.vsix
```

`npm run package` runs `vsce package --no-dependencies --allow-missing-repository`. Dependencies
are bundled by esbuild, so `--no-dependencies` keeps `node_modules` out of the package;
`.vscodeignore` excludes sources, tests, spikes, docs and the dev harness. Expected size ≈ 250 KB
(≈ 900 KB of it is `dist/extension.js` with the ACP SDK, MCP server and zod inlined).

## Install / update / rollback

```sh
code --install-extension dsh-vscode-acp-0.1.0.vsix
code --list-extensions --show-versions | grep dsh-vscode-acp
```

- **Update**: install the new VSIX (same publisher/id) and reload the window.
- **Rollback**: install the previous VSIX; `~/.dsh` is untouched by the extension, so sessions
  and credentials survive. Extension state (tab registry, accepted-change list, IDE MCP token)
  lives in VS Code's storage and is versioned by key names, not by extension version.

## Signing

Not configured. VS Code shows the extension as unsigned from a local VSIX; that is expected for
the MVP. If Marketplace publishing becomes a goal, `vsce package` signs with the Marketplace
pipeline and `@types/vscode`/`engines.vscode` must match (currently pinned to `^1.94.0`).

## Version pins

| What | Where | Why |
| --- | --- | --- |
| `engines.vscode` | `package.json` | `@types/vscode` must not exceed it (vsce enforces) |
| `dshAcp.pinVersion` | user setting (default `0.3.0-rc.4`) | npx fallback + "verified against" banner |
| `@agentclientprotocol/sdk` | `dependencies` | ACP v1 client; compatibility is judged by `protocolVersion`, not the SDK version |
| `@modelcontextprotocol/server` ≥ 2.5 | `dependencies` | DSH's MCP client speaks the 2026-07-28 handshake (PLAN D-14) |

## Release checklist

1. `npm run contract:matrix -- --npx <previous-version>` — all targets OK.
2. `npm test && npm run test:integration && npm run test:ext` — all green; on machines without model
   keys (VM, CI, Windows/Linux) run `npm run test:nocred` instead of `test:ext`.
3. Update `PLAN.md` (phase record) and `README.md` (status/settings); bump `version` in
   `package.json` (SemVer: the first published-ready build is `0.1.0`).
4. `npm run package`, install the VSIX locally, click through the manual list below.
5. `git tag v<version>`.

## Manual E2E list (things the automated smoke cannot do)

- [x] **Reload window** with two open sessions — verified on the real machine (2026-12-19) with the
      installed VSIX: both tabs return, both resume with the "resumed" notice, history is not
      replayed. `npm run test:reload` covers the durable half automatically (VS Code's *test* window
      does not flush extension storage on exit, so the client-side tab registry cannot be asserted
      across test launches; a real "Reload Window" does flush it).
- [ ] `dshAcp.command` pointing to a broken path on a machine **without** `dsh` anywhere: first
      activation shows the install banner with both buttons.
- [ ] Chinese/emoji/very long lines in the composer and in assistant messages.
- [ ] Editor tab (not side bar) chat: `DSH: Open Chat in Editor Tab`, close and reopen.
- [ ] Dark ↔ light theme switch while a diff proposal tab is open.
