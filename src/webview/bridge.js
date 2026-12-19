/**
 * WebviewBridge — owns one `vscode.Webview` (sidebar view or editor tab): renders the shell HTML
 * with CSP/nonce, forwards host messages, and dispatches webview messages to the controller.
 */
import * as vscode from 'vscode'
import { readFileSync } from 'node:fs'
import { renderShell } from './shell.js'

export { renderShell }

export class WebviewBridge {
  /**
   * @param {{ webview: vscode.Webview, extensionUri: vscode.Uri, onMessage: (msg: any) => void, onError?: (error: Error) => void, shellTemplate?: string }} options
   */
  constructor({ webview, extensionUri, onMessage, onError = ((error) => console.error('[dsh-acp] webview message handler failed:', error)), shellTemplate }) {
    this.webview = webview
    this.onMessage = onMessage
    const nonce = Buffer.from(Math.random().toString(36).slice(2) + Date.now().toString(36)).toString('base64')
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist'), vscode.Uri.joinPath(extensionUri, 'webview')] }
    const js = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview.js'))
    const css = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'webview', 'styles.css'))
    const template = shellTemplate ?? readFileSync(vscode.Uri.joinPath(extensionUri, 'webview', 'index.html').fsPath, 'utf8')
    webview.html = renderShell(template, { cspSource: webview.cspSource, nonce, jsUri: String(js), cssUri: String(css) })
    this.disposable = webview.onDidReceiveMessage((msg) => {
      if (!msg || typeof msg.type !== 'string') return
      try { onMessage(msg) } catch (error) { onError(error) }
    })
  }

  post(message) { return this.webview.postMessage(message) }

  dispose() { this.disposable?.dispose() }
}
