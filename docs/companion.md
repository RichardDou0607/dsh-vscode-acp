# Companion plugin: let the agent ask you questions (Phase 4)

Out of the box the extension talks to `dsh --profile acp`. ACP has **no elicitation**: when the agent
wants to ask you something it has no way to reach a UI — and the stock `acp` template does not even
compose the `ask_user_question` tool row, so the model can only ask in prose. The companion plugin
closes that gap without touching DSH itself.

```
VS Code extension ─── ACP (stdio) ──────────────► dsh --profile vscode
      │                                                │
      │  WebSocket /bridge on the IDE MCP HTTP server  │  dsh-vscode-bridge (this plugin)
      ◄──────── question · question-expired · changes ─┤  + ask_user_question tool row
      ───────────── answer ───────────────────────────►│
```

## What you get

- The agent can call `ask_user_question`; the question appears as a **card** in the chat (options,
  multi-select, free text, approval / plan-review intents) and the agent waits for your answer.
- Timed asks: if the runtime's wait ends first, the card turns into an "expired" note; nothing hangs.
- **Changed files**: after each turn the composer shows "N file(s) changed" (added / modified /
  deleted in the tooltip; click opens the first one). The plugin diffs the working directory on disk
  between `turn/start` and `turn/end`, so bash writes count too — no desktop-only recorder needed.
- Without the plugin nothing changes: the extension shows *questions unavailable* in the composer
  hint and the runtime behaves exactly like `acp`.
- UI language follows VS Code's display language (Chinese for `zh*`, English otherwise), in the
  chat, the banners and the tree/quick-picks alike.

## Enable it (additive, reversible)

```sh
dsh --profile vscode --from-default-profile acp
dsh plugin --profile vscode add /path/to/dsh-vscode-acp/companion/dsh-vscode-bridge
```

Then set **`dshAcp.profile`** to `vscode` and reload the window. The extension launches
`dsh --profile vscode` and passes the bridge endpoint to the plugin through the child environment
(`DSH_VSCODE_BRIDGE_URL`, `DSH_VSCODE_BRIDGE_TOKEN`); the composer hint disappears when the
companion has connected.

Rollback: `dsh plugin --profile vscode remove dsh-vscode-bridge` (or delete
`~/.dsh/profiles/vscode/`) and set `dshAcp.profile` back to `acp`. Your `acp` profile, credentials
and sessions are never modified.

## Security

- The bridge listens on the **same loopback HTTP server** as the IDE MCP tools (one port, one
  token); the token is generated once and stored in VS Code's SecretStorage, handed to the child
  process via environment only (never written to disk, never in a URL).
- The companion's first frame must be `hello{token}`; anything else is refused (`4401`).
- A profile without the launch environment is inert — the plugin never dials anywhere on its own.

## Verifying it

```sh
npm run contract          # includes the `companion` probe: derives an isolated profile, asks a
                          # question, answers it over the bridge, asserts the agent continued, and
                          # asserts files written by bash AND by the file tool are reported as changes
npm run test:ext          # real VS Code: same flow inside the extension host, end to end
npm run test:reload       # two real VS Code launches, one user-data-dir: sessions persisted by the
                          # first process are listed, resumed and continued by the second
```

Both derive their profile under a temporary `DSH_HOME` (credentials are symlinked, never copied)
and delete it afterwards.
