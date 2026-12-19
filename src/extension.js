/**
 * Extension entry — registers VS Code surfaces (tree, webview view, editor tabs, commands) and
 * forwards everything to the Controller. Kept deliberately thin; the host smoke test drives
 * these commands inside a real extension host.
 */
import * as vscode from 'vscode'
import { createLogger } from './log.js'
import { Controller } from './controller.js'
import { createT, resolveLocale } from './i18n.js'

class SessionsTree {
  constructor(controller, t) {
    this.controller = controller
    this.t = t
    this._onDidChange = new vscode.EventEmitter()
    this.onDidChangeTreeData = this._onDidChange.event
  }
  refresh() { this._onDidChange.fire(undefined) }
  getChildren() {
    const open = this.controller.registry.list().map((t) => ({ id: t.sessionId ?? t.tabId, label: t.title, description: this.t('tree.open'), tabId: t.tabId, sessionId: t.sessionId, cwd: t.cwd }))
    const closed = (this.controller.sessions ?? []).filter((s) => !s.open).map((s) => ({ id: s.sessionId, label: s.title, description: undefined, sessionId: s.sessionId, cwd: s.cwd }))
    return [...open, ...closed]
  }
  getTreeItem(item) {
    const t = new vscode.TreeItem(item.label, vscode.TreeItemCollapsibleState.None)
    t.id = item.id
    t.description = item.description ?? (item.cwd ? vscode.workspace.asRelativePath(item.cwd, true) : undefined)
    t.tooltip = item.sessionId ? `${item.label}\n${item.sessionId}` : item.label
    t.contextValue = item.tabId ? 'dshSession' : 'dshResumable'
    t.iconPath = new vscode.ThemeIcon(item.tabId ? 'comment-discussion' : 'history')
    t.command = { command: 'dshAcp.openSession', title: this.t('tree.openTitle'), arguments: [item] }
    return t
  }
}

class ChatViewProvider {
  constructor(controller, extensionUri) {
    this.controller = controller
    this.extensionUri = extensionUri
    this.view = null
    this.handle = null
  }
  resolveWebviewView(view) {
    this.view = view
    this.handle = this.controller.attachWebview(view.webview, this.extensionUri)
    view.onDidDispose(() => { this.handle?.dispose(); this.handle = null; this.view = null })
  }
  get attached() { return Boolean(this.handle) }
}

export async function activate(context) {
  const channel = vscode.window.createOutputChannel('DSH (ACP)')
  const config = vscode.workspace.getConfiguration('dshAcp')
  const log = createLogger({ sink: (line) => channel.appendLine(line), trace: config.get('traceProtocol', false) })
  log.show = () => channel.show(true)
  const controller = new Controller({ log, secrets: context.secrets, workspaceState: context.workspaceState, globalState: context.globalState })
  const t = createT(resolveLocale(vscode.workspace.getConfiguration('dshAcp').get('uiLanguage'), vscode.env.language))
  const tree = new SessionsTree(controller, t)
  const chatView = new ChatViewProvider(controller, context.extensionUri)
  const editorTabs = new Map()

  const focusChat = () => vscode.commands.executeCommand('dshAcp.chat.focus')
  const openInEditor = async () => {
    const panel = vscode.window.createWebviewPanel('dshAcp.chat', 'DSH Chat', vscode.ViewColumn.Beside, { retainContextWhenHidden: true, enableScripts: true })
    const handle = controller.attachWebview(panel.webview, context.extensionUri)
    editorTabs.set(panel, handle)
    panel.onDidDispose(() => { handle.dispose(); editorTabs.delete(panel) })
    return panel
  }
  const activeTabId = () => controller.registry.activeTabId ?? controller.newSession()
  const withActiveTab = (fn) => async () => { const id = activeTabId(); await fn(id); tree.refresh() }

  const command = (id, fn, treeEffect = true) => vscode.commands.registerCommand(id, async (...args) => {
    try { const r = await fn(...args); if (treeEffect) tree.refresh(); return r } catch (error) { log.error(`${id}: ${error.message}`); vscode.window.showErrorMessage(`DSH: ${error.message}`) }
  })
  const diffCommand = async (id, action) => {
    const done = await controller.diffReview[action]()
    if (!done) vscode.window.setStatusBarMessage(t('diff.noPending'), 2_500)
  }

  context.subscriptions.push(
    channel,
    vscode.window.registerTreeDataProvider('dshAcp.sessions', tree),
    vscode.window.registerWebviewViewProvider('dshAcp.chat', chatView, { webviewOptions: { retainContextWhenHidden: true } }),
    // Phase 2: diff review buttons (editor title when the active document is a DSH proposal), session review, deep link.
    command('dshAcp.diff.accept', () => diffCommand('dshAcp.diff.accept', 'accept'), false),
    command('dshAcp.diff.reject', () => diffCommand('dshAcp.diff.reject', 'reject'), false),
    command('dshAcp.reviewChanges', () => controller.reviewChanges(), false),
    vscode.window.registerUriHandler({ handleUri: (uri) => { controller.handleDeepLink(uri).then((ok) => { if (ok) return focusChat() }).catch((error) => log.error(`deep link failed: ${error.message}`)) } }),
    command('dshAcp.openChat', () => focusChat(), false),
    command('dshAcp.openChatTab', () => openInEditor(), false),
    command('dshAcp.focusChat', () => focusChat(), false),
    command('dshAcp.newSession', () => { controller.newSession(); return focusChat() }),
    command('dshAcp.openSession', async (item) => { if (item?.tabId) { controller.setActiveTab(item.tabId); return focusChat() } if (item?.sessionId) { await controller.resumeSession(item.sessionId, { cwd: item.cwd }); return focusChat() } }),
    command('dshAcp.resumeSession', async () => {
      const closed = (controller.sessions ?? []).filter((s) => !s.open)
      const items = closed.map((s) => ({ label: s.title, description: s.cwd, sessionId: s.sessionId }))
      if (!items.length) { vscode.window.showInformationMessage(t('tree.noneToResume')); return }
      const pick = await vscode.window.showQuickPick(items, { title: t('tree.resumeTitle'), matchOnDescription: true })
      if (pick) { await controller.resumeSession(pick.sessionId, { cwd: pick.description }); await focusChat() }
    }),
    command('dshAcp.closeSession', async (item) => { const id = item?.tabId ?? controller.registry.activeTabId; if (id) await controller.closeSession(id) }),
    command('dshAcp.stop', withActiveTab((id) => controller.stopTurn(id))),
    command('dshAcp.showLogs', () => controller.showLogs(), false),
    command('dshAcp.reconnect', () => controller.reconnect(), false),
    controller.onDidChangeSessions(() => tree.refresh()),
    { dispose: () => { for (const h of editorTabs.values()) h.dispose(); } },
  )
  controller.events.on('didChangeTabs', () => tree.refresh())
  activeController = controller
  context.subscriptions.push({ dispose: () => { if (activeController === controller) activeController = null } })

  // Activation is onStartupFinished (D-8: the IDE MCP port must be up before sessions resume).
  controller.start().catch((error) => log.error(`start failed: ${error.message}`))
  // `context` is exported so the in-host smoke suite can simulate a host restart (deactivate → activate)
  // by stopping this controller and constructing a fresh one over the same storage.
  return { controller, log, context }
}

let activeController = null

/** Called by VS Code on "Restart Extension Host" / shutdown: stdin EOF lets dsh persist sessions. */
export async function deactivate() {
  const c = activeController
  activeController = null
  if (c) await c.dispose()
}
