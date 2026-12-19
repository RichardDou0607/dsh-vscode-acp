# Phase 0 Spike Report — 官方 ACP 回路验证

- 日期：2026-12-16 · 机器：macOS arm64 · `dsh --version` = **0.3.0-rc.3**（桌面版内置 CLI，经 `/usr/local/bin/dsh` 符号链接）
- 客户端：`@agentclientprotocol/sdk` 2.15.0（stable v1）· IDE MCP server：`@modelcontextprotocol/server` 2.5.0 + `@modelcontextprotocol/node` 2.1.2
- 脚本：`spike/acp-probe.mjs`（full，20 步）、`spike/acp-probe-edge.mjs`（edge，6 步）、`spike/acp-probe-patch-mcp.mjs`（patch-mcp，9 步）；共享 `spike/lib/probe-kit.mjs`
- 证据：`spike/fixtures/acp-probe-{full,edge,patch-mcp}-0.3.0-rc.3.json`（脱敏）；原始报文在 `spike/fixtures/raw/`（gitignored）
- 三次运行退出码均为 0；**stdout 零非 JSON 行**（三个子进程均干净），stdin EOF 后 15–72 ms 内 exit 0

## 0. 复验记录（每次 DSH 升级必跑 `npm run contract`）

| 日期 | dsh | 探针 | 契约 | 备注 |
| --- | --- | --- | --- | --- |
| 2026-12-16 | 0.3.0-rc.3 | full 20/20 · edge 6/6 · patch-mcp 9/9 | 基线 | §1 的结论全部来自此版本 |
| 2026-12-19 | 0.3.0-rc.4 | full 20/20 · edge 6/6 · patch-mcp 9/9，三次 exit 0 | **零变化** | 与 rc.3 fixture 逐键对照：`agentInfo` / `protocolVersion` / `sessionCapabilities` / `promptCapabilities` / `mcpCapabilities`、`session/new` 的 `configOptions`、五种 `session/update` 的键、审批选项（仅 `allow_once`/`reject_once`）、单写者错误文案、`--patch` 组合层生效但运行时被覆盖、MCP 2.5.0 握手 + `mcp__probe-ide__ping`、`set_title` -32601 —— 全部一致。`--dump-config` 从 106 行变 401 行只是输出更详细，`--patch` 仍能定位 `agent-default-model`。新增可观测事实：**`session/set_config_option` 的响应 `result.configOptions` 已是刷新后的值，且切换后没有 `session/update` 通知** → 扩展以响应作为生效确认。`scripts/contract.mjs` 把 §1 的不变量写成断言并打印与上一版本 fixture 的形状差异 |
| 2026-12-19（Phase 4） | 0.3.0-rc.4 | 新增探针 `companion` 6/6（隔离 DSH_HOME 派生 profile） | **新发现** | acp 模板只组合 `user-questions` 服务、不组合 `dsh-tool-ask-user` 工具行；根作用域 `user-questions/request` 监听可作应答者（照 `dsh-cua-mcp`）；`workspace-changes` 记录器硬依赖桌面 `fs` 服务，在 acp 下插入后零事件。`dsh plugin --profile X add <dir>` 以 `link:` 安装、改源码即时生效 |
| 2026-12-19（Phase 2） | 0.3.0-rc.4 | 新增探针 `resume-mcp` 9/9 | **新发现** | **`session/resume` 接受 `mcpServers` 并会重新挂载**（README 未记载）：带参数恢复 → 服务端立刻收到 `POST /mcp → 200`，恢复后两轮都能调用工具；**不带参数恢复 → 会话丢失全部 MCP 工具**（`unknown tool "mcp__server__tool"`，服务端零命中，等 5 s 也不恢复；`PROBE_RESUME_WITHOUT_MCP=1` 可复现）。扩展的两条恢复路径（重连、冷启动）现在都带 IDE MCP server，这是 D-8 成立的最后一环。另：DSH 的 MCP 工具调用有 **60 s 超时**（`REQUEST_TIMEOUT`），所以 openDiff 的人审必须在 60 s 内完成——目前接受为已知限制（见 PLAN Phase 2 实施记录） |

## 1. 结论一览（PLAN.md 里的【spike 验证】逐条落地）

