# Troubleshooting

Everything below is observable from the **DSH (ACP)** output channel (`DSH: Show Logs`). Turn on
`dshAcp.traceProtocol` to see every ACP request/response (redacted); the setting takes effect
immediately.

## "DSH runtime not found"

The extension resolves `dsh` in this order: `dshAcp.command` → `dsh` on `PATH` → the desktop app's
bundled CLI (on Windows also every directory the installer recorded in the Uninstall registry, so a
desktop install into e.g. `D:\DeepSeek Harness` is found without any setting) →
`npx --yes @deepseek-ai/dsh@<dshAcp.pinVersion>`. The banner's **How to install**
button copies the symlink command for the desktop app's CLI (macOS):

```sh
sudo ln -s "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" /usr/local/bin/dsh
```

or set `dshAcp.command` to any `dsh` executable. **Retry with npx** sets `dshAcp.command` to the
pinned npx invocation (first run downloads ~11 MB).

On Windows the bundled CLI is a `.cmd` shim; set `dshAcp.command` to its full path when auto-resolution
does not find it — the path may contain spaces and is quoted for you, e.g.
`D:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`. `npx` is `npx.cmd` there and is likewise run
through cmd.exe.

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

## "Invalid params: session is not resumable: <id>"

The runtime has no persisted files for that session (`~/.dsh/sessions/…/<id>/` is gone) — typically
because **Clear history** or `dshAcp.purgeHistoryOnStartup` ran in *another* window: it deletes every
folder's session files but can only close the tabs of the window it ran in, so other windows' tab
registries kept the id. Since 0.6.5 this never leaves an error tab: on the next startup (or when the
entry is picked from history) the extension drops the stale id from the index, keeps the tab as a
**fresh session** and shows "The previous session (<id>…) can no longer be resumed … A new session
was created here". History entries whose files are gone are pruned from the picker automatically.
If you still see the message on an older build, close that tab and open a new session.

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

On Windows point the probes at the launcher with `DSH_BIN` (`set DSH_BIN=D:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`
in cmd, `$env:DSH_BIN = '…'` in PowerShell) or put `dsh.cmd` on `PATH`; a bare `dsh` is resolved to the
`.cmd` on `PATH` automatically. The companion probe and the Phase 4 smoke derive an isolated profile next to
your credentials: without the symlink privilege (Developer Mode off) they fall back to a hard link (files)
or a junction (the `llm-deepseek` directory) and remove it afterwards. `npm run test:nocred` is the
credential-free subset; `npm run test:ext` needs the `vscode` profile described in
[docs/companion.md](./companion.md) plus the `llm-pi-ai` provider block from your desktop profile for the
image end-to-end step.

Fix `src/` before trusting the new version if any invariant fails; the output prints exactly which
shape moved versus the previous fixture.
