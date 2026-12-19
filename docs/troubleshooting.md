# Troubleshooting

Everything below is observable from the **DSH (ACP)** output channel (`DSH: Show Logs`). Turn on
`dshAcp.traceProtocol` to see every ACP request/response (redacted); the setting takes effect
immediately.

## "DSH runtime not found"

The extension resolves `dsh` in this order: `dshAcp.command` → `dsh` on `PATH` → the desktop app's
bundled CLI → `npx --yes @deepseek-ai/dsh@<dshAcp.pinVersion>`. The banner's **How to install**
button copies the symlink command for the desktop app's CLI (macOS):

```sh
sudo ln -s "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" /usr/local/bin/dsh
```

or set `dshAcp.command` to any `dsh` executable. **Retry with npx** sets `dshAcp.command` to the
pinned npx invocation (first run downloads ~11 MB).

## "Runtime exited (code …). Reconnecting…"

The child process died. The extension retries with backoff (1 s → 30 s) and resumes every open
session automatically (`session/resume` carries the IDE MCP server, so IDE tools keep working).
The banner shows the exit code/signal; the channel has the last lines of the runtime's stderr.
If this repeats, run `npm run contract` against your `dsh` — a DSH upgrade may have changed the
ACP surface.

## "This session is open in the desktop app or another window"

DSH allows one writer per session (`resume` fails with *already owned by an active write handle*).
Close the session there, then resume it here. The session still appears in `session/list` while
held, so the list alone cannot tell you.

## "Runtime output is polluted (N+ non-JSON lines on stdout were dropped)"

Something the runtime loaded (a plugin, a deprecation warning) writes to stdout. The extension
drops those lines so the transport survives and warns past 5 lines. Find the culprit with
`dsh --profile acp --dump-config` and the runtime's own logs.

## "Running dsh X; Y is the version this build was verified against"

Informational. Run `npm run contract` once against X; if all invariants hold, bump
`dshAcp.pinVersion`.

## IDE tools are missing (agent says `unknown tool "mcp__vscode__…"`, or `getDiagnostics` fails)

- After a **runtime restart** the extension re-mounts the IDE server on `session/resume` — this
  needs DSH ≥ 0.3.0-rc.3 behaviour (verified by the `resume-mcp` contract probe).
- Port `dshAcp.ideMcpPort` busy → the server falls back to a random port and the banner says so;
  sessions created **before** the fallback keep the old URL. Start a new session or free the port.
- `getOpenEditors` returns `GET_OPEN_EDITORS_DISABLED` when `dshAcp.attachOpenFile` is off.

## openDiff proposals

- Nothing is written until you click ✓ (**DSH: Accept Proposed Change**) or run the command from
  the palette. ✗ or closing the tab rejects (`DIFF_REJECTED`).
- If you need more than ~55 s the agent receives `DIFF_PENDING` and keeps waiting through
  `getDiffResult`; the tab stays open. Take your time.
- The right-hand side is editable; what you leave there is exactly what Accept writes. Cmd+S on
  the proposal is not intercepted — use ✓.
- `PATH_OUTSIDE_WORKSPACE`: proposals are limited to the workspace folders.

## Permissions

`ask` shows a card for every sandbox escalation. `allowSameKind` remembers allowed tool titles per
session. `auto` allows everything without asking and keeps a warning banner visible — turn it off
the moment you are done with the task that needed it.

## After upgrading DSH

```sh
npm run contract                 # probes + invariants against the local dsh
npm run contract:matrix -- --npx 0.3.0-rc.3   # also against another version via npx
npm run test:ext                 # real VS Code + real dsh end-to-end (opens a window)
```

Fix `src/` before trusting the new version if any invariant fails; the output prints exactly which
shape moved versus the previous fixture.
