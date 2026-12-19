import { render } from 'preact'
import { FROM_HOST, FROM_WEBVIEW } from '../../src/shared/protocol.js'
import { t } from './i18n/index.js'
import App from './App.jsx'

const HOST_TYPES = new Set(Object.values(FROM_HOST))

/**
 * Acquire the VS Code API exactly once (a second call throws). Without it the page
 * is not inside VS Code: only `dev.html` (which installs `window.__DSH_MOCK__`) gets
 * a fallback, everything else renders the one-line notice below.
 */
function acquire() {
  if (typeof globalThis.acquireVsCodeApi === 'function') return globalThis.acquireVsCodeApi()
  const mock = globalThis.__DSH_MOCK__
  if (mock) return { postMessage: (msg) => mock.postMessage?.(msg) }
  return null
}

/**
 * Host → webview messages arrive as `message` events; unknown types never reach the
 * reducer. The listener is attached synchronously *before* `ready` is posted, and
 * messages are buffered until App subscribes (Preact flushes effects after paint,
 * so an immediate host reply would otherwise race the subscription).
 */
function createHostBus() {
  const pending = []
  let handler = null
  window.addEventListener('message', (event) => {
    const msg = event?.data
    if (!(msg && typeof msg.type === 'string' && HOST_TYPES.has(msg.type))) return
    if (handler) handler(msg)
    else pending.push(msg)
  })
  return (next) => {
    handler = next
    while (pending.length) next(pending.shift())
    return () => {
      handler = null
    }
  }
}

const root = document.getElementById('root')
const vscode = acquire()
if (root) {
  if (!vscode) {
    render(<p class="outside-notice">{t('notice.outsideVsCode')}</p>, root)
  } else {
    const subscribe = createHostBus()
    vscode.postMessage({ type: FROM_WEBVIEW.READY })
    render(<App vscode={vscode} subscribe={subscribe} />, root)
  }
}