| 问题 | 结论 | 证据 |
| --- | --- | --- |
| 官方 ACP 在 0.3.0-rc.3 上可用？ | **是**。`initialize` 377–428 ms；`agentInfo.name = deepseek-harness-acp`，`version 0.0.1`；`protocolVersion 1` | full `initialize` |
| 能力声明 | `sessionCapabilities: {close, list, resume}`；`mcpCapabilities.http: true`；`promptCapabilities: {image: false, audio: false, embeddedContext: false}`；`authMethods: []`；**无** `loadSession` / fs / terminal | full `initialize` |
| 会话全生命周期 | `session/new` 237–337 ms · `close` 3–10 ms · `resume` 17–233 ms（一次 817 ms）· `list` 14–57 ms · `set_config_option` 3 ms | full steps |
| 持久化跨进程 | 进程 #1 关闭后 EOF；进程 #2 `session/list` 能列出并 `resume` 成功 | full `#2` |
| 单写者 | 会话被 #2 持有时，#3 `session/list` **仍列出它**，但 `resume` 被拒：`-32603 Internal error`，**`data.details: "session \"<id>\" is already owned by an active write handle"`** | full `singleWriter` |
| 流式粒度 | **无 token 级流**：每条助手消息 = 1 个 `agent_message_chunk`（带 `messageId`），每段思考 = 1 个 `agent_thought_chunk`；多步任务按 思考→tool_call→tool_call_update→思考→…→消息 交错 | edge 时间线 |
| 工具更新形状 | `tool_call {toolCallId, title, kind:"other", status:"in_progress", rawInput}` → `tool_call_update {toolCallId, status:"completed"\|"failed", content:[{type:"content",content:{text}}]}`；**kind 一律 `other`**（read/bash/job_output 都是），只能按 `title` 映射 | full/edge updates |
| 用量 | 每步后 `usage_update {used, size: 1000000}` | updates |
| 审批请求形状 | `session/request_permission` 的 `toolCall` **只带 `toolCallId`**（title/kind/status/rawInput/content 全空）；`options` 只有 **`allow_once`**（"Allow once"）和 **`reject_once`**（"Reject"），**没有 `allow_always`** | edge `permissions` |
| 什么触发审批 | **沙箱升级**：首次 `bash` 在 `workspace-write` 下被拒（"Operation not permitted [sandbox: …]"），模型重试申请 `danger-full-access` 时才发请求。普通 `echo`/读文件**不触发**。写工作区外 → 2 次审批（写、删各一次） | edge E |
| 网络 | **不触发审批**，但沙箱里 `curl` 无超时会**静默挂起**，60 s 后被转入后台任务（`"[still running after 60000ms; moved to background job bash-…]"`），Agent 自己 kill 后加 `--max-time` 重试成功；整轮 **86 s** | edge F |
| 取消 | 短单步轮次：cancel 落在 `end_turn` 之后，无效。多步轮次：在 `sleep 30` 的 `tool_call in_progress` 时 cancel → 该工具 `tool_call_update status:"failed"`，content `"Error: tool call aborted"`，prompt 响应 **`stopReason:"cancelled"`**，5 ms 内返回 | full C / edge G |
| `session/list` 语义 | **本进程内活跃的会话不列出**（`activeSessionListed:false`）；关闭后才列出；条目**只有 `{sessionId, cwd}`**，无标题/时间 | full |
| `session/set_title` | **不支持**：`-32601 "Method not found": session/set_title` | patch-mcp |
| 模型目录 | `configOptions[0] = {id:"model", type:"select"}`，分组 `deepseek-official`（deepseek-v4-flash / deepseek-flash=V4.1-Flash / deepseek-v4-pro）与 `deepseek-account`（flash / v4-pro）；**value 是 JSON 编码的 `[provider, model]` 字符串**；默认 `["deepseek-official","deepseek-v4-flash"]` | full `session` |
| 推理档位 | `configOptions[1] = {id:"reasoning_effort"}`，off / low / high / max，默认 `high`；`set_config_option {configId:"reasoning_effort", value:"low"}` 3 ms 生效 | full |
| `--patch` 改默认模型 | **组合层生效、运行时不生效**：`--dump-config` 显示 `agent-default-model` 被覆盖为 deepseek-flash，但 `session/new` 的 `model.currentValue` 仍是 v4-flash（持久化的用户默认选择优先）→ **扩展用 `set_config_option`，别靠 `--patch`** | patch-mcp `patch` |
| `--patch` 带入用户插件 | **不行**：插入 `dsh-gold-oracle` 行后启动报 `importFailure`（包只在 desktop profile 的 node_modules 里可解析），行被跳过，Agent 回答没有 `gold_snapshot` | tmp 诊断 |
| IDE MCP 通道（HTTP） | **可行**，但 DSH 的 MCP client 先发 **`server/discover`**（`_meta io.modelcontextprotocol/protocolVersion = 2026-07-28`），失败再回退 `initialize` `2025-11-25`。经典 `@modelcontextprotocol/sdk` 1.32.2 → 400/500 → `mcp-client: initial connection or tool synchronization failed`；换 `@modelcontextprotocol/server` 2.5.0 → 挂载 337 ms（3 个 POST），Agent 调用 **`mcp__probe-ide__ping`** 成功返回 `pong: hello` | patch-mcp `mcp` |
| MCP 挂载失败回滚 | 错 URL / 错 token 都让 `session/new` 直接失败（同一个泛化错误 `-32603 … initial connection or tool synchronization failed`），**服务端确实收到了 401**（token 校验生效） | patch-mcp |
| ACP SDK 2.15.0 API | stable v1 已含 `session/list / resume / close / set_config_option / set_title` 常量；handler 收到 `{params}`；`ndJsonStream(output, input)`；`request(method, params, {cancellationSignal})` | 源码 |

