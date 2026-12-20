/**
 * Host-side UI strings (en / zh-CN). The locale comes from `vscode.env.language`; anything not
 * starting with `zh` falls back to English. Keys are identical across locales (unit-tested);
 * a missing key in a locale renders the English text, never the key.
 */
export const DEFAULT_LOCALE = 'en'

export const MESSAGES = {
  en: {
    'runtime.notFound': 'DSH runtime not found. Install the `dsh` command from the desktop app (menu → 管理 dsh 命令) or set `dshAcp.command`.',
    'runtime.startFailed': 'Runtime failed to start: {error}. Retrying…',
    'runtime.exited': 'Runtime exited (code {code}{signal}). Reconnecting…',
    'runtime.polluted': 'Runtime output is polluted ({count}+ non-JSON lines on stdout were dropped). Tools or plugins may be misbehaving.',
    'runtime.pinNotice': 'Running dsh {version}; {pin} is the version this build was verified against.',
    'runtime.mcpPortFallback': 'IDE tools port {port} was busy; using {actual}. Sessions restored from an earlier window may have lost IDE tools.',
    'runtime.autoApprove': 'Auto-approve is ON: every sandbox escalation is allowed without asking (dshAcp.permissionMode = auto).',
    'runtime.initFailed': 'Could not initialize the DSH runtime: {message}',

    'banner.install': 'How to install',
    'banner.npx': 'Retry with npx',
    'banner.reconnect': 'Reconnect',
    'banner.logs': 'Show logs',

    'tab.newSession': 'New session',
    'tab.resumed': 'Resumed session',
    'tab.resuming': 'Resuming…',
    'tab.cannotResume': 'This runtime cannot resume sessions (session/resume is unsupported). Start a new session to continue here; the transcript stays in ~/.dsh.',
    'tab.resumedNotice': "Session resumed. Earlier messages are not replayed by ACP; they remain in the desktop app's transcript.",
    'tab.reconnected': 'Reconnected.',
    'tab.interrupted': 'Reconnected. The previous step was interrupted — send a message to continue.',
    'tab.compacting': 'Compacting older history…',
    'tab.compacted': 'Compacted {items} history items (~{tokens} tokens).',
    'tab.compactEmpty': 'No compactable history yet.',
    'tab.compactTimeout': 'Compaction did not answer in time.',
    'tab.notResumableRecovered': 'The previous session ({id}…) can no longer be resumed on the runtime — its files were removed (e.g. by "Clear history" in another window). A new session was created here; the conversation starts fresh.',
    'tab.compactFailed.busy': 'Compaction is unavailable: an active compaction is running or the agent is not idle.',
    'tab.compactFailed.cancelled': 'Compaction cancelled.',
    'tab.compactFailed.changed': 'The history selected for compaction changed before it could be replaced.',
    'tab.compactFailed.summary': 'Compaction could not produce a useful summary.',
    'tab.compactFailed.commit': 'Compaction did not finish cleanly; some session history may have changed.',
    'tab.compactFailed.persistence': 'Compaction finished, but the session could not be saved.',
    'tab.compactFailed.no-agent': 'This session is not owned by the runtime process.',
    'tab.compactFailed.unavailable': 'Compaction is not composed in this profile.',
    'tab.compactFailed.generic': 'Compaction failed: {message}',
    'session.connecting': 'Connecting to the runtime to load the model list…',
    'history.cleared': 'Session history cleared.',
    'history.clearTitle': 'Delete every session in the history?',
    'history.clearDetail': 'Their persisted files under ~/.dsh/sessions are removed too. Open tabs are closed.',
    'history.clearConfirm': 'Delete All',

    'errors.single-writer': 'This session is open in the desktop app or another window. Close it there, then resume it here.',
    'errors.disconnected': 'Runtime disconnected. Reconnecting…',
    'errors.timeout': 'The runtime did not answer in time.',
    'errors.method-not-found': 'The runtime does not support this operation ({details}).',
    'errors.not-found': 'That session no longer exists on the runtime.',
    'errors.auth': 'The runtime requires authentication.',
    'errors.protocol': 'Protocol mismatch: {message}',
    'errors.cancelled': 'Cancelled.',
    'errors.not-resumable': 'That session can no longer be resumed on the runtime (its persisted files are gone).',
    'errors.generic': '{message} — {details}',

    'toast.runtimeNotConnected': 'The DSH runtime is not connected yet.',
    'toast.turnRunning': 'A turn is already running in this session.',
    'toast.answerNotDelivered': 'The runtime is not connected to the extension bridge; the answer was not delivered.',
    'toast.openFileFailed': 'Could not open {path}: {message}',
    'toast.npxSet': 'Set dshAcp.command to use npx @deepseek-ai/dsh@{version}. Reconnecting…',
    'toast.copied': 'Copied. Run it in a terminal, then reconnect.',
    'toast.copiedWin': 'Copied. Run it in Command Prompt or PowerShell, restart VS Code, then reconnect — or set `dshAcp.command` to the full path of dsh.cmd.',
    'toast.imagesUnsupported': 'This runtime does not accept images: the profile\'s default model declares no image input. Point the `acp` row of your profile at an image-capable model (e.g. GLM-5.4) and reconnect.',
    'toast.imageBadType': '"{name}" is not a PNG, JPEG, WebP or GIF image.',
    'toast.imageBadData': '"{name}" could not be read as an image.',
    'toast.imageTooLarge': '"{name}" is larger than 10 MB.',
    'toast.tooManyImages': 'A message carries at most {n} images.',
    'toast.tooManyFiles': 'A message carries at most {n} files.',
    'toast.compactUnavailable': '/compact needs the companion plugin (dsh-vscode-bridge) in the profile and a connected bridge.',
    'toast.compactNoSession': 'The session is not created yet.',
    'toast.compactBusy': 'Wait for the current turn to finish before compacting.',
    'toast.sessionNotResumable': 'That history entry can no longer be resumed; a new session was opened instead.',
    'toast.fileOutsideWorkspace': '"{name}" is outside the workspace folder; pick files from the workspace.',
    'toast.fileUnreadable': 'Could not read "{name}": {message}',
    'toast.imageRejected': '"{name}" was rejected.',
    'files.pickTitle': 'DSH: add files to the message',
    'files.pickLabel': 'Add to message',

    'review.empty': 'DSH: no accepted changes in this workspace yet.',
    'review.docTitle': '# DSH session changes — accepted through openDiff ({count} file(s))',
    'review.notRepo': '{root} (not a git repository)',
    'review.acceptedFiles': 'Accepted files:',
    'review.status': 'Working tree status:',
    'review.diff': 'Diff against HEAD:',
    'review.untracked': 'New (untracked) files:',
    'review.noDiff': 'No git differences reported for these files (unchanged, git-ignored, or outside the index).',

    'install.info': 'Install the `dsh` command from the DeepSeek Harness desktop app: menu → 管理 dsh 命令 (or symlink its bundled CLI into /usr/local/bin).',
    'install.copy': 'Copy symlink command',
    'install.docs': 'Open docs',

    'tree.open': 'open',
    'tree.openTitle': 'Open',
    'tree.resumeTitle': 'Resume a DSH session',
    'tree.noneToResume': 'DSH: no closed sessions to resume for this workspace.',
    'diff.noPending': 'DSH: no pending proposal in the active editor.',
  },
  'zh-CN': {
    'runtime.notFound': '未找到 DSH 运行时。请从桌面端安装 `dsh` 命令（菜单 → 管理 dsh 命令），或设置 `dshAcp.command`。',
    'runtime.startFailed': '运行时启动失败：{error}。正在重试…',
    'runtime.exited': '运行时已退出（代码 {code}{signal}）。正在重连…',
    'runtime.polluted': '运行时输出被污染（已丢弃 {count}+ 行非 JSON 的 stdout 输出）。可能是某些工具或插件行为异常。',
    'runtime.pinNotice': '当前 dsh {version}；本扩展已针对 {pin} 验证。',
    'runtime.mcpPortFallback': 'IDE 工具端口 {port} 被占用，已改用 {actual}。从早先窗口恢复的会话可能无法使用 IDE 工具。',
    'runtime.autoApprove': '自动批准已开启：所有沙箱提权都会自动放行，不再询问（dshAcp.permissionMode = auto）。',
    'runtime.initFailed': '无法初始化 DSH 运行时：{message}',

    'banner.install': '如何安装',
    'banner.npx': '用 npx 重试',
    'banner.reconnect': '重连',
    'banner.logs': '显示日志',

    'tab.newSession': '新会话',
    'tab.resumed': '已恢复的会话',
    'tab.resuming': '正在恢复…',
    'tab.cannotResume': '此运行时不支持恢复会话（session/resume 不可用）。请新建会话在此继续；对话记录仍保存在 ~/.dsh。',
    'tab.resumedNotice': '会话已恢复。ACP 不会重放之前的消息；它们仍保留在桌面端的对话记录里。',
    'tab.reconnected': '已重新连接。',
    'tab.interrupted': '已重新连接。上一步被中断——发送消息即可继续。',
    'tab.compacting': '正在压缩较早的对话历史…',
    'tab.compacted': '已压缩 {items} 条历史（约 {tokens} tokens）。',
    'tab.compactEmpty': '还没有可压缩的历史。',
    'tab.compactTimeout': '压缩未在限定时间内完成。',
    'tab.notResumableRecovered': '原会话（{id}…）已无法在运行时中恢复——它的持久化文件已被删除（例如在另一个窗口"清空历史"）。这里已新建会话，对话从头开始。',
    'tab.compactFailed.busy': '当前无法压缩：已有压缩在进行，或 Agent 正忙。',
    'tab.compactFailed.cancelled': '压缩已取消。',
    'tab.compactFailed.changed': '待压缩的历史在替换前发生了变化。',
    'tab.compactFailed.summary': '压缩未能生成有用的摘要。',
    'tab.compactFailed.commit': '压缩未干净完成，部分会话历史可能已变化。',
    'tab.compactFailed.persistence': '压缩完成，但会话保存失败。',
    'tab.compactFailed.no-agent': '该会话不属于当前运行时进程。',
    'tab.compactFailed.unavailable': '当前 profile 未组合压缩能力。',
    'tab.compactFailed.generic': '压缩失败：{message}',
    'session.connecting': '正在连接运行时以加载模型列表…',
    'history.cleared': '会话历史已清空。',
    'history.clearTitle': '删除历史中的全部会话？',
    'history.clearDetail': '同时删除 ~/.dsh/sessions 下对应的持久化文件，并关闭已打开的标签页。',
    'history.clearConfirm': '全部删除',

    'errors.single-writer': '此会话正在桌面端或另一个窗口中打开。请先在那里关闭，再在这里恢复。',
    'errors.disconnected': '运行时已断开。正在重连…',
    'errors.timeout': '运行时未在限定时间内响应。',
    'errors.method-not-found': '当前运行时不支持此操作（{details}）。',
    'errors.not-found': '该会话在运行时中已不存在。',
    'errors.auth': '运行时要求身份验证。',
    'errors.protocol': '协议不匹配：{message}',
    'errors.cancelled': '已取消。',
    'errors.not-resumable': '该会话已无法在运行时中恢复。',
    'errors.generic': '{message} — {details}',

    'toast.runtimeNotConnected': 'DSH 运行时尚未连接。',
    'toast.turnRunning': '此会话已有一轮对话正在进行。',
    'toast.answerNotDelivered': '运行时未连接到扩展旁路，回答未送达。',
    'toast.openFileFailed': '无法打开 {path}：{message}',
    'toast.npxSet': '已将 dshAcp.command 设为 npx @deepseek-ai/dsh@{version}。正在重连…',
    'toast.copied': '已复制。在终端中运行后重新连接。',
    'toast.copiedWin': '已复制。在命令提示符或 PowerShell 中运行后重启 VS Code 再重连——或直接把 dsh.cmd 的完整路径填到 `dshAcp.command`。',
    'toast.imagesUnsupported': '当前运行时不接受图片：profile 的默认模型未声明图片输入。请把 profile 里的 `acp` 行改为支持图片的模型（如 GLM-5.4）后重连。',
    'toast.imageBadType': '“{name}”不是 PNG、JPEG、WebP 或 GIF 图片。',
    'toast.imageBadData': '“{name}”无法作为图片读取。',
    'toast.imageTooLarge': '“{name}”超过 10 MB。',
    'toast.tooManyImages': '一条消息最多附带 {n} 张图片。',
    'toast.tooManyFiles': '一条消息最多附带 {n} 个文件。',
    'toast.compactUnavailable': '/compact 需要 profile 中装有伴随插件（dsh-vscode-bridge）且桥接已连接。',
    'toast.compactNoSession': '会话尚未创建。',
    'toast.compactBusy': '请等当前轮次结束后再压缩。',
    'toast.sessionNotResumable': '该历史会话已无法恢复，已改为新建会话。',
    'toast.fileOutsideWorkspace': '“{name}”不在工作区文件夹内；请选择工作区中的文件。',
    'toast.fileUnreadable': '无法读取“{name}”：{message}',
    'toast.imageRejected': '“{name}”被拒绝。',
    'files.pickTitle': 'DSH：添加文件到这条消息',
    'files.pickLabel': '添加到消息',

    'review.empty': 'DSH：此工作区还没有已接受的更改。',
    'review.docTitle': '# DSH 会话更改——通过 openDiff 接受（{count} 个文件）',
    'review.notRepo': '{root}（不是 git 仓库）',
    'review.acceptedFiles': '已接受的文件：',
    'review.status': '工作区状态：',
    'review.diff': '相对 HEAD 的差异：',
    'review.untracked': '新（未跟踪）文件：',
    'review.noDiff': '这些文件没有 git 差异（未更改、被 git-ignore 或不在索引中）。',

    'install.info': '请从 DeepSeek Harness 桌面端安装 `dsh` 命令：菜单 → 管理 dsh 命令（或把其内置 CLI 符号链接到 /usr/local/bin）。',
    'install.copy': '复制符号链接命令',
    'install.docs': '打开文档',

    'tree.open': '已打开',
    'tree.openTitle': '打开',
    'tree.resumeTitle': '恢复 DSH 会话',
    'tree.noneToResume': 'DSH：此工作区没有可恢复的已关闭会话。',
    'diff.noPending': 'DSH：当前编辑器中没有待处理的提案。',
  },
}

