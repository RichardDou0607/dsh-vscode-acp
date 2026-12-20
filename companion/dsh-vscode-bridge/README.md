# dsh-vscode-bridge — companion plugin for DSH for VS Code

**Also carries `/compact`.** ACP has no compact method and DSH ships `/compact` as a runtime command
that needs a client-side command adapter (the desktop has one, a chat webview does not). When the
extension posts `compact { requestId, sessionId }` the plugin looks the session's agent up
(`agents.get`) and runs `compaction.compactNow(agent, signal, 'dsh-vscode-acp:compact')` — the same seam
the desktop command uses, no model turn consumed — and answers `compacted` with the item/token counts,
`empty`, or the `ManualCompactionError` code so the host can localize it. Inert without the bridge.

A [DSH](https://github.com/deepseek-ai/deepseek-harness) plugin bundle that gives the
**ACP profile** the one thing it lacks for an IDE client: a way for the agent to **ask the user
a question** and wait for the answer.

## Why it exists

Through `dsh --profile acp` the agent's `ask_user_question` tool call is dispatched to the
Agent-scoped `user-questions/request` waterfall, but the ACP profile composes no answerer — the
tool fails with `NO_PROVIDER`, and in the stock `acp` template the tool row is not even composed.
This bundle:

1. inserts `@deepseek-ai/dsh-tool-ask-user` so the model can call `ask_user_question` at all;
2. registers a root-scope `user-questions/request` answerer that, when the VS Code extension is
   connected, forwards the questions over a loopback WebSocket and resolves with the user's answer.

When the extension is **not** connected the answerer calls `next()`, so `dsh --profile vscode`
behaves exactly like `acp`. Without the launch environment the plugin is inert.

## Install into a derived profile (never into `acp` itself)

```sh
dsh --profile vscode --from-default-profile acp            # new ~/.dsh/profiles/vscode (additive)
dsh plugin --profile vscode add /path/to/dsh-vscode-acp/companion/dsh-vscode-bridge
```

Then set `dshAcp.profile` to `vscode` in VS Code. The extension launches
`dsh --profile vscode` and hands the plugin the bridge endpoint through the child environment:

| Variable | Meaning |
| --- | --- |
| `DSH_VSCODE_BRIDGE_URL` | `ws://127.0.0.1:<port>/bridge` on the extension's IDE MCP HTTP server |
| `DSH_VSCODE_BRIDGE_TOKEN` | shared bearer; sent in the first frame (`hello`), never in a URL |
| `DSH_VSCODE_BRIDGE_DEBUG` | `1` → trace `session/event` types and forwarding decisions to stderr |

Uninstall / rollback: `dsh plugin --profile vscode remove dsh-vscode-bridge`, or delete
`~/.dsh/profiles/vscode/` and set `dshAcp.profile` back to `acp`. Nothing else is touched.

## Protocol (see `src/bridge/server.js` and `src/shared/protocol.js` in the extension repo)

```
companion → extension  hello {token, protocol, pid, version}      (must be the first frame)
                       question {requestId, sessionId, callId, questions[], intent, timed}
                       question-expired {requestId, sessionId, reason}
                       changes {sessionId, seq, files[{path, display, kind}]}   (turn/start → turn/end disk diff)
extension → companion  welcome {protocol}
                       answer {requestId, answers: [{id, selected: string[], custom?}]}
```

`requestId` is the tool call id for timed asks (`wait.callId`) and `q-<n>` otherwise.
`intent.approve` / `intent.reject` / `intent.remember.approve|reject` are option labels by DSH's own
contract, so "remember" is expressed by selecting the remember variant — no extra field.

## Changed files (recorder-free)

DSH's own recorder (`@deepseek-ai/dsh-workspace-changes`) hard-depends on the desktop-only `fs`
service that `acp` lacks — with the row inserted, no `workspace/changes` event is ever announced
(verified 2026-12-19). So the plugin does what that recorder does at its core, without it: it
snapshots the session's working directory at `turn/start`, snapshots again at `turn/end`, and
forwards the difference as `changes { sessionId, seq, files: [{ path, display, kind }] }` with
`kind ∈ added | modified | deleted`. Because the diff is taken on disk, bash writes and file-tool
edits are both caught. Limits: `node_modules`/`.git`/build output are ignored; walks cap at 20 000
entries (a capped turn forwards nothing rather than a partial list). A profile that does compose the
recorder keeps working — its `workspace/changes` summary is forwarded as well.

## Not included (on purpose)

- Any stdout output: ACP's transport lives on stdout; the plugin logs through `ctx.logger` or stderr.

Zero dependencies (Node ≥ 22 global `WebSocket`).
