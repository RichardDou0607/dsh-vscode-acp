# DSH for VS Code（ACP 版）实施方案

> 状态：草案 v1 · 2026-12-16
> 依据：官方 [`@deepseek-ai/dsh-acp` README（仓库 HEAD）](https://github.com/deepseek-ai/deepseek-harness/blob/HEAD/packages/acp/acp/README.md)、[`@agentclientprotocol/sdk`](https://github.com/agentclientprotocol/typescript-sdk) 2.15.0、本机 DSH 0.3.0-rc.3 内核探查、Claude Code VS Code 扩展官方文档与**已完成的**逆向报告 [`../research/claude-code-vscode-ide-protocol.md`](../research/claude-code-vscode-ide-protocol.md)（其 §I 的启示已吸收为 D-11～D-13 与 §9.1）。
> **Phase 0 已完成（2026-12-16）**：所有【spike 验证】均已变成结论，见 [`spike/REPORT.md`](spike/REPORT.md)；本文已据此修订（D-5 / D-6 改写，新增 D-14～D-17，新增待拍板项 D-7）。
> **2026-12-19 在 dsh 0.3.0-rc.4 复验通过：契约零变化**（REPORT §0）。规则：**每次 DSH 升级先跑 `npm run contract`**（探针 + 不变量断言 + 与上一版本 fixture 的形状差异），再信任何新版本。
> **Phase 1 已完成（2026-12-19，分支 `feat/mvp-extension`）**：扩展宿主烟测 8/8 在真实 VS Code 1.151 + dsh 0.3.0-rc.4 上通过（见 §5 Phase 1 末尾的"实施记录"）。
> **Phase 2 已完成（2026-12-19，分支 `feat/ide-mcp-server`）**：扩展宿主烟测 18/18（Phase 1 的 8 步 + Phase 2 的 10 步），契约回归 21/21（新增 resume-mcp 探针）。关键发现：`session/resume` 必须重传 `mcpServers` 才能重挂 IDE 工具（见 §5 Phase 2 末尾）。
> **Phase 3 已完成（2026-12-19，分支 `feat/hardening`，tag `v0.1.0`）**：契约矩阵 rc.4/rc.3 双绿，烟测 23/23（含降级矩阵与手动重连），长会话 1k 条 41 ms 渲染；见 §5 Phase 3 末尾。
> **Phase 4（路线 B）已完成（2026-12-19，分支 `feat/companion-bridge`，tag `v0.2.0`）**：伴随插件 `dsh-vscode-bridge` + 扩展侧 `/bridge` WS 旁路，`ask_user_question` 在真实宿主里往返打通（烟测 27/27，契约新增 `companion` 套件）；见 §5 Phase 4 末尾与 [docs/companion.md](docs/companion.md)。
> **收尾三项已完成（2026-12-19，分支 `feat/i18n-changes-reload`，tag `v0.3.0`）**：变更文件转发改为插件内快照 diff（bash 与工具写入都捕获）、UI 中英文（`dshAcp.uiLanguage`，默认跟随 VS Code）、两阶段 reload 测试与安装包（`--installed`）实机验证；见 §5 Phase 4 "收尾记录"。
> **实机 UX 反馈轮已完成（2026-12-19，分支 `feat/ux-feedback`，tag `v0.4.0`）**：按用户五点反馈重做——标签页即建会话（选择器先行可用）、跨文件夹全局会话历史、视图默认在右侧辅助栏、单一聊天面 + 右上角历史按钮、DSH 原生设计 token 重绘；见 §5 "UX 反馈轮记录"。
> **顶部重叠修正与标题栏按钮（`v0.4.1` / `v0.4.2`）**：header 改为紧凑单行（标题 ▾ / ＋ / 历史），打开的会话进选择器；编辑器标题栏右上角常驻 DSH 按钮（与 Claude Code 同位置，辅助栏收起时也能打开）。
> **黑底/白底主题开关（`v0.4.3`）**：设置 `dshAcp.theme`（auto/dark/light，持久化）+ header 太阳/月亮按钮；浅色 token 打磨。
> **编辑器标题栏按钮（`v0.4.2`）**：右上角常驻 DSH 按钮（与 Claude Code 同位置），辅助栏收起时也能打开。
> **选择器加载修复 + 当前文件加入会话（`v0.5.0`）**：见 §5 "选择器加载修复与当前文件附件"。
> **标题栏图标（`v0.5.1`）**、**首次打开选择器 + GLM 模型（`v0.5.2`）**、**自动建会话 / 首次聚焦 / 删除与清空历史（`v0.5.3`）**：见 §5 同名记录。

---

## 0. 任务卡

| 项 | 内容 |
| --- | --- |
| **目标** | 做一个 VS Code 扩展：原生聊天面板（侧栏 + 编辑器标签页）、流式消息、工具卡片、审批卡片、模型/推理档位切换、会话列表与恢复、文件 diff 在 VS Code 原生 diff 视图里审阅。Agent 运行时是 DSH，**通过官方 `dsh --profile acp`（ACP v1，stdio）驱动**，由扩展作为子进程拥有。 |
| **非目标** | ① 不接入正在运行的桌面端内核（那是 HTTP+WS 路线，协议无契约）；② 不做 DSH 专属展示（计划/待办/标题/终端视图）——ACP 不暴露；③ 不通过 ACP 做 elicitation（向用户提问）——官方明确不支持；④ 不 fork、不修改 DSH；⑤ MVP 不上 Marketplace，只打本地 VSIX。 |
| **完成定义** | Phase 1–3 全部验收标准通过：在 VS Code 里新建会话 → 提问 → 看到消息/思考/工具卡片 → 审批 → 让 Agent 改文件 → 原生 diff 审阅接受 → 重载窗口后恢复会话并续跑被打断的步骤；`dsh` 被杀/升级后给出可操作的错误而不是"连接失败"。 |
| **仓库与分支** | 新目录 `插件工厂/dsh-vscode-acp/`，**独立 git 仓库**（workspace 根不是 git 仓库，按惯例每个项目一个 repo）。分支：`spike/acp-loop` → `feat/mvp-extension` → `feat/ide-mcp-server` → `feat/hardening`。**不悄悄 `git init`，等你确认第 10 节的 D-4。** |
| **不可逆风险** | 本方案不修改 DSH 的 profile 文件（只在扩展 `globalStorage` 下生成 `--patch` 文件），卸载扩展即回滚。Phase 4 若做伴随 DSH 插件会改 profile，需单独确认。 |
| **待确认项** | 见第 10 节，共 6 项（D-1～D-6）。 |

---

## 1. 为什么以官方 ACP 为底座

### 1.1 官方 ACP 现在给什么（HEAD，比 8 月的 rc.2 手册丰富得多）

| 能力 | `dsh --profile acp` 提供 | 对扩展的意义 |
| --- | --- | --- |
| 传输 | stdio 上的 ACP v1 JSON-RPC（NDJSON），stdout 只许协议流量 | 没有 token/cookie/端口——扩展拉子进程即可 |
| `initialize` | 协议版本 + 能力；DSH 额外带 `session/list`、`session/resume`、`session/close`、Streamable HTTP MCP | 能力协商的锚点 |
| `authenticate` | 立即成功，无需认证 | 省掉整套配对 |
| `session/new` | 绝对 `cwd`；可挂 stdio/HTTP MCP server；返回完整配置项（模型、推理档位） | IDE 工具通道从这里接进去 |
| `session/list` / `session/resume` / `session/close` | 持久化会话，跨进程重启可列出、恢复、关闭；恢复不重放旧更新 | 会话列表 + 重载恢复 |
| `session/set_config_option` | 改 `model` / `reasoning_effort`，下一步生效 | 模型/档位选择器 |
| `session/prompt` | 文本、资源链接、图片（PNG/JPEG/WebP/GIF，需附件存储+精确路由）；每会话一个在途 prompt | 发消息、@文件、贴图 |
| `session/cancel` / `$/cancel_request` | 取消在途 prompt | 停止按钮 |
| `session/update` 通知 | 已提交的助手消息、思考、**通用工具生命周期**、配置变化、**上下文用量**，按会话串行 | 消息流、思考折叠、工具卡片、用量条 |
| `session/request_permission` | 一次性 allow/reject，客户端可自动应答 | 审批卡片 + 客户端"权限模式" |
| 明确不支持 | `session/load`（重放）、删除、fork、额外目录、SSE/ACP 传输的 MCP、modes、commands、plans、terminals、客户端文件操作、**elicitation** | 这些功能要么客户端自己实现，要么放弃 |

### 1.2 对照 Claude Code 稳定的四个决定

| Claude Code 的决定 | 本方案的对应物 |
| --- | --- |
| 扩展自己拉 runtime 子进程，走控制协议 | 扩展拉 `dsh --profile acp` 子进程，走 ACP v1 |
| 会话 = 磁盘 transcript + 进程锁（单写者，10 分钟宽限，"Open here anyway"） | DSH `~/.dsh` 持久化会话；`session/resume` 拒绝活动会话（单写者）；ACP 无强制接管 → 明确提示"去另一边关闭" |
| 断线后 `reinitialize()` + 幂等审批回调 | 子进程退出即传输断；重启后 `session/list` + `session/resume`；审批请求按 `requestId` 去重 |
| IDE 能力走独立 MCP 通道（锁文件配对） | 扩展自己起回环 HTTP MCP server，**在 `session/new` 时把 URL+token 交给 Agent**——不需要锁文件，因为扩展就是 ACP 客户端 |

### 1.3 必须接受的差距

| 差距 | 原因 | 处理 |
| --- | --- | --- |
| 没有 token 级流式输出 | DSH 只把"已提交"的消息/思考发上线，原始 delta 不出内核 | UI 用"工作中"指示器 + 思考/工具更新填充等待；向官方提 issue |
| 没有向用户提问（elicitation） | 官方明确排除 | MVP 不支持；Phase 4 评估伴随插件或上游贡献 |
| 没有 diff 审阅记录 / 计划 / 待办 / 标题 | 同上 | diff 走我们自己的 `openDiff` 工具；其余放弃 |
| DSH 斜杠命令不可用 | ACP 不暴露 `commands` | 客户端自带一小组：`/new` `/resume` `/close` `/model` `/effort` `/cancel` |
| `acp` profile 的插件组合 ≠ 桌面端 | profile 各自独立；**已验证 `--patch` 带不进来**（插入 `dsh-gold-oracle` 行 → 启动时 `importFailure`，行被跳过，Agent 没有 `gold_snapshot`） | 从 `acp` 模板派生专用 profile，用 `dsh plugin --profile <name> add <bundle>` 装插件（§10 D-7，待拍板） |

---

## 2. 复用清单

| 候选 | 位置 | 结论 | 理由 |
| --- | --- | --- | --- |
| `@agentclientprotocol/sdk`（`client()`、`connectWith`、`methods.*`、`experimental/node` stdio 适配） | npm 2.15.0（`dsh-acp` 自身依赖 0.25.1） | **直接复用** | ACP 官方 TS 实现，client 侧 API 完整；用协议版本而非 SDK 版本判兼容 |
| `@deepseek-ai/dsh-subagent-acp` 的 `run.ts` | monorepo `packages/subagent/subagent-acp` | **参考实现** | 展示 spawn → initialize → new → prompt 的正确顺序与 stopReason 映射；它是一次性子代理、自动拒绝审批，不能直接当交互客户端 |
| `@agentclientprotocol/sdk/experimental/mcp-server` + `/experimental/server` | npm | **评估后复用，否则新建** | 用于 IDE MCP server；若 Streamable HTTP 传输不满足，改用 `@modelcontextprotocol/sdk` |
| Claude Code 扩展的锁文件/双通道/权限模式设计 | 本机逆向 + 官方文档 | **借鉴设计，不复制代码** | 第 1.2 节 |
| Vithrive 的 runtime 探测顺序（PATH → 桌面版内置 CLI → npx） | 第三方文档 | **借鉴** | macOS 桌面版需先从菜单装 `dsh` 命令 |
| YichuAI/deepseek-harness-vscode、skymecode | 第三方 | **只看 UI 结构** | 它们走 HTTP+WS / 内置运行时，协议不同 |
| workspace 既有项目的工程惯例 | `usage-meter/`、`whale-desktop-bridge/` 等 | **直接沿用** | ESM JavaScript、`node --test`、MIT、独立 repo、GitHub `RichardDou0607/*` |

---

## 3. 架构

### 3.1 总览

```
┌────────────────────────── VS Code ──────────────────────────────┐
│ extension host（ESM JS）                                        │
│                                                                 │
│  RuntimeResolver ──► 找 dsh：设置 > PATH > npx 固定版本           │
│  ProcessManager ───► spawn dsh --profile acp [--patch <生成>]     │
│  AcpClient ─────────► @agentclientprotocol/sdk client()          │
│     initialize / new / list / resume / close / prompt / cancel    │
│     ◄── session/update ──► SessionStore（每会话一个 reducer）      │
│     ◄── request_permission ──► PermissionPolicy（去重+模式）        │
│  IdeMcpServer ─────► http 127.0.0.1:<固定端口> + Bearer token      │
│     getDiagnostics · getOpenEditors · openDiff · close_tab · …    │
│                                                                 │
│  Webview（侧栏 / 编辑器标签页）◄── postMessage ──► SessionStore     │
│     每条 prompt 附带 <ide_opened_file> / <ide_selection>（D-11）   │
└────────────────────────────┬────────────────────────────────────┘
                             │ stdio NDJSON（ACP v1）
                    ┌────────▼─────────┐
                    │ dsh --profile acp │ ──► DSH Agent（工具、沙箱、记忆、插件）
                    │ ~/.dsh 持久化会话  │ ──► MCP client ──► IdeMcpServer（回环）
                    └──────────────────┘
```

两条通道与 Claude Code 同构：**① 控制通道**（扩展拥有子进程，ACP stdio）；**② IDE 能力通道**（Agent 通过 MCP 回头调用编辑器）。差别在于 ② 不需要锁文件发现——扩展在 `session/new` 时直接把 MCP server 的 URL 和 token 交给 Agent。

### 3.2 组件职责

| 组件 | 职责 | 不做什么 |
| --- | --- | --- |
| `RuntimeResolver` | 按优先级定位 `dsh`，读 `--version`，与固定版本区间比对 | 不自动安装、不升级 |
| `ProcessManager` | 唯一子进程的生命周期：启动、就绪、退出、重启（指数退避）、stdout 非协议行隔离到日志 | 不在 `deactivate` 时杀会话（stdin EOF 让服务端静默收尾并持久化） |
| `AcpClient` | 协议层薄封装：请求/通知/请求处理注册；超时；`requestId` 去重 | 不含 UI 逻辑 |
| `SessionStore` | 每会话一个 reducer：消息、思考、工具卡片、用量、配置、在途状态 | 不直接碰 DOM |
| `PermissionPolicy` | 审批决策：询问 / 本会话允许同类 / 自动；按 `requestId` 幂等 | 不绕过 DSH 沙箱 |
| `IdeMcpServer` | 回环 MCP server，给 Agent 提供 5 个窄工具（对齐 Claude Code 工具面）；多会话各自作为 MCP client 连入 | 不把选区/活动文件做成工具（走附件）；不提供任意 `executeCommand`（MVP） |
| `Webview` / `attach` | 渲染 + 输入；斜杠命令；@文件 → resource_link；活动文件/选区 → `<ide_*>` 附件 | 不直接调 ACP |

### 3.3 关键设计决策

| # | 决策 | 理由 |
| --- | --- | --- |
| D-1 | **一个子进程，多会话复用** | `dsh-acp` 一条连接可跑多个独立会话；避免 Claude Code 式每会话一进程的开销 |
| D-2 | **runtime 来源优先级：设置 `dshAcp.command` → PATH `dsh` → 桌面版内置 CLI（macOS `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，本机已验证存在，699 字节 sh 启动器，用 `ELECTRON_RUN_AS_NODE=1` 跑 `app.asar` 内的 `dsh-desktop-host/lib/cli.js`；Windows `<安装目录>\resources\runtime\cli\bin\dsh.cmd`）→ `npx --yes @deepseek-ai/dsh@<固定版本>`** | 本机实测 `dsh` 不在 PATH（macOS 桌面版需从菜单装，`/usr/local/bin` 为 root 所有、安装要管理员密码）；桌面版 CLI 可直接探测到就不必让用户装命令；npx 兜底但要固定版本 |
| D-3 | **版本协商而非版本锁定** | `initialize` 读 `protocolVersion` 与能力；运行时方法做特性探测（`session/list` 等是 DSH 扩展，标准 v1 没有）；不满足则横幅提示升级，不白屏 |
| D-4 | **共享 `~/.dsh`，不设 `DSH_HOME`** | 让 Agent 用桌面端同一套凭据、会话、插件；`subagent-acp` 的隔离 home 是为了嵌套子代理，不适用 |
| D-5 | **模型 / 推理档位一律用 `session/set_config_option` 设置**；`--patch` 只保留为"高级覆盖"选项 | 实测 `--patch` 在组合层生效（`--dump-config` 可见）但运行时被持久化的用户默认选择覆盖（`session/new` 的 `currentValue` 不变）；不碰用户的 profile 文件 |
| D-6 | **审批：按 `toolCallId` 关联前一个 `tool_call` 更新取标题 / 命令；同一 `requestId` 只应答一次；"本会话允许同类"由扩展按工具 `title` 自动选 `allow_once` 实现** | 实测 `request_permission` 的 `toolCall` 只有 `toolCallId`（title/kind/rawInput 全空），选项只有 `allow_once` / `reject_once`（没有 `allow_always`）；幂等对齐 Claude Code 的 `canUseTool` |
| D-7 | **在途 prompt 落盘**：`workspaceState` 记录 `{sessionId, tabId, inFlight}`；重载后 `session/resume` 并提示/自动"继续" | 对齐 `continueAfterReload` |
| D-8 | **IDE MCP server 固定端口 + token 存 SecretStorage；端口被占则换随机端口并提示** | 扩展宿主重启后，已恢复会话里挂的 MCP URL 仍有效（对齐 Claude Code 复用 `CLAUDE_CODE_SSE_PORT` + "Relaunch open terminals" 提示） |
| D-9 | **stdout 污染隔离**：任何非 JSON 行进日志并计数，超过阈值报"runtime 输出被污染" | 官方警告"一行杂散日志就会毁掉传输" |
| D-10 | **凭据环境变量透传、日志脱敏**（2026-12-19 修订）：原稿"剔除 credential 形状的变量"会让依赖环境变量取凭据的运行时静默失效——rc.4 契约复验证明 dsh 的凭据解析是 `~/.dsh` 文件 **加** 继承环境。扩展只删 `ELECTRON_RUN_AS_NODE` / `VSCODE_*`（D-13），凭据变量原样透传，日志对 KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL 的值打 `[REDACTED]`、只记录名字 | 与 `subagent-acp` 的环境清洗目的相同，但不必付出"用户的 dsh 突然没凭据"的代价 |
| D-11 | **选区/活动文件走附件不走工具**：每条 prompt 以 `<ide_opened_file path=…>` / `<ide_selection path=… start=… end=…>` 文本块附带，受 `attachOpenFile` / `attachSelection` 设置控制并遵守 `files.exclude` / `.gitignore`；`getOpenEditors` 保留为只读工具，子代理调用一律拒绝 | Claude Code 实测如此（附件类型 `ide_selection` / `ide_opened_file`），避免每轮让模型调工具拉取；子代理门控也对齐 |
| D-12 | **openDiff 是阻塞式审批**：`vscode.diff` 打开虚拟 diff 标签页 + Accept/Reject 命令；`Promise.race`（关标签 → `DIFF_REJECTED`；Accept / 保存 → `FILE_SAVED`）；工具结果 = 两段 text（状态字 + 路径/标签名）；拒绝则编辑不落盘 | Claude Code 实测如此，把"人审"物化为一次会阻塞的 MCP 调用，不需要额外控制通道 |
| D-13 | **spawn 环境清洗**：删除 `ELECTRON_RUN_AS_NODE`、`VSCODE_*` 后再注入显式配置；日志对名字含 KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL 的变量打 `[REDACTED]` | Claude Code 扩展同样删除这两个变量；避免 Electron 环境泄漏让 `npx`/Node 子进程行为异常 |
| D-14 | **IdeMcpServer 用 `@modelcontextprotocol/server` ≥ 2.5 + `@modelcontextprotocol/node` 的 `toNodeHandler`，不用经典 1.x SDK** | DSH 的 MCP client 先发 `server/discover`（`_meta` 协议版本 2026-07-28），失败再回退 `initialize`（2025-11-25）；经典 SDK 回 400/500 → 挂载失败。实测 2.5.0 挂载 337 ms，Agent 以 `mcp__<server>__<tool>` 调用成功；错 URL / 错 token 都让 `session/new` 回滚（泛化错误 `-32603`，扩展靠自己掌握的 URL/token 判因） |
| D-15 | **取消的渲染语义**：`tool_call_update.status = failed` + "Error: tool call aborted" + prompt `stopReason = cancelled` → 显示为"已取消"，不算错误；短轮次的 cancel 可能落在 `end_turn` 之后（无效） | 实测 edge G（多步，5 ms 内返回 `cancelled`）/ full C（短轮次，`end_turn`） |
| D-16 | **会话标题由扩展保存**（`globalState` 按 `sessionId` 存首条用户消息摘要）；会话列表 = 本地打开的标签 ∪ `session/list`（后者**不含活跃会话**，条目只有 `{sessionId, cwd}`） | 实测 `session/set_title` 返回 `-32601 Method not found`；活跃会话 `activeSessionListed:false` |
| D-17 | **单写者识别**：`session/resume` 失败且 `data.details` 含 `already owned by an active write handle` → 提示"该会话正在桌面端或另一个窗口中使用"；被占用的会话在 `session/list` 里**仍然出现**，不能靠列表判断 | 实测 full `singleWriter`：`-32603 Internal error` + `data.details: session "<id>" is already owned by an active write handle` |

---

## 4. 项目结构（文件级）

沿用 workspace 惯例：ESM JavaScript、`node --test`、无框架构建；webview 用 Preact + esbuild 打包（唯一需要打包的部分）。

```
dsh-vscode-acp/
├── package.json                 # name: dsh-vscode-acp, type: module, engines.vscode ^1.94.0
├── README.md
├── LICENSE                      # MIT
├── .gitignore
├── src/
│   ├── extension.js             # activate/deactivate、命令注册、视图注册
│   ├── runtime/resolver.js      # RuntimeResolver（D-2）
│   ├── runtime/patch.js         # 生成 --patch yaml（D-5）
│   ├── runtime/process.js       # ProcessManager（退避、退出处理、stdout 隔离 D-9）
│   ├── acp/client.js            # AcpClient：基于 @agentclientprotocol/sdk
│   ├── acp/feature-detect.js    # initialize 后探测 session/list/resume/close（D-3）
│   ├── session/store.js         # SessionStore reducer
│   ├── session/registry.js      # tab ↔ sessionId ↔ inFlight（D-7）
│   ├── session/permission.js    # PermissionPolicy（D-6）
│   ├── session/attach.js        # 活动文件/选区 → <ide_*> 附件（D-11）
│   ├── ide-mcp/server.js        # IdeMcpServer（D-8）
│   ├── ide-mcp/tools.js         # getDiagnostics/getOpenEditors/openDiff/close_tab/closeAllDiffTabs（executeCode 后置）
│   ├── commands.js              # /new /resume /close /model /effort /cancel
│   ├── webview/bridge.js        # 扩展宿主侧 postMessage 协议
│   └── log.js                   # OutputChannel + 脱敏
├── webview/
│   ├── index.html
│   ├── src/main.jsx             # Preact 入口
│   ├── src/App.jsx              # 消息流、卡片、输入框
│   ├── src/components/*.jsx     # Message / Thought / ToolCard / PermissionCard / UsageBar / Picker
│   ├── src/state.js             # 与 SessionStore 同构的视图状态
│   └── dev.html                 # mock 消息的开发页，供 layout_audit
├── spike/
│   ├── acp-probe.mjs            # Phase 0 探针：无 VS Code 跑通全链路
│   └── fixtures/*.ndjson        # 脱敏后的真实协议录制，供单测
├── test/
│   ├── unit/*.test.mjs          # node --test
│   ├── integration/fake-agent.mjs  # 假 ACP agent，测 ProcessManager/重连/污染
│   └── contract/dsh-matrix.mjs  # 对固定 dsh 版本跑契约（本机，需 API key）
├── scripts/
│   ├── build-webview.mjs        # esbuild
│   └── package-vsix.mjs         # vsce package
└── docs/
    ├── protocol-notes.md        # ACP 方法与 DSH 扩展方法速查
    └── troubleshooting.md
```

`package.json` 关键声明：`contributes.viewsContainers.activityBar`、`views`（`dshAcp.sessions` 树 + `dshAcp.chat` webview）、`customEditors`（可选：会话标签页）、`commands`（Open in Side Bar / New Tab / New Session / Resume / Stop / Show Logs / Reconnect / Review Session Changes）、`configuration`（`dshAcp.command`、`dshAcp.pinVersion`、`dshAcp.provider`、`dshAcp.model`、`dshAcp.reasoningEffort`、`dshAcp.permissionMode`、`dshAcp.ideMcpPort`、`dshAcp.traceProtocol`）、`activationEvents: onStartupFinished`（锁文件通道不需要；但 D-8 固定端口需要早启动）。

---

## 5. 分阶段计划

每阶段独立分支，各自有烟测与回归证据才算完成；烟测格式统一为 `[Smoke] cmd=… exit=0；关键路径 …`。

### Phase 0 — Spike：证明回路 ✅（2026-12-16 完成，实际约 0.5 天）

**前置**（✅）：`/usr/local/bin/dsh` → 桌面版启动器（手动 `sudo ln -s`，与菜单安装等价）；`dsh --version` = `0.3.0-rc.3`；`dsh --profile acp --dump-config` 组合 106 行，末两行 `acp-app-startup` / `acp`，工具栈齐全。acp profile 是出厂模板，不含用户插件。

**结果**：三个探针在 `dsh 0.3.0-rc.3` 上全部通过、退出码 0，完整结论见 [`spike/REPORT.md`](spike/REPORT.md)。关键数字：`initialize` ~400 ms；`session/new` ~250 ms（挂 MCP ~340 ms）；stdin EOF 后 <100 ms 退出；stdout 零污染；审批只由沙箱升级触发且只给 `allow_once` / `reject_once`；没有 token 级流式（每条消息一个带 `messageId` 的 chunk）；`--patch` 改不了运行时默认模型、也带不进用户插件；IDE MCP 通道可行但服务端必须用 2026-07-28 协议的 SDK（D-14）。

**产出**：`spike/acp-probe.mjs`（full，20 步）、`spike/acp-probe-edge.mjs`（edge，6 步）、`spike/acp-probe-patch-mcp.mjs`（patch-mcp，9 步）、`spike/lib/probe-kit.mjs`、脱敏 fixtures `spike/fixtures/*.json`（Phase 3 契约测试直接回放）。

**rc.4 复验（2026-12-19）**：三探针在 `0.3.0-rc.4` 上 20/20 · 6/6 · 9/9，exit 0；与 rc.3 fixture 逐键对照无协议差异。`scripts/contract.mjs` 把结论固化为 20 条不变量断言，`npm run contract` 以后是升级后的第一件事。

**烟测**（已跑）：`[Smoke] cmd=node spike/acp-probe.mjs exit=0；20/20` · `[Smoke] cmd=node spike/acp-probe-edge.mjs exit=0；6/6` · `[Smoke] cmd=node spike/acp-probe-patch-mcp.mjs exit=0；9/9`。

**遗留**：用户插件进不了 `acp` profile → §10 D-7 **已拍板：暂不派生 profile，VS Code 里的 Agent 先用出厂工具栈**；以后要做时执行 `dsh --profile vscode --from-default-profile acp` + `dsh plugin --profile vscode add <bundle>`，扩展改启动 `--profile vscode` 即可（RuntimeResolver 已为此预留"profile 名"设置项）。

### Phase 1 — MVP 扩展（8–10 天）

**目标**：扩展里能聊天、看工具卡片、审批、切换模型、恢复会话。

**任务**
1. 脚手架：`package.json`、`esbuild` webview、`vsce` 可打包；`F5` 能起扩展开发宿主。
2. `RuntimeResolver` + `ProcessManager`（D-2、退避、D-9）。
3. `AcpClient` + `feature-detect`（D-3）；请求超时与取消。
4. `SessionStore` + `registry`（D-7）；`PermissionPolicy`（D-6）。
5. Webview：消息流、思考折叠、工具卡片（标题/状态/可展开输入输出）、审批卡片（允许一次 / 本会话允许 / 拒绝）、用量条、模型与档位选择器、停止按钮、会话列表（树视图 + `/resume` 选择器）。
6. 斜杠命令客户端实现（第 3.3 节）。
7. `getDiagnostics` 工具（先走 MCP HTTP，验证通道 ② 最小形态）。
8. 重载恢复：`workspaceState` 中的 tab↔session 映射 → `session/resume`；在途 prompt 提示"继续"。

**验收标准**
- 新建会话 → 提问 → 看到消息 + ≥1 个工具卡片 → 审批卡片 → 允许 → 工具结果 → `end_turn`。
- `Stop` 能取消在途 prompt；取消后可继续发消息。
- 切换 `model` / `reasoning_effort` 后下一步生效（从 `set_config_option` **响应**带回的 `configOptions` 确认；rc.4 实测切换后没有 `session/update` 通知）。
- 关闭并重开 VS Code：会话标签页恢复；`session/list` 列出历史；恢复的会话可继续对话。
- 杀掉 `dsh` 子进程：面板显示"运行时已断开，正在重连（第 n 次）"，重启后自动 `session/resume`。
- `dsh` 不在 PATH 且未配置：首次激活给出引导（含"去桌面端安装 dsh 命令"与"使用 npx 固定版本"两个按钮）。

**烟测**：`[Smoke] F5 启动 → 新会话 → "总结这个仓库的 package.json" → 消息+工具卡片 → 审批允许 → end_turn；错误路径：kill dsh → 重连提示`。webview 开发页 `webview/dev.html` 用 `layout_audit`（本机已装 dsh-layout-guard）检查溢出/重叠，`layout_assert` 断言消息流容器可滚动、审批卡片在视口内。
**回归**：`npm test`（node:test）：协议适配用 Phase 0 fixtures 回放；reducer 纯函数测试；PermissionPolicy 幂等测试；RuntimeResolver 用假 PATH。
**风险/回滚**：功能分支；VSIX 可随时卸载；不改 DSH profile。

**实施记录（2026-12-19，`feat/mvp-extension`）**

- **结构**：与 §4 一致，另有 `src/controller.js`（编排，extension.js 只注册 VS Code 面）、`src/acp/errors.js`（错误分类：disconnected / single-writer / method-not-found / not-found / cancelled / timeout / auth / protocol / runtime）、`src/shared/protocol.js`（host↔webview 常量，两侧共用）、`webview/dev.html` + `dev/mock.js`（无 VS Code 的 mock 开发页）。契约文档 [`docs/webview-protocol.md`](docs/webview-protocol.md)。
- **烟测改为可重复脚本**：`npm run test:ext`（`scripts/test-extension.mjs`）用本机 VS Code 的 `Code` 二进制以 `--extensionDevelopmentPath/--extensionTestsPath` 起真实扩展宿主（临时 user-data / extensions 目录隔离用户环境），在宿主内跑 `test/extension/suite.mjs`，结果写 JSON。**8/8 通过**（VS Code 1.151 · dsh 0.3.0-rc.4）：就绪 0.7 s → 新会话 → 提问→工具卡→回复→`end_turn` 1.5 s → Agent 经回环 MCP 调 `mcp__vscode__getDiagnostics` 1.0 s → 工作区外写入弹 2 张审批卡→允许→完成 8.5 s → 取消→`cancelled` 2.5 s → `kill -9 dsh`→重连横幅→就绪→`session/resume` 1.7 s → 重连后继续对话 0.5 s。
- **烟测抓到并修掉的 3 个真实 bug**：① SDK 连接 `closed` 先于子进程 `exit` 到达，误走"替换活进程"分支，崩溃后从未进入 `reconnecting`；② `READY` 在 `session/resume` 完成前就置位，消费者立刻发 prompt 会得到 "unknown session"；③ 崩溃时只有在途标签被标 `disconnected`。修正：`closed` 处理延后一拍并看 `pm.state`；`READY` 只在所有标签 resume 完成后置位；崩溃时所有绑定会话的标签都标 `disconnected`。
- **测试**：单测 36（resolver/env/log、acp feature-detect/errors、store/permission/registry、ide-mcp、attach/shell）+ 集成 15（`test/integration/fake-agent.mjs` 假 ACP agent：ProcessManager 污染/退避重连/EOF 收尾、AcpClient 全回路/审批路由/取消/单写者/中途断连）。store 测试回放 rc.4 真实 fixture 的 update 序列（含 D-15 取消标记）。
- **UI 验证**：`layout_assert` 在 mobile/tablet/desktop 上通过（流内容裁剪到滚动容器后 0 重叠、流可滚动且贴底、审批卡在视口内、composer 固定在流下方、无横向溢出、× 可命中、无页面错误）；`layout_audit` **FAIL**，35 条全部是 `overlap` 规则把"滚出视口的流内容"与 chrome 相交、以及省略号后面的文本 Range 与 × 相交（盒子实际有 8 px 间隙），其余 11 条规则 0 违规——工具盲区，未禁用任何规则，截图人工复核无重叠。
- **可打包**：`npm run package` → `dsh-vscode-acp-0.1.0.vsix`（约 247 KB，依赖已 inline，`webview/dev/**` 不入包）。`@types/vscode` 钉在 1.94.0 以匹配 `engines.vscode`。
- **有意偏离 §4 的点**：D-10 修订为"凭据变量透传 + 日志脱敏"（见 §3.3）；`getDiagnostics` 之外的工具（openDiff 等）按计划留给 Phase 2；斜杠命令在 webview 内解析（`/model <v>` 支持按 value 或 name 匹配，未知名只给本地提示）；UI 文案英文。

### Phase 2 — IDE 集成（5–7 天）

**目标**：Agent 能"看见"并"操作"编辑器：diff 审阅、选区、诊断、打开文件。

**任务**
1. `IdeMcpServer`（D-8）：回环 Streamable HTTP MCP，Bearer token 存 SecretStorage；`session/new` 时注入；SDK 按 D-14。**不强制单连接**——DSH 多会话各自作为 MCP client 连入，这与 Claude Code"单窗口单连接、后来者 `close(4001)` 挤掉先来者"不同。
2. 工具（对齐 Claude Code 实测工具面）：`getDiagnostics(uri?)`、`getOpenEditors()`（只读；子代理拒绝；受 `attachOpenFile` 门控）、`openDiff(old_file_path, new_file_path, new_file_contents, tab_name)`（D-12）、`close_tab(tab_name)` → `TAB_CLOSED` + 未保存文本、`closeAllDiffTabs()` → `CLOSED_<n>_DIFF_TABS`；路径必须在工作区内。另加一个 Claude Code 没有的 `openFile(uri, range?)` 供"带我到这个文件"。
3. 上下文附件（D-11）：输入框 @文件 → `resource_link`；活动文件/选区 → `<ide_opened_file>` / `<ide_selection>` 文本附件；粘贴图片 → `session/prompt` 图片块（依赖 Phase 0 验证结果）。
4. 「Review Session Changes」：基于扩展记录的 `openDiff` 调用 + `git` 扩展 API 生成只读 diff 标签页。
5. 深链 `vscode://<publisher>.dsh-vscode-acp/open?prompt=&session=`。
6. 设置页与权限模式（询问 / 本会话允许同类 / 自动，自动模式需显式开启并显示横幅）。

**验收标准**
- 让 Agent 改一个文件：原生 diff 打开 → Accept → Agent 收到肯定结果并继续；Reject → Agent 收到拒绝并调整。
- Agent 回答里引用 `src/a.ts` 能点开到编辑器对应行。
- 选中代码提问时，`getSelection` 返回的文本与编辑器一致。
- 扩展宿主重启（Developer: Restart Extension Host）后，恢复的会话仍能调用 `getDiagnostics`（验证 D-8）。
- `openDiff` 点 Reject 或直接关标签：文件未修改，Agent 收到 `DIFF_REJECTED` 并调整；点 Accept：Agent 收到 `FILE_SAVED`。
- 子代理会话调用 `getOpenEditors` 被拒绝（`permissionDecisionReason` 明确说明）。

**烟测**：`[Smoke] 提示"把 README 第二行改成 X" → diff 标签页 → Accept → Agent 确认`。
**回归**：Phase 1 全部 + IdeMcpServer 单测（路径越界拒绝、token 校验）。
**风险/回滚**：MCP server 只监听回环且带 token；端口被占用时回退随机端口并提示"重启后旧会话的 IDE 工具可能失效"。

**实施记录（2026-12-19，`feat/ide-mcp-server`）**

- **工具面**（`src/ide-mcp/tools.js`，纯注入、无 vscode 依赖）：`getDiagnostics`、`getOpenEditors`（调用时按 `attachOpenFile` 门控，关闭时返回 `GET_OPEN_EDITORS_DISABLED`，避免为切换设置重启 server）、`openDiff`、`getDiffResult`、`close_tab`、`closeAllDiffTabs`、`openFile(uri, line?, column?)`；所有路径参数必须解析到工作区文件夹内（`PATH_OUTSIDE_WORKSPACE`），结果沿用 Claude Code 的两段文本协议。
- **DiffReviewManager**（`src/ide-mcp/diff-review.js`，D-12）：`dsh-diff` 虚拟文档 + `vscode.diff` 原生标签；Accept（编辑器标题 ✓/✗ 按钮，`resourceScheme == dsh-diff` 时显示）写入**用户在 diff 里改过的文本**（未改则写提案原文）并关标签 → `FILE_SAVED`；Reject 或直接关标签 → `DIFF_REJECTED`，不落盘；同一目标重开则旧提案作废；30 分钟超时 → `DIFF_TIMEOUT`。
- **60 s 超时缓解**：DSH 的 MCP 调用在 60 s 处 `REQUEST_TIMEOUT`（烟测实测）。openDiff 在 55 s 未决时返回 `DIFF_PENDING`，Agent 用 `getDiffResult(tab_name)` 继续等（每次 ≤55 s）；烟测覆盖"慢决定 → DIFF_PENDING → getDiffResult → FILE_SAVED"。
- **D-8 补全**：`session/resume` 不带 `mcpServers` 时会话丢失全部 MCP 工具（探针 `spike/acp-probe-resume-mcp.mjs`，`PROBE_RESUME_WITHOUT_MCP=1` 复现）；带参数则重挂（服务端立即收到 `POST /mcp`）。两条恢复路径（运行时重连、冷启动）现在都带 IDE server，"宿主重启后恢复的会话仍能调用 getDiagnostics" 由烟测以 controller 级模拟验证（`vscode.Extension` 没有 `deactivate()`，故用旧 controller `stop()` + 同一 SecretStorage/workspaceState 新建 controller 等价模拟）。
- **其他**：「Review Session Changes」= git 扩展 API 识别仓库（回退 `git rev-parse`）+ `git status/diff HEAD/ls-files --others` 汇总为只读 diff 文档，已接受文件列表写入头部，accepted 路径持久化到 workspaceState；深链 `vscode://richarddou.dsh-vscode-acp/open?prompt=&session=`（`registerUriHandler`）；权限模式新增 `auto`（显式开启，横幅常驻，配置变更即时生效）；`deactivate()` 真正调用 `controller.stop()`。
- **有意差距**：ACP 下无法区分主会话与子代理的 MCP 调用，`getOpenEditors` 的"子代理拒绝"未实现，只按设置门控；diff 右侧文档可编辑但 Cmd+S 不做拦截，接受必须点 ✓（或命令面板）。

### Phase 3 — 加固（5 天）

**任务**：契约测试矩阵（`test/contract`：本机对 `0.3.0-rc.3` 与 `latest` 各跑一遍，CI 里可选）；`protocolVersion`/能力不满足时的降级矩阵；日志脱敏；`Show Logs` 命令；环境变量清洗（D-10）；性能（长会话 1k+ 更新的渲染）；打包与签名说明；README / troubleshooting。

**验收**：契约矩阵全绿；相对 Phase 2 基线无新增失败；手动 E2E 清单（新会话 / 恢复 / 审批 / diff / 重载 / 断线 / 升级 dsh）全部通过并附截图或日志。
**回滚**：标签 `v0.1.0`；VSIX 回退安装。

**实施记录（2026-12-19，`feat/hardening`）**

- **契约矩阵**：`npm run contract:matrix`（`scripts/contract-matrix.mjs`）对多个 dsh 跑 `npm run contract` 并汇总；`--npx <ver>` 通过生成的 shim 跑 `npx @deepseek-ai/dsh@<ver>`。结果：本机 rc.4 **21/21**（106 s）、npx rc.3 **21/21**（185 s）。探针新增 `--version` 探测与 resume-mcp 套件。
- **降级矩阵（端到端）**：`test/integration/fake-agent.mjs` 现支持 `--version` 与 `FAKE_CAPS=stock|proto2`，烟测把它设为 `dshAcp.command` 后 `stop()/start()` 重解析：stock v1（无 list/resume/close、无 HTTP MCP）→ warn 横幅（"cannot resume sessions" / "cannot mount HTTP MCP"）、已绑定标签显示可操作错误（而非永远 disconnected）、新会话聊天照常；`protocolVersion 2` → 横幅而非崩溃；恢复真实 dsh 后能力齐全、会话 resume、IDE 工具可用。为此把 `DiffReviewManager` 的创建移到 `#start()`（stop→start 周期后可用），`#start()` 改为在 `ready` 或 `init-failed` 任一事件上返回（不再因初始化失败挂起）。
- **长会话性能**：宿主侧 `PatchCoalescer`（`src/webview/coalesce.js`，纯函数 + 单测）把同一 tick 内的多条 update 合并为每标签一次 `patch`，消除整 tab 序列化的 O(n²)；reducer 2,000 条混合更新 ≈ 8 ms（单测预算 400 ms）；webview 1,000 条快照 41 ms（desktop）/39 ms（mobile）一帧内提交，滚动往返 16–18 ms，composer 固定、无横向溢出、0 页面错误（`dev.html` 的 `__DSH_MOCK__.stress(n)` + `layout_assert`）。
- **真实超时**：SDK 的 `cancellationSignal` 是协作式取消（只发 `$/cancel_request`，仍等对方响应），所有请求加 `stopWaitingOnCancel: true`，挂起的运行时现在会在超时时真正报错。
- **修掉的真实 bug**：对活进程手动重连（`DSH: Reconnect Runtime`）会无限重启——`AcpClient` 跨进程代际复用同一实例，被替代的旧连接稍后触发 `closed`，控制器误判"进程活着但协议死了"→ `pm.reconnect()` → 循环。修法：只有**当前**连接关闭才发 `closed`，控制器再加 `acp.connected` 守卫；集成测试 + 烟测"手动重连只重启一次"覆盖。
- **其他**：`traceProtocol` 设置即时生效（`log.setTracing`）；resume 失败记录 warn；`docs/troubleshooting.md`、`docs/packaging.md`（含手动 E2E 清单）；烟测新增 Phase 1 缺口 `setConfig` 生效。烟测 **23/23**。
- **留给 Phase 4 / 人工**：真实窗口 reload 的持久化（packaging.md 手动清单）、中文 UI 文案、`layout_audit` 滚动裁剪伪阳性（工具侧）。

**UX 反馈轮记录（2026-12-19，`feat/ux-feedback`，tag `v0.4.0`）**

- **反馈 1 先输入才能改模型**：会话原本在首条消息时才 `session/new`，选择器无 options。改为 `newSession()` 立即 `#ensureSession(tabId)`（幂等、并发安全；失败在标签页上提示，下条消息重试）；`sendPrompt` 复用同一函数。烟测新增"新建标签页 → 305 ms 内 sessionId 与 model/effort options 就绪"。
- **反馈 2 换文件夹后历史消失**：标签注册表按工作区存是合理的（打开的标签属于该工作区），但 `session/list` 按当前 cwd 过滤且作用域不可靠（实测显式 cwd 也可能返回 0）。改为扩展侧**全局会话索引**（globalState `dshAcp.sessionIndex`：id → cwd/title/updatedAt），在创建、恢复、标题派生、重连恢复时记录；历史列表 = 打开标签 ∪ 索引（所有文件夹）∪ 运行时列表，每条带 `folder`，按 updatedAt 排序；`resumeSession` 优先用会话自己的 cwd，所以跨文件夹恢复后 Agent 仍在原目录工作。烟测新增"每个条目带 folder 且跨 controller 重启保留"。
- **反馈 3 默认右侧辅助栏**：VS Code 清单 schema 支持 `viewsContainers.secondarySidebar`（需 ≥1.101，已提升 engines 与 @types）。容器换新 id `dsh-chat`，避免旧位置记忆把它留在主侧栏。
- **反馈 4 不要分两部分**：移除 Sessions 树视图、`viewsWelcome`、`openSession` 命令与相关菜单；视图只剩 `dshAcp.chat`；`resumeSession` 快速选择改为读全局索引（按文件夹分组/描述）。webview 顶部加 header，历史按钮打开全局会话选择器（见协议文档 "Layout contract"）。**二次修正（用户反馈"顶部 UI 严重重叠"）**：实机用辅助功能坐标量到 4 个标签时第 3、4 个宽度为 0、前两个紧贴按钮——多标签平铺在 ~390px 的辅助栏里不成立；header 改为紧凑单行：`[DSH] [当前会话标题 ▾] … [+ 新建] [历史]`，打开的会话进选择器的"已打开"分组；原生视图工具栏从 6 个按钮减到 3 个（停止/日志/重连）。
- **反馈 5 DSH 原生风格**：从桌面端 `dsh-client-ui-theme/src/styles/design-platform.css` 解析出明/暗各 240 个 `--dsw-*` token 的最终值（只取值，不复制样式表）存为 `docs/dsh-theme-tokens.json`；品牌字体 Montserrat（SIL OFL）连同许可证提取到 `webview/fonts/`。webview 按 VS Code 主题种类映射 token 重绘（子代理执行）。
- **测试基础设施修正**：测试窗口改为预置独立的 `dshAcp.ideMcpPort=47399`——用户自己的 VS Code 实例（启动即激活扩展）会占用首选端口 47321，之前的宿主重启断言因此误报；另外修正了 `sendPrompt` 先 await 会话创建后出现的"回合尚未开始即被判结束"的测试竞态。烟测 **29/29**。

**选择器加载修复与当前文件附件（2026-12-19，`feat/pickers-and-active-file`，tag `v0.5.0`）**

- **现象**：模型/推理强度加载不出来或很慢。**根因**：标签页在运行时就绪前创建时 `#ensureSession` 直接返回且从不重试（窗口刚加载的前 1–2 秒点"新会话"是常态）；此外 `#start()` 会从注册表重建所有标签页对象，内存里的 `pendingConfig` 在重启时丢失（用探针证明独立运行时里 `session/new` 后立即 `set_config_option` 是生效的，排除了"运行时竞态"的误判）。
- **修复**：就绪后为所有无会话标签页补建会话；`pendingConfig`/`attachActiveFile` 在重建时保留；`setConfig` 在无会话时入队，会话建立后以"回显校验 + 二次退避重试"应用（最多 13 次 ≈30 s），未校验成功前不清除；发送首条消息前再补一次应用；最近一次模型/档位列表按运行时版本缓存（globalState），webview 先用缓存瞬时显示并标记 "cached"；建会话超 3 s 显示"正在连接运行时以加载模型列表…"。实机：点"新会话"后 878 ms 选择器就绪。
- **当前文件加入会话（Claude Code 方式）**：宿主追踪活动编辑器（`activeFile` 含 path/line/hasSelection/selectionLines/lines/bytes，实时推送）；prompt 中的 `<ide_opened_file>` 现在内联文件内容（≤ `dshAcp.attachFileContentMaxLines`=400 行且 ≤32 KB，否则只带路径）；用户气泡记录 `attachments[{kind: file|selection, path, lines}]`；composer 显示 "📎 文件名" / "⧉ 已选 N 行" 芯片，× 可把该文件排除出本会话（`tab.attachActiveFile`），再点"加入当前文件"恢复。
- **测试**：单测 58（pendingConfig/attachActiveFile/内容附件）、烟测 31/31（就绪前建标签页→就绪后补建会话且队列配置经校验应用；当前文件内容附件 + 气泡标记 + 按标签页退出）、reload 2/2+3/3、installed 6/6、契约 25/25。

**首次打开的选择器 + GLM 模型（2026-12-19，`fix/resume-options-and-glm`，tag `v0.5.2`）**

- **标题栏文字重叠（`v0.5.1`）**：原生视图标题栏里的命令没有图标，VS Code 用文字渲染在 ~390px 辅助栏里互相覆盖；给所有标题栏命令配了自绘 SVG（停止/日志/重连/新建/历史/Review），实机量到三个 22×22 图标按钮、间距 26px、零重叠。
- **"第一次打开仍加载不出来"的真正根因**：恢复的标签页走 `session/resume`，DSH 的 resume **确实返回** `configOptions`（探针证实），但客户端 `resumeSession()` 和控制器的两条恢复路径都把返回值丢了，所以只有"新建"路径有选项。修复：客户端返回 `configOptions`，启动恢复与历史恢复两条路径都 `setConfig` 并写入缓存（对不返回选项的运行时做了保护）。reload 测试的 verify 阶段新增"resume 后、发消息前即有 model/effort 选项"断言；实机重载窗口后同样成立。
- **GLM 找不到**：模型列表来自运行时 profile 的 LLM 提供方；`vscode` profile 派生自 `acp`，只组合了 DeepSeek。GLM 在 desktop profile 里通过 `@deepseek-ai/dsh-llm-pi-ai`（`providers.zai-coding-cn`，密钥 `ZAI_CODING_CN_API_KEY` 存于 `~/.dsh/.credentials.yaml`）注册。处理：把该块原样复制进 `~/.dsh/profiles/vscode/cordis.patch.yml`（原文件已备份为 `cordis.patch.yml.bak-dsh-vscode-acp-<时间>`）；`dsh --profile vscode` 的 `session/new` 分组新增 `zai-coding-cn`，扩展扁平化后出现 GLM-5.3 / 5.3-Flash / 5.4 / 5.3-FlashX，实机选择器可见。
- **排查过程中的两个坑**：① 用 `printf | dsh` 测 `session/new` 会因 stdin 立即关闭而"无响应"，必须用保持 stdin 的探针；② 独立验证实例未设 `dshAcp.profile`，默认 `acp` profile 当然没有 GLM——验证环境要和用户配置一致。

**自动建会话、首次聚焦、删除与清空历史（2026-12-19，`feat/first-open-and-delete`，tag `v0.5.3`）**

- **打开文件夹就跳到 Copilot**：新工作区的辅助栏显示上次可见的视图。处理：工作区首次解析到 DSH 视图前（`workspaceState.dshAcp.viewShown` 未置位）在启动后 1.5 s 聚焦 `dshAcp.chat.focus`；一旦显示过就不再抢位；`dshAcp.focusOnStartup` 可关。
- **缓存态模型名显示原始 JSON 值**（`["deepseek-official"…`）：缓存列表的 `currentValue` 在按名去重后不在保留列表里，label 回退成原始值。webview 改为按值→嵌套模型 id/名→首项解析 label。
- **默认应有一个会话**：`#start()` 重建注册表后若为空则 `newSession()`（会话由就绪后的 `#ensureSession` 创建）；用户关掉所有标签页不会再次自动创建（空状态保留"新建会话"）。
- **旧会话无法删除**：ACP 没有删除方法，`session/close` 只释放并刷盘。实现 `deleteSession`（关闭标签页与运行时句柄 → 删除 `~/.dsh/sessions/<编码cwd>/<sessionId>/` → 清除标题与索引）与 `deleteAllSessions`；编码规则从真实目录反推（`插件工厂` → `~63D2~4EF6~5DE5~5382`，ASCII 标点无样本、按 4 位十六进制统一处理），单测覆盖。UI：历史行垃圾桶、选择器"清空历史"内联确认；命令 `DSH: Clear Session History…`（模态确认）。
- **一次性清理旧会话**：`dshAcp.purgeHistoryOnStartup`（默认 false）——置 true 后下一次激活执行 `purgeHistory()`（删除索引中全部会话与文件）并自动复位为 false；本次按用户要求在真实 VS Code 设置中打开，重载窗口即清理 15 个旧会话。
- **测试**：单测 +2（persist），烟测 **33/33**（空工作区启动即有一个就绪标签页；删除会话后标签页/索引/文件均无残留；清空后索引为空且无带会话的标签页）。

**输入框重构：当前文件、权限、图片、发送键（2026-12-19，`feat/composer-attach-permission`，tag `v0.6.0`；三轮追加"不换行 / 最小宽度 / 多文件"tag `v0.6.1`；四轮"限位器"tag `v0.6.2`；五轮"合一菜单 / 自绘菜单 / 无外框 / compact"tag `v0.6.3`；六轮"每次启动聚焦 / markdown+公式 / 留白"tag `v0.6.4`；七轮"不可恢复会话自动重建"tag `v0.6.5`；八轮"模型/档位连续调整"tag `v0.6.6`；九轮"Win/Linux 兼容 + Linux 实机验证"tag `v0.6.7`；十轮"auto 模式隐藏横幅"tag `v0.6.8`）**

- **反馈 1 刚打开 VS Code 时当前文件没进会话框**。**根因**：`controller.activeFile` 初始为 `null`，只在 `onDidChangeActiveTextEditor` / 选区事件里推送；VS Code 在扩展激活**之前**就恢复了编辑器，之后没有任何事件 → 第一份快照里 `activeFile:null`，芯片不出现（`activeTextEditor` 在焦点移到辅助栏后仍是最近激活的编辑器，`@types/vscode` 文档原文可证）。**修复**：webview 发 `ready` 时先 `#pushActiveFile()` 再发快照（复用既有函数）。烟测：先把 `controller.activeFile` 置回 `null` 模拟启动态，再送 `ready` → 快照与实时消息都带 README.md。
- **反馈 2 没办法改会话的权限**。工具栏新增 **权限** 选择器（`PermissionPicker`，复用 `.picker` 原生 select 样式，三档：每次询问 / 同类自动允许 / 自动批准），选择即发 `setPermissionMode`；宿主写 `dshAcp.permissionMode`（全局，与主题按钮同一模式，用户已确认作用域），既有 `onDidChangeConfiguration` 链路负责 `policy.setMode`、auto 横幅、快照回显；`auto` 时选择器文字用警告色。烟测：三档切换 + 设置回读 + 快照回显 + 非法值忽略。
- **反馈 3 没有小加号、加不了图片**。**探索**（asar 源码 + 实时探针）：`@deepseek-ai/dsh-acp` 有完整图片管线（`decodeImage` → `admitAcpPrompt` → `saveImages`，运行时默认单图 50 MB / 每条 20 张），但 `promptCapabilities.image` 在 `initialize` 时按 **acp 行的 provider/model** 一次性判定，而 `dsh-acp-app` 把该行硬编码为 `deepseek-official/deepseek-v4-flash`（纯文本）→ 本机 `acp` 与 `vscode` profile 实测都是 `image:false`；用 `--patch` 临时覆盖为 `zai-coding-cn/glm-5.4` 后立刻变 `image:true`。**实现**：`➕` 菜单两项——"加入当前文件"（已加入/无文件时禁用）与"添加图片…"（文件选择、粘贴、拖入），图片经 `src/shared/images.js` 校验（PNG/JPEG/WebP/GIF、≤10 MB、≤20 张；**结构检查而非 `^(…{4})*$` 正则**——单测复现了 14 MB 输入让 V8 回溯栈溢出）后以缩略图芯片展示；发送时 ACP `image` 块在线序上置于文本之前，仅图片消息允许空文本（`setUserMessage` 放行、气泡只显示标记）。运行时未声明图片能力时宿主在发送前拒绝并 toast 说明（菜单项也常驻一行说明）。CSP `img-src` 放开 `data:`。烟测：acp profile 上三种拒绝路径（不支持 / 类型 / 数量）均零 ACP 调用；隔离 `DSH_HOME` 里把真实 vscode profile 的 GLM provider 块复制进派生 profile 并覆盖 `acp` 行 → `image:true` → 自编码 512×512 红色 PNG 发给 GLM-5.4，回复"红色"（**64×64 会被 GLM 描述成别的图案**——用绕过扩展的裸 ACP 探针对照：真实截图描述准确、512 纯色正确、64 纯色错误，属上游对极小图的感知问题，与扩展无关）。
- **反馈 4 发送键变箭头/停止放右侧、提示小词去掉 → 二次要求"前端设计模仿 Claude Code"**。按用户给的 Claude Code 截图重排：**一个圆角边框容器**（`--dsw-radius-xl`，聚焦时品牌色描边）装下输入框，**容器内底部一行**控制栏 `➕ | 模型·强度 pill | 📎 芯片 … ⚡ 权限 ▾ | ↑`——模型与推理强度收进一个灰色胶囊（两个无箭头原生 select，强度用次级色），权限是 `⚡` 芯片（无箭头 select，auto 时警告色），附件芯片与胶囊之间有 `|` 分隔，右端是 **32 px 圆角方形（8 px）品牌填充 ↑**，运行中同底色换成 **■**；窄栏（360 px）下左组自动换行、右组整体靠右另起一行；删除 `.composer-actions` 整行（"Enter 发送 · Shift+Enter 换行"、文字版发送/停止、伴随插件提示文字），伴随插件状态改为仅 tooltip 的小点。`➕` 菜单与斜杠菜单都锚定整个容器浮在其上方（首版锚在按钮上会盖住输入框下沿 28 px，`layout_assert` 量出来后改掉）。
- **验证**：单测 **68**（+8：images 校验/块序、base64 结构检查、仅图片消息、reducer 图片、i18n 源码重复键——该测试源于一次真实冲突：新键 `permission.title` 覆盖了审批卡的标题，构建 warning 抓到）；集成 **25**（+2：fake-agent `FAKE_CAPS=image` 回显块序、未声明时按真实适配器方式拒绝）；`layout_audit` 的 error 与基线**完全同类**（`.stream` 滚动裁剪 / `.question-sticky` 45vh 裁剪的子元素几何矩形"穿过"header/harness，PLAN 已记为工具侧伪阳性，基线同样 FAIL；composer 相关元素 0 error，warning 从 16 降到 5）；项目专属 `layout_assert` **13/13 + 浅色主题/900 px 宽 7/7 PASS**（容器/行包含关系、32 px 圆角方形、忙/闲字形切换、⚡ 芯片三档、模型胶囊两个无箭头 select、菜单在容器上方且不遮挡、粘贴出缩略图且 `naturalWidth=1`、× 移除、无横向溢出、零页面错误、宽屏左右两组同一行）。烟测 **37/37**（+4），installed 见下。
- **三轮反馈：底部栏任何情况下不换行 + 横向最小宽度 + 后端允许多个文件**。① **不换行**：控制栏与左组 `nowrap`；模型 pill 可收缩（select 省略号）；附件视口只渲染放得下的芯片，其余折成 `+N` 芯片（点开即菜单里的附件列表，每项带 ×），`➕` 按钮带隐藏数量角标。宽度来源是一行**始终渲染全部芯片的隐藏测量行**（`visibility:hidden`，绝对定位不占布局）——首版用"先全量渲染再测量再裁剪"的三态舞步，被 ResizeObserver 的 rAF 回调与 `Infinity` 重置的竞态打穿（MutationObserver 时序证实全量那一遍从未提交），改为无竞态的测量行后稳定。② **最小宽度**：实测控制栏在最长模型名 + 最长权限标签下的单行自然宽度为 410.56 px（`➕` 28 + pill 164.6 + 右组 184 + 间距/内边距），`--composer-min-width: 412px`（4 px 网格），`.app` 不小于它，body `overflow-x:auto`——侧栏更窄时整体横向滚动而不是折行；dev harness 宽度档位改为 320/416/900 以覆盖"低于最小值"状态。③ **多个文件**：`➕` 菜单新增"添加文件…"→ `pickFiles` → 宿主 `showOpenDialog`（多选）→ `pickedFiles` → 芯片；发送时宿主读取每个文件：工作区内、可读、≤ 20 个（`src/shared/attachments.js`），文本且 ≤ 32 KB/≤ 行数上限则内联为 `<ide_opened_file>`，否则仅路径；与当前文件同路径去重；越界/不可读/超量在任何 ACP 调用前 toast 拒绝。顺带修掉两个只有布局断言才暴露的真实缺陷：`validateImages` 的规范化副本丢了 `id`，第二张粘贴图被当作重复而丢弃；`WorkspaceConfiguration` 是快照，回读须重新 `getConfiguration`。
- **配套（用户确认）**：`~/.dsh/profiles/vscode/cordis.patch.yml` 追加 `acp` 行覆盖（原文件备份为 `.bak-dsh-vscode-acp-<时间>`），副作用是该 profile 新建会话默认模型变为 GLM-5.4（会话内仍可切换；切到纯文本模型后发图会在标签页上收到运行时的 "does not declare image input"）。
- **四轮反馈："限位器"——不允许横向向右拖动到某个程度**。此前"低于 412 px 整体横向滚动"被否：拖窄侧栏后向右拖/滚去看被遮部分正是用户不要的。VS Code 不允许扩展设侧栏最小宽度（sash 停不下来），于是把"滚动"换成**硬钳制 + 渐进压缩**：`.app` 去掉 `min-width`、body 恢复 `overflow:hidden`（任何宽度下视图宽度 == 框宽、零横向滚动）；`.composer-box` 设为 `container-type:inline-size`，按框宽分级压缩——≤380 px pill ≤140 / 权限 select ≤80，≤300 px pill ≤110 / select ≤56，≤240 px 权限芯片变纯 ⚡（select 透明覆盖整枚芯片，仍可点开可聚焦）；附件视口可缩到 0，`+N` 放不下就不渲染（➕ 角标兜底）；菜单 `max-width:100%`；用量条 `min-width:min(160px,100%)`。dev harness 档位改为 200/320/416/900。`layout_assert` **7/7 PASS**：416 / 900 / 200 / 320 四档下视图宽度 == 框宽、框内零溢出、始终单行、角标与隐藏数一致、200 px 下 select 为整芯片点击目标且可聚焦、回到 416 后标签恢复。
- **五轮反馈：模型与思考程度合一 + 自绘菜单替代 macOS 原生 + 删除蓝色外框 + `/compact`**。**体验 Claude Code**：按用户要求用 computer-use 实际操作——VS Code 的 Electron 网页内容不在原生辅助功能树里，截图又被「屏幕录制」权限拒绝（未绕过，已在报告中说明并请用户授权）；改走不需 UI 的路线：读 `anthropic.claude-code-2.1.353/webview/index.js`，拿到真实结构——pill 是**一个** `button role=combobox`（title "Switch model or effort"，`modelPillLabel` 后紧跟 `modelPillEffort` 角标），菜单 `menuPopup` = `menuHeader` + 模型行（`menuItemLabel/Description` + `menuItemCheckRight`）+ `menuDivider` + `effortRow`（"Click to cycle effort level"），模式菜单 "Open the mode menu … Shift+Tab in the message box switches modes too"。**实现**：① 删除 `Picker.jsx`/`PermissionPicker.jsx` 与全部 `<select>`；新建 `Menu.jsx`（弹层/表头/分组/行/分隔线）、`ModelMenu.jsx`（pill + 模型分组列表 + 分隔线 + 思考程度表头点击循环 + 档位芯片直接选；选模型即应用并关闭，选档位保持打开）、`PermissionMenu.jsx`（⚡ 芯片 + 右对齐三行模式菜单）；三个菜单共用单开状态 `menu`，`data-menu` 识别内外点击，Escape 关闭；`/model` `/effort` 打开同一菜单（后者聚焦档位表头）；**Shift+Tab** 循环权限模式。② 删除 `:focus-visible` 全局规则、`.composer-box:focus-within` 品牌描边、`.perm-chip select:focus-visible`，并对 composer 内所有 button 显式 `outline:none`（UA 默认 `outline:auto` 也会画环）。③ **`/compact` 的真相**：不是缺技能——ACP 协议没有 `session/compact`，`dsh-acp` 适配器也没有；DSH 把 `/compact` 做成运行时命令 `dsh-command-compact`（`ctx.commands.register`），需要客户端的命令适配器（桌面端有、webview 没有），且 `acp` profile 已组合 `compaction-basic` + `command-compact`。接缝是 `compaction.compactNow(agent, signal, sourceId)`（`dsh-compaction-basic`），`agents.get(sessionId)` 可取 agent。于是走伴随插件（与 `ask_user_question` 同路）：桥接新增 `compact`（扩展→伴随）/`compacted`（伴随→扩展，含 `ManualCompactionError` 的 `busy|cancelled|changed|summary|commit|persistence` 码），伴随插件 `runCompact` 纯函数 + `onCompact` 处理器（120 s 超时中止），宿主 `compact(tabId)`（无桥接/无会话/回合中 → toast 拒绝；结果 → 标签页 notice，已知错误码本地化，3 min 超时），webview `/compact` 路由 + `SLASH_COMMANDS` 新项。**验证**：单测 **73**（+`runCompact` 两例）、集成 **27**（+桥接 compact 路由、伴随 apply 的 compact 四种结果）、烟测 **38/38**（+无伴随时拒绝、隔离 home 真实压缩往返且不启动模型回合）、`layout_assert` **12/12**（单 pill 几何、菜单结构/分组/勾选、选模型即关、档位芯片与循环、`/effort` 聚焦、模式菜单右对齐三行、Auto 变色、Shift+Tab 循环、零 outline、`/compact` 真实发送与 notice、零溢出）；`layout_audit` composer 仅剩省略号文本矩形的几何伪影（与 stream 裁剪同类）。
- **六轮反馈：仍跳 Copilot + 渲染表格/公式 + 两侧留白**。① **跳 Copilot 的真正原因**：原逻辑"每个工作区只在首次打开时聚焦"，之后 VS Code 恢复上次可见视图（Copilot），且 Copilot 可能在我们 1.5 s 聚焦之后再抢焦点。改为 `dshAcp.focusOnStartup` 时**每次启动**都聚焦，并在 1.5 / 3 / 5 / 8 s 反复检查 DSH 视图是否可见、不可见才再次聚焦（最多 4 次）；移除 `viewShown` 状态。② **渲染**：原渲染器只有 ~100 行"markdown-ish"（代码块/行内代码/粗体/链接/路径），没有表格、公式、标题、列表。改为 `marked`（GFM 词法）+ `katex`（MathML 输出，Chromium 原生渲染，无需 KaTeX 样式/字体，CSP 不变，无内联样式）：`markdown.js` 先用既有围栏切分保护代码块，再把 `$$…$$`/`$…$`/`\(…\)`/`\[…\]` 抽成私用区占位符（避免 `a_i` 被当斜体、避免代码块里的 `$` 被当成公式），交给 `marked` 词法后映射为一棵**纯数据渲染树**（标题/有序与任务列表/表格含对齐/引用/分隔线/段落/公式块），`Markdown.jsx` 只做 VNode 映射；行内文本仍走原有路径链接化；原始 HTML 只显示不注入；远程图片不拉取（alt 作链接）。webview 包 76 KB → 412 KB。③ **留白**：stream 与 composer 左右内边距 16 → 20 px。**验证**：单测 **77**（+4：`renderMarkdown` 表格/标题/列表/引用/分隔线、公式抽取与代码块保护、未闭合围栏 open、原始 HTML 只显示、构件函数）、`layout_assert` 3/3（真实 Chromium：表格表头与三列对齐、H2、有序/任务列表复选框、引用内路径链接、分隔线、显示公式 + 2 行内公式均为 MathML 且无回退、左侧 20 px、stream 无横向滚动、零页面错误），截图目视；`layout_audit` 新增 error 全为 stream 滚动裁剪伪影（th/math 在被裁剪区域内与 header/harness 的几何相交）。抓到并修掉：任务列表项的 `checkbox` token 走了块级默认分支把 `[x] ` 当文本渲染。
- **七轮（缺陷）：`Invalid params: session is not resumable: 225e090b…`**。**定位**：这是 `dsh-acp` 对 `session/resume` 的 -32602——运行时在磁盘上没有该会话的持久化头（或它是子代理会话）。探针证明**空会话也会落盘**（close/SIGKILL 两种退出都写出 `session.v4.jsonl.zstd`），所以不是"没发过消息"。直接读用户 VS Code 的 `workspaceStorage`/`globalStorage`（`node:sqlite`）核对：报错工作区的唯一标签页引用 `225e090b`，另一个工作区 9 个标签页的会话也全部不在磁盘上——这些会话是**事后被删的**：`清空历史`/`purgeHistoryOnStartup`/`deleteAllSessions` 按**全局索引**删除所有文件夹的会话文件，却只能关闭**当前窗口**的标签页；其他窗口的注册表仍引用这些 id，下次启动 `session/resume` 失败并以错误标签页卡住。**修复**：① 错误分类新增 `not-resumable`（-32602 + 文案匹配，其它 invalid-params 仍为 generic）；② `#resumeRestoredTabs` 先用 `session/list`（不传 cwd，跟随 `nextCursor` 分页）拿到全部持久化会话及其**真实 cwd**——文件夹移动过的标签页按会话自己的目录恢复（适配器拒绝 cwd 不匹配），遇到不可恢复则 `#recoverUnresumable`：从索引/标题清除旧 id、注册表解绑、标签页回到"新会话"状态并由 `#ensureSession` 新建会话，带提示"原会话（id…）已无法在运行时中恢复…这里已新建会话"；③ 历史里选中失效会话同样处理并 toast；④ `#refreshSessions` 先剪掉索引里已不在磁盘上的非打开会话（打开的会话运行时不列出，豁免）；⑤ `#ensureSession` 成功时只清除它自己的"正在连接…"提示，不再抹掉恢复提示（首版烟测抓到提示被清空）。**验证**：单测 **77**（+分类断言）、集成 **27**、烟测 **41/41**（新增：新建会话→删其持久化目录→`stop()/start()` 模拟重载→标签页拿到新会话、idle 无错误、提示正确、索引/标题/注册表均无旧 id、恢复后的标签页能正常对话）。
- **八轮（反馈）：模型与思考程度应连续调整**。v0.6.3 里"选模型即应用并关闭菜单"，导致改完模型要重新点开才能调档位。改为两类选择都**保持菜单打开**：勾选标记与 pill 随宿主回显实时更新，档位芯片行直接可选，点外部/Escape 才关闭。`layout_assert`：选模型 → 菜单仍开且勾选/pill 已更新 → 选 low → pill effort 变 low → 再选另一模型 → 菜单仍开、档位保持 low → Escape 关闭。tag `v0.6.6`。
- **九轮：Windows/Linux 兼容修复 + Linux 实机验证（本机 VMware Ubuntu Desktop 24.04 arm64）+ 一个 VSIX 策略**。**修复**：① `ProcessManager` 对 Windows 的 `.cmd/.bat`（`npx.cmd` 兜底、桌面版 `dsh.cmd`）改走 `shell:true`（现代 Node 拒绝直接 spawn 这类文件），平台可注入，单测覆盖；② `encodeCwd` 先把 `\` 归一为 `/`（`C:\…` 的 DSH 侧编码规则仍未实测，猜错只影响"删除会话"）；③ 安装横幅的"复制命令"按平台给（mac `sudo ln -s …`、Linux `/opt/…`、Windows `setx PATH …` 或建议填 `dshAcp.command`）。**Linux 验证时又抓到两个真实缺陷**：④ `dshAcp.command` 填 `npx --yes @deepseek-ai/dsh@ver`（正是横幅"用 npx 重试"写入的值）时解析器把整串当路径 → "not found"：新增引号感知的 `splitCommandLine`/`splitSettingCommand`（未加引号但真实存在的含空格路径仍整体作路径）；⑤ npx **首次需要下载包**，15 s 的 `--version` 探测超时 → 用户看到"找不到运行时"：npx 类探测放宽到 120 s（失败原因带时长）。**验证**：VM 里 Node 22.18 + VS Code 1.151.1（与 mac 同版）：构建 ✓、单测 **82**、集成 **27**、真实 VS Code 扩展宿主 **`test:nocred` 4/4**（新增无凭据阶段：运行时就绪 → 自动建会话含选项 → ready 快照带 activeFile → 关闭后 `session/list` 可见且目录按编码删除），分别对着 PATH 上的旧版 dsh 0.2.1-rc.2（顺带覆盖 pin 横幅路径）与 npx 取得的 0.3.0-rc.4；扩展自己的代码路径（resolveRuntime → ProcessManager → AcpClient）在 Linux 上 new/resume/close/持久化/删除全部 ✓；`vsce package` 在 Linux ✓。**Windows 未实机**（`win11` 笔记本当时不在线），三处修复仅由注入 `win32` 的单测覆盖；README 新增平台状态表。**结论**：一个 VSIX 覆盖所有平台，不维护两个版本；DSH 升级后无需每次更新插件——ACP 表面由 `contract` 守护，升级后跑 `npm run contract`（需凭据）或 `test:nocred`（无需凭据），绿则不动。
- **三轮验证**：单测 **71**（+3：文本嗅探、`buildPromptText` 多文件去重/内联、reducer 文件状态）、集成 **25**、烟测 **38/38**（+"添加文件"：小文本内联 / >32 KB 与二进制仅路径 / 与当前文件去重 / 越界·不存在·超量在任何 ACP 调用前拒绝）、`layout_assert` **零溢出不变量 6/6 PASS**（框内每个可见元素的水平矩形都在框内：416 / 900 / 320 三档 × 7 个附件 × 最长模型名 × 最长权限标签 × ➕ 菜单与斜杠菜单打开），`layout_audit` 在 900 px 浅色主题 **PASS / 0 error**。过程中被断言抓到并修掉的真实缺陷：① 测量行放进 `width:0` 容器后芯片塌成 12 px（`width:max-content` 在该上下文被解析成 12 px，`min-width:max-content` 才正确）；② 零宽裁剪前用 `-10000px` 偏移会让 1112 px 的隐藏行成为潜在横向滚动源；③ 烟测正则多了一个尾引号导致永远不匹配（本地样例复现后修正）。

- **十轮（反馈）：自动批准开启时隐藏顶部警告横幅**。用户反馈 auto 模式下"自动批准已开启：所有沙箱提权都会自动放行…（dshAcp.permissionMode = auto）"横幅多余。**改动**：横幅有两个源头——`onDidChangeConfiguration` 监听器在切到 auto 时 `#setRuntime({ banner })`（顺带**覆盖**当时已有的 pin / MCP 端口回退等警告），以及 `#initialize` 聚合横幅时 `unshift(runtime.autoApprove)`；两处一并删除，并删掉死键 `runtime.autoApprove`（en/zh）。菜单提示 `permission.autoTip`、`package.json` 设置说明、README、troubleshooting、webview-protocol、dev mock 与相关注释同步去掉"常驻横幅"的说法；auto 的可见信号只剩输入框底部 ⚡ 芯片的警告色（既有逻辑）。权限策略不变（auto 仍不弹审批卡）。**测试**：烟测 auto 步骤由"横幅出现"改为"切换模式不触碰横幅"，并新增 auto 下 `stop()/start()` 重启仍无横幅、把 `pinVersion` 临时抬到 `9.9.9` 造出一条既有警告后进/出 auto 它都原样保留（不被替换、不加前缀）；权限选择器步骤的比较统一用归一化助手（`?.text` 在无横幅时是 `undefined`，首轮烟测因此误报）。**验证**：单测 **82**、集成 **27**（与基线一致）；真实 Chromium `layout_assert` **6/6 × desktop/mobile PASS**（初始无横幅、auto 提示不含 banner、选 auto 后芯片 `data-mode=auto` 且 `.banner`=0、切回 ask 无横幅、重连横幅仍渲染并可消失）；`layout_audit` 排除已知伪影规则 `overlap` 后 **PASS / 0 error**（全规则仍是 `.question-sticky` 裁剪伪影 48 条，与基线同类）；`contract` 对 dsh **0.4.0-alpha.2**（本机已升级）**25/25**，报文形状与 0.3.0-rc.4 相同；扩展宿主烟测 **25/26**——第 26 步 "picked files" 在**未改动的 main 基线上同样失败**（独立 worktree 对照，同 25/26；报错文案不同：基线为 README 去重断言，本轮为运行时返回 `Receiver must be an instance of class anonymous`），属新版运行时环境下的既有不稳定，与本轮无关、待单独排查；本轮改动的两步均 ✅；`test:installed` **7/7**（0.6.8 VSIX，zh-CN，真实 ~/.dsh）。tag `v0.6.8`。

### Phase 4 — 可选：补齐 ACP 没有的（评估后再定）

| 路线 | 做法 | 代价 |
| --- | --- | --- |
| A. 上游贡献（推荐） | 给 `dsh-acp` 提 issue/PR：`session/update` 增加 elicitation（对齐 ACP 的 `session/request_input` 方向）与 changed-files 更新 | 零运行时复杂度；看官方节奏 |
| B. 伴随 DSH 插件 | 写一个装进 acp profile 的插件，用 `webServer.registerUpgrade` 开回环 WS 旁路转发 `userQuestions`、`workspaceChanges`、`commands` | 要改 profile（需确认）；两套通道要同步 |
| C. 接受限制 | 不支持提问卡片；需要时切到桌面端继续同一会话 | 零成本 |

**实施记录（2026-12-19，`feat/companion-bridge`，路线 B）**

- **探索结论**（cordis_inspect + asar 源码）：acp 模板组合了 `user-questions` **服务**（`ctx.userQuestions.ask()` → Agent 作用域的 `user-questions/request` waterfall，无应答者时 `NO_PROVIDER`），但**没有**组合 `dsh-tool-ask-user` **工具**行——模型在 acp 下看不到 `ask_user_question`。应答者的注册模式照搬官方 `dsh-cua-mcp`：在插件根 ctx 上 `ctx.on('user-questions/request', async (request, next) => …)`，根监听属于每个 Agent 作用域，不归自己管就 `next()`。
- **伴随插件** `companion/dsh-vscode-bridge/`（零依赖，Node ≥ 22 全局 `WebSocket`）：bundle patch 同时 `insert` `tool-ask-user` 行与插件行；`apply()` 读环境变量 `DSH_VSCODE_BRIDGE_URL/TOKEN`，没有就静默；已连接时转发问题并 await 答案，`request.signal` abort（超时/取消）→ 发 `question-expired` 并以空批次结束悬挂的 waterfall；未连接 → `next()`（纯 acp 行为）。
- **扩展侧** `src/bridge/server.js`：在 IDE MCP 的同一个 HTTP server 上处理 `/bridge` upgrade（`ws`），首帧 `hello{token}` 鉴权（4401 拒绝），路由 `question` / `question-expired` / `changes`，`answer` 回传。URL/token 经 `childEnv()` 交给子进程——**不走 `--patch`**（原稿写法会把 token 明文落盘，这里有意偏离）。controller：`tab.questions`、`tab.changedFiles`、`runtime.bridge`、`answerQuestion`；回合结束/断连时未答问题标 expired。
- **webview**：`QuestionCard`（选项/多选/自由文本、approval/plan-review 意图、answered 摘要、expired 提示；内联 + 置顶两份副本，沿用审批卡的 IntersectionObserver 兜底）、变更文件芯片、bridge 提示；"记住"按 DSH 契约编码为选中 `intent.remember.approve|reject` 标签。
- **验证**：探针 `spike/acp-probe-companion.mjs`（隔离 `DSH_HOME` 派生 profile、链接 bundle、bridge 服务端、真实 dsh 提问往返）纳入契约回归（`companion` 套件 3 条不变量）；集成测试 5 条（鉴权/路由/伴随客户端/`apply()` waterfall/未连接 next）；真实宿主烟测新增 4 步（隔离派生 → 伴随回连 → 提问卡片→回答→Agent 继续 → 切回 acp 无伴随），**27/27**；UI `layout_assert` 独立复核 PASS。
- **有意未做**：`workspace/changes` 转发——记录器 `dsh-workspace-changes` 硬依赖桌面 `fs` 服务，acp 没有；插入该行后实测零事件（已从 bundle 移除，插件保留监听）。隔离验证时还发现并修正了 probe-kit `AgentProcess` 硬编码 `--profile acp` 的问题。
- **环境变更控制**：全部验证在临时 `DSH_HOME` 完成（凭据目录符号链接、不复制）；装入用户真实 profile 需用户确认后执行（命令见 docs/companion.md）。

**收尾记录（2026-12-19，`feat/i18n-changes-reload`，tag `v0.3.0`，已装入用户真实 VS Code）**

- **变更文件转发（ recorder-free）**：上游解耦不可依赖，改为伴随插件内 `snapshotTree`/`diffSnapshots`（纯函数，单测）——`turn/start` 快照会话 cwd、`turn/end` 再快照求差，转发 `changes{files[{path, display, kind: added|modified|deleted}]}`；磁盘级 diff 所以 bash 写入也能捕获；忽略 node_modules/.git/构建产物，2 万条上限（超限的回合不转发部分结果）。探针 7/7（bash + 文件工具都断言）、契约不变量、烟测步骤（真实宿主里两种写入都上报为 `added`）。
- **UI 中英文**：宿主 `src/i18n.js`（50 个 key × en/zh-CN，`createT`/`resolveLocale`，`userMessage(e, t)`），controller/extension/errors/树/快速选择全部走 `t()`；新增设置 `dshAcp.uiLanguage`（auto/en/zh-CN，默认跟随 `vscode.env.language`，改动即时生效）；store 的标题派生改为"首条用户消息"判定（不再依赖英文默认标题）。webview 77 个 key × en/zh（子代理），`settings.locale` 随 snapshot 下发；"记住"按 DSH 契约编码为 `intent.remember.*` 标签。单测保证两套 key/占位符一致。
- **真实窗口 reload**：发现 **VS Code 测试窗口退出时不 flush 扩展存储**（globalState/workspaceState 探针跨启动均为空，workspaceStorage 无 DB）——这是测试框架限制，真实 "Reload Window" 会 flush。因此 `npm run test:reload` 验证可跨进程的持久侧（setup 留两个会话 → 新进程 `session/list` 列出 → resume → 续跑，2/2 + 3/3），客户端标签页注册表的真实窗口复核列入实机人工项。
- **安装包实机验证** `npm run test:installed`：解包 `*.vsix` 的 `extension/` 作为开发路径（即 `code --install-extension` 部署的同一批文件），`dshAcp.uiLanguage=zh-CN` 切换中文宿主文案，真实 `~/.dsh`（vscode profile + 伴随插件）上 bridge 回连、提问往返（选项中文、回复"你选择了绿色。"）、变更文件上报——**6/6**。VSIX 0.3.0 已安装进用户 VS Code（`code --install-extension --force`）。
- **未完成（需用户授权）**：通过 Computer Use 在真实 VS Code 窗口做可视化走查（截图确认中文聊天 UI、提问卡、reload 后标签恢复）——对 "Code" 的访问请求超时未获授权，且系统辅助功能/屏幕录制权限未开；按规则未重试。

---

## 6. 测试策略

| 层 | 内容 | 工具 |
| --- | --- | --- |
| 单元 | 协议适配（fixtures 回放）、reducer、PermissionPolicy 幂等、RuntimeResolver、patch 生成、路径校验 | `node --test` |
| 集成 | 假 ACP agent（`test/integration/fake-agent.mjs`）测 ProcessManager：退出重连退避、stdout 污染隔离、stdin EOF 收尾 | `node --test` + 子进程 |
| 契约 | `npm run contract`：三探针 + 不变量断言 + 版本间形状差异；**本机、每次 DSH 升级后必跑**（用 `~/.dsh` 凭据，CI 可选） | `scripts/contract.mjs` + 真实 dsh |
| UI | webview 开发页 mock 消息 → `layout_audit` + `layout_assert`（滚动、卡片在视口内、无溢出） | dsh-layout-guard |
| 端到端 | 每阶段烟测 + 手动清单 | F5 / VSIX |

反作弊约束：不 skip、不放宽断言；flaky 用例重跑一次记录证据。

---

## 7. 风险清单

| 风险 | 概率/影响 | 缓解 |
| --- | --- | --- |
| `dsh-acp` 仍是 `0.0.1-rc.1`，automation-only，方法可能变 | 高/中 | D-3 特性探测；**每次 DSH 升级先跑 `npm run contract`**；固定版本区间；不满足时横幅而非崩溃 |
| 没有 token 级流式 → 体感"卡" | 确定/中 | 工作中指示器 + 思考/工具更新；向官方提 issue |
| `acp` profile 不带用户插件 → Agent 能力弱于桌面端 | 确定/高 | **已验证 `--patch` 不行**（`importFailure`）；解法是派生专用 profile（§10 D-7，待拍板）；不做则只有出厂工具栈（bash / fs / web / skill / subagent / todo / goal / workflow） |
| 网络在沙箱里静默挂起（无超时 `curl` 60 s 后转后台任务，整轮 86 s） | 确定/中 | 工具卡片显示"仍在运行 / 已转后台"并可停止；提示 Agent 加超时（系统提示层面不在 ACP 手里，只能在 UI 兜底） |
| 单写者：恢复活动会话被拒 | 确定/低 | 明确提示 + 跳转桌面端关闭；不做强制接管 |
| MCP URL 失效（扩展宿主重启） | 中/中 | D-8 固定端口 + 持久 token；Phase 2 验收覆盖 |
| `dsh` 未安装（macOS 桌面版默认） | 确定/中 | 首次激活引导 + npx 兜底 + 清晰错误 |
| stdout 污染毁掉传输 | 低/高 | D-9 隔离 + 计数告警 |
| `ELECTRON_RUN_AS_NODE` / `VSCODE_*` 泄漏到子进程，spawn 的 dsh 或 npx 行为异常 | 中/中 | D-13 环境清洗（Claude Code 扩展同样处理） |
| ACP SDK 版本错位（dsh-acp 依赖 0.25.1，最新 2.15.0） | 中/中 | 以 `protocolVersion` 判兼容；契约矩阵同时覆盖两个 SDK 大版本 |
| 安全：MCP server 暴露 / 工具参数越界 | 低/高 | 回环 + token；路径必须在工作区内；不提供任意命令执行 |

---

## 8. 时间估算（单人）

| 阶段 | 工作日 | 累计 |
| --- | --- | --- |
| Phase 0 Spike | 2 | 2 |
| Phase 1 MVP | 8–10 | 10–12 |
| Phase 2 IDE 集成 | 5–7 | 15–19 |
| Phase 3 加固 | 5 | 20–24 |

约 4–5 周到可用 v0.1.0。Phase 0 结束后按实际报文重估 Phase 1。

---

## 9. 与 Claude Code 的差距与追平路径

| 维度 | Claude Code | 本方案 | 追平方式 |
| --- | --- | --- | --- |
| 运行时归属 | 扩展自带二进制 | 依赖用户装 `dsh` / npx | 后续可学 skymecode 随包带固定版本（平台 VSIX） |
| 流式 | token 级 | 已提交消息级 | 等官方 ACP 投影 `assistant/chunk` |
| 提问卡片 | 有 | 无 | Phase 4-A 上游贡献 |
| 权限模式 | 服务端模式 + 客户端规则 | 客户端策略（基于 ACP 的 allow/reject） | 等价可用 |
| 会话恢复 | transcript + 锁 + 宽限 | 持久化 + resume（无重放） | 等价；缺"强制接管" |
| IDE 通道 | 锁文件配对，任何 CLI 可接 | `session/new` 注入，无需锁文件 | 更简单；终端 `dsh` 要用 IDE 工具需 Phase 4 另做锁文件 |
| 上下文注入 | 随消息附件（`<ide_selection>` / `<ide_opened_file>` XML），不走工具 | 同样走附件（D-11） | 等价 |
| IDE 工具面 | 注册 7 个，模型可见 2 个（CLI 过滤） | 5 个窄工具全部可见 | DSH 侧可用 permission 规则收窄 |
| 单连接策略 | 单窗口单连接，后来者 `close(4001)` 挤掉 | 多会话多连接并存 | 有意差异：DSH 多会话复用同一 MCP server |
| 版本错位 | 无私有版本号，靠 MCP `initialize` + `tools/list` 动态发现 | 靠 ACP `initialize` + 特性探测（D-3） | 等价 |
| 工程成熟度 | 专职团队一年多 | 个人项目 | 分阶段验收 + 契约测试 |

### 9.1 逆向报告带来的 5 处修正（已回写到上文）

1. **删掉 `getSelection` / `getOpenFiles` 工具**：Claude Code 实测没有这两个工具，选区与活动文件是随每条消息下发的 XML 附件 → D-11、§3.1、§4、Phase 2。
2. **`openDiff` 的返回协议照搬**：`FILE_SAVED` / `DIFF_REJECTED` 两段 text，拒绝不落盘 → D-12、Phase 2 验收。
3. **不强制单连接**：Claude Code 单窗口只允许一个 CLI 连接；DSH 一条 ACP 连接多会话，各会话是独立 MCP client，必须并存 → Phase 2 任务 1。
4. **端口复用而非每次随机**：Claude Code 优先复用上次的 `CLAUDE_CODE_SSE_PORT`，失败才换端口并提示 → D-8。
5. **spawn 环境清洗**：删 `ELECTRON_RUN_AS_NODE` / `VSCODE_*`；日志对 KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL 脱敏 → D-13、§7。

---

## 10. 下一步：需要你拍板的 6 项

| # | 决策 | 推荐 |
| --- | --- | --- |
| D-1 | 工具链：ESM JavaScript + `node --test`（跟 workspace 惯例）vs TypeScript | **ESM JS**；SDK 自带类型，JSDoc 补注释 |
| D-2 | 运行时来源：先在桌面端装 `dsh` 命令，扩展按 设置 > PATH > npx 固定版本 解析 | **同意**；npx 固定到 `0.3.0-rc.3` 直到契约测试覆盖更多版本 |
| D-3 | 共享 `~/.dsh`（同一批凭据/会话） | **同意**；acp profile 的插件范围以 Phase 0 结论为准 |
| D-4 | 新建 `dsh-vscode-acp/` 并初始化独立 git 仓库（MIT，GitHub `RichardDou0607/dsh-vscode-acp`） | **同意后我再 `git init`**；不碰 workspace 其他目录 |
| D-5 | Webview 用 Preact（体积小）还是 React（生态大） | **Preact** |
| D-6 | 发布：仅本地 VSIX，不上 Marketplace、不推送远端 | **同意**；推送/建 PR 另行确认 |
| D-7 | **新增**：从 `acp` 模板派生专用 profile `vscode` 并装入插件，扩展改启动 `dsh --profile vscode` | **已拍板（2026-12-16）：暂不做，先用出厂工具栈**；扩展设置里保留 `dshAcp.profile`（默认 `acp`），将来派生了 profile 改一个值即可切换 |

Phase 0 已完成，D-1～D-7 全部拍板；下一步 Phase 1（扩展脚手架）。

---

## 附：依据来源

- 官方 ACP 包 README（方法表、限制、配置字段）：https://github.com/deepseek-ai/deepseek-harness/blob/HEAD/packages/acp/acp/README.md
- 官方 ACP 客户端参考实现：https://github.com/deepseek-ai/deepseek-harness/blob/HEAD/packages/subagent/subagent-acp/README.md
- `@deepseek-ai/dsh-acp` npm 元数据（0.0.1-rc.1，依赖 `@agentclientprotocol/sdk` 0.25.1，BSD-3-Clause）：https://registry.npmjs.org/@deepseek-ai/dsh-acp/latest
- ACP TypeScript SDK（2.15.0，`client()`/`connectWith`/`methods.*`，protocolVersion 1）：https://github.com/agentclientprotocol/typescript-sdk
- ACP 协议仓库（当前稳定协议版本 1）：https://github.com/zed-industries/agent-client-protocol
- rc.2 时代的边界手册（已过时，仅对照"当时不支持什么"）：https://github.com/sandbaseai/deepseek-harness-handbook/blob/main/docs/en/integrations/acp-editor-boundary.md
- Claude Code 官方：VS Code 设置与 IDE MCP server 安全模型 https://code.claude.com/docs/en/vs-code-settings.md ；重载续跑 https://code.claude.com/docs/en/vs-code-guide#continue-conversations-after-a-reload ；单写者 https://code.claude.com/docs/en/vs-code-troubleshooting#the-conversation-is-still-open-somewhere-else ；Agent SDK `reinitialize` 幂等 https://code.claude.com/docs/en/agent-sdk/typescript#methods
- 本机实测：`~/.claude/ide/32173.lock` 格式；`command -v dsh` → 127；DSH 内核 `Runtime.getVersion` → `0.3.0-rc.3`；`cordis_inspect` 的 `sessionController`/`userQuestions`/`workspaceChanges`/`webServer`/`connection` 签名