/** `zh`, `zh-cn`, `zh-Hans`, `zh_TW` → 'zh-CN'; anything else → 'en'. */
export function normalizeLocale(language) {
  return /^zh(?:[-_]|$)/i.test(String(language ?? '').trim()) ? 'zh-CN' : DEFAULT_LOCALE
}

/**
 * Effective UI locale from the `dshAcp.uiLanguage` preference: `auto` (default) follows VS Code's
 * display language, `en` / `zh-CN` force a table.
 */
export function resolveLocale(preference, language) {
  const pref = String(preference ?? 'auto').trim()
  return pref && pref !== 'auto' ? normalizeLocale(pref) : normalizeLocale(language)
}

export function createT(locale) {
  const table = MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE]
  const fallback = MESSAGES[DEFAULT_LOCALE]
  return (key, params = {}) => {
    const template = table[key] ?? fallback[key] ?? key
    return template.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m))
  }
}

/** Keys present in English but missing from `locale` (used by tests; empty when complete). */
export function missingKeys(locale) {
  return Object.keys(MESSAGES[DEFAULT_LOCALE]).filter((k) => !(k in (MESSAGES[locale] ?? {})))
}

/** Every `{param}` placeholder used by a key, per locale — tests compare them across locales. */
export function placeholders(locale, key) {
  return [...String(MESSAGES[locale]?.[key] ?? '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
}
