/**
 * Extension entry — registers VS Code surfaces (chat webview view, editor tabs, commands) and
 * forwards everything to the Controller. Kept deliberately thin; the host smoke test drives
 * these commands inside a real extension host.
 */
import * as vscode from 'vscode'
import { createLogger } from './log.js'
import { Controller } from './controller.js'
import { createT, resolveLocale } from './i18n.js'

class ChatViewProvider {
  constructor(controller, extensionUri, workspaceState) {
    this.controller = controller
    this.extensionUri = extensionUri
    this.workspaceState = workspaceState
    this.view = null
    this.handle = null
  }
  resolveWebviewView(view) {
    // The view became visible in this workspace at least once → never steal the spot again.
    this.workspaceState.update('dshAcp.viewShown', true)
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
  const chatView = new ChatViewProvider(controller, context.extensionUri, context.workspaceState)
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
  const withActiveTab = (fn) => async () => { const id = activeTabId(); return fn(id) }

  const command = (id, fn) => vscode.commands.registerCommand(id, async (...args) => {
    try { return await fn(...args) } catch (error) { log.error(`${id}: ${error.message}`); vscode.window.showErrorMessage(`DSH: ${error.message}`) }
  })
  const diffCommand = async (id, action) => {
    const done = await controller.diffReview[action]()
    if (!done) vscode.window.setStatusBarMessage(t('diff.noPending'), 2_500)
  }

  context.subscriptions.push(
    channel,
    vscode.window.registerWebviewViewProvider('dshAcp.chat', chatView, { webviewOptions: { retainContextWhenHidden: true } }),
    // Phase 2: diff review buttons (editor title when the active document is a DSH proposal), session review, deep link.
    command('dshAcp.diff.accept', () => diffCommand('dshAcp.diff.accept', 'accept'), false),
    command('dshAcp.diff.reject', () => diffCommand('dshAcp.diff.reject', 'reject'), false),
    command('dshAcp.reviewChanges', () => controller.reviewChanges(), false),
    vscode.window.registerUriHandler({ handleUri: (uri) => { controller.handleDeepLink(uri).then((ok) => { if (ok) return focusChat() }).catch((error) => log.error(`deep link failed: ${error.message}`)) } }),
    command('dshAcp.openChat', () => focusChat()),
    command('dshAcp.clearHistory', async () => {
      const n = (controller.sessions ?? []).length
      const pick = await vscode.window.showWarningMessage(t('history.clearTitle'), { modal: true, detail: t('history.clearDetail') }, t('history.clearConfirm'))
      if (pick !== t('history.clearConfirm')) return
      const r = await controller.deleteAllSessions()
      vscode.window.showInformationMessage(`${t('history.cleared')} (${r.deleted})`)
    }),
    command('dshAcp.openChatTab', () => openInEditor()),
    command('dshAcp.focusChat', () => focusChat()),
    command('dshAcp.newSession', () => { controller.newSession(); return focusChat() }),
    command('dshAcp.resumeSession', async () => {
      const closed = (controller.sessions ?? []).filter((s) => !s.open)
      const items = closed.map((s) => ({ label: s.title, description: `${s.folder ?? s.cwd}`, detail: s.cwd, sessionId: s.sessionId }))
      if (!items.length) { vscode.window.showInformationMessage(t('tree.noneToResume')); return }
      const pick = await vscode.window.showQuickPick(items, { title: t('tree.resumeTitle'), matchOnDescription: true, matchOnDetail: true })
      if (pick) { await controller.resumeSession(pick.sessionId); await focusChat() }
    }),
    command('dshAcp.closeSession', async (item) => { const id = item?.tabId ?? controller.registry.activeTabId; if (id) await controller.closeSession(id) }),
    command('dshAcp.stop', withActiveTab((id) => controller.stopTurn(id))),
    command('dshAcp.showLogs', () => controller.showLogs()),
    command('dshAcp.reconnect', () => controller.reconnect()),
    { dispose: () => { for (const h of editorTabs.values()) h.dispose(); } },
  )
  activeController = controller
  context.subscriptions.push({ dispose: () => { if (activeController === controller) activeController = null } })

  // Activation is onStartupFinished (D-8: the IDE MCP port must be up before sessions resume).
  controller.start().then(() => (vscode.workspace.getConfiguration('dshAcp').get('purgeHistoryOnStartup') ? controller.purgeHistory() : null)).catch((error) => log.error(`start failed: ${error.message}`))
  // First open of a workspace: make the DSH view the one shown in the Secondary Side Bar (otherwise a
  // fresh window lands on whatever view was last visible there, e.g. Copilot). Once the user has seen
  // it in this workspace we never steal the spot again; `dshAcp.focusOnStartup` disables this.
  const VIEW_SHOWN_KEY = 'dshAcp.viewShown'
  if (vscode.workspace.getConfiguration('dshAcp').get('focusOnStartup') && !context.workspaceState.get(VIEW_SHOWN_KEY)) {
    setTimeout(() => vscode.commands.executeCommand('dshAcp.chat.focus').then(() => undefined, () => undefined), 1500)
  }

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