## 2. 对方案的修正（已回写 PLAN.md）

1. **模型/档位一律走 `set_config_option`**（D-5 改）：`--patch` 只保留给"高级覆盖"，不再承担模型配置。
2. **审批卡片必须关联前一个 `tool_call`**（D-6 补）：请求里只有 `toolCallId`，标题和命令要从缓存的 `tool_call` 更新里取。
3. **"本会话允许同类"必须客户端实现**（D-6 补）：Agent 只给 `allow_once`/`reject_once`，扩展按 toolCallId 对应的 `title` 做会话级自动放行。
4. **取消的渲染语义**：`tool_call_update.status = failed` + "tool call aborted" + prompt `cancelled` = 用户取消，不是错误。
5. **会话标题客户端保存**：`session/list` 只有 `{sessionId, cwd}`，`set_title` 不支持 → 扩展在 `globalState` 里按 sessionId 存标题（取首条用户消息前 N 字）。
6. **活跃会话不在 `session/list` 里**：会话列表 = 客户端的打开标签 + 服务端可恢复列表，两边要合并去重。
7. **单写者识别**：`resume` 失败且 `data.details` 匹配 `/already owned by an active write handle/` → 提示"在桌面端或另一个窗口打开中"，而不是"连接失败"。
8. **IdeMcpServer 必须用 `@modelcontextprotocol/server` ≥ 2.5**（+ `@modelcontextprotocol/node` 的 `toNodeHandler`），经典 1.x SDK 与 DSH 的 MCP client 不兼容。
9. **工具卡片按 `title` 映射图标**（`kind` 恒为 `other`）；MCP 工具的 `title` 形如 `mcp__<server>__<tool>`。
10. **长任务 UX**：工具 60 s 未完会被转后台任务（content 里有标记），卡片要能显示"仍在运行"并提供停止。
11. **图片在 acp profile 不可用**（`promptCapabilities.image:false`）——Phase 2 的贴图功能降级为"仅文本 + resource_link"。
12. **配置切换的确认信号是响应而非通知**（rc.4 复验补充）：`set_config_option` 的 `result.configOptions` 已反映新值，之后没有 `session/update`；扩展用它刷新选择器的 `currentValue`。
13. **恢复会话必须重新传 `mcpServers`**（Phase 2 发现）：进程绑定的 MCP 挂载不会随 `session/resume` 自动回来；传了就会重连（D-8：固定端口 + 持久 token 让同一 URL 在宿主重启后仍有效）。
15. **acp 下模型看不到 `ask_user_question`**（Phase 4 发现）：`user-questions` 服务存在但工具行缺失；伴随 bundle 需同时 `insert` `tool-ask-user`。应答者在插件根 ctx 上 `ctx.on('user-questions/request', (request, next) => …)`，`request.signal` 在超时/取消时 abort。
14. **DSH MCP 工具调用 60 s 超时**（烟测实测：`REQUEST_TIMEOUT`）：阻塞式人审（openDiff）超过 60 s 会被 DSH 判超时。缓解已落地：openDiff 在 55 s 未决时返回 `DIFF_PENDING + tab_name`（标签保持打开），Agent 用 `getDiffResult(tab_name)` 继续等待（每次 ≤55 s，可重复）；快速决定路径不变。上游放宽超时仍是 Phase 4-A 候选。

## 3. 仍未解决 / 需要你决定

**用户插件进不了 acp profile。** `--patch` 已证实不行；可行路径是 dsh-acp-door 文档里的做法——从出厂模板派生一个专用 profile，再把插件装进去：

```sh
dsh --profile vscode --from-default-profile acp          # 新建 ~/.dsh/profiles/vscode（只新增，不动现有 profile）
dsh plugin --profile vscode add dsh-gold-oracle           # 按需装入插件（可多个）
```

之后扩展启动 `dsh --profile vscode` 而不是 `acp`。这会在 `~/.dsh/profiles/` 下**新增**一个目录（可删除回滚），不修改 desktop/web。要不要做、默认装哪些插件（gold-oracle / developer-mode / team-model / …），等你拍板；不做的话 VS Code 里的 Agent 只有出厂工具栈（bash/fs/web/skill/subagent/todo/goal/workflow）。

## 4. 耗时基线（deepseek-v4-flash，reasoning high）

| 操作 | 典型耗时 |
| --- | --- |
| `initialize` | ~400 ms |
| `session/new`（无 MCP / 有 MCP） | ~250 ms / ~340 ms |
| 读文件并回答 | 1.2–1.4 s |
| 跑一条 `echo` 并回答 | 1.1–3.0 s |
| 只回复 ok（恢复后） | ~1.0 s |
| 经 MCP 调一次 ping 并回答 | 2.4 s |
| 工作区外写入（含 2 次审批） | 5.1 s |
| 无超时 `curl`（沙箱挂起 → 后台 → 重试） | 86 s |
| 取消多步轮次 | 5 ms 内返回 `cancelled` |
