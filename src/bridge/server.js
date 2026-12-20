/**
 * Bridge server — the extension half of the companion sidecar (PLAN Phase 4, route B).
 *
 * The extension already runs a loopback HTTP server for the IDE MCP tools; this module handles
 * WebSocket upgrades on the SAME server at `/bridge`, so there is one port and one token for both
 * channels. The companion plugin inside `dsh` dials back with `hello{token}` as its first frame
 * (the token never appears in a URL); only then are `question` / `changes` messages accepted.
 *
 *   companion → extension : hello · question · question-expired · changes · compacted
 *   extension → companion : welcome · answer · compact
 *
 * Pure Node (`ws`), no `vscode` import: unit/integration tests drive it directly.
 */
import { WebSocketServer, WebSocket } from 'ws'
import { BRIDGE } from '../shared/protocol.js'

export const BRIDGE_PROTOCOL_VERSION = 1

/**
 * @param {import('node:http').Server} httpServer
 * @param {{ token: string, log: object, path?: string, helloTimeoutMs?: number,
 *           onQuestion?: (msg: any, ws: WebSocket) => void, onQuestionExpired?: (msg: any) => void,
 *           onChanges?: (msg: any) => void, onCompacted?: (msg: any) => void,
 *           onConnection?: (info: { pid: number|null, version: string|null }) => void,
 *           onDisconnect?: () => void }} options
 */
export function attachBridgeServer(httpServer, { token, log, path = BRIDGE.PATH, helloTimeoutMs = 5_000, onQuestion, onQuestionExpired, onChanges, onCompacted, onConnection, onDisconnect }) {
  if (!token) throw new Error('bridge requires the shared token')
  const wss = new WebSocketServer({ noServer: true })
  /** @type {Set<WebSocket>} authenticated companion sockets */
  const clients = new Set()
  let foreignUpgrades = 0

  const onUpgrade = (req, socket, head) => {
    let pathname
    try { pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname } catch { socket.destroy(); return }
    if (pathname !== path) { foreignUpgrades += 1; socket.destroy(); return } // nothing else here speaks WS
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  }
  httpServer.on('upgrade', onUpgrade)

  wss.on('connection', (ws) => {
    let authed = false
    const helloTimer = setTimeout(() => { if (!authed) ws.close(4401, 'hello timeout') }, helloTimeoutMs)
    helloTimer.unref?.()
    ws.on('message', (data) => {
      let msg
      try { msg = JSON.parse(String(data)) } catch { return }
      if (!authed) {
        if (msg?.type !== BRIDGE.HELLO) { ws.close(4401, 'expected hello'); return }
        if (msg.token !== token) { log.warn('bridge: rejected a companion with the wrong token'); ws.close(4401, 'unauthorized'); return }
        authed = true
        clearTimeout(helloTimer)
        clients.add(ws)
        log.info(`bridge: companion connected (pid ${msg.pid ?? '?'}, dsh ${msg.version ?? '?'}, protocol ${msg.protocol ?? '?'})`)
        ws.send(JSON.stringify({ type: BRIDGE.WELCOME, protocol: BRIDGE_PROTOCOL_VERSION }))
        onConnection?.({ pid: msg.pid ?? null, version: msg.version ?? null })
        return
      }
      switch (msg.type) {
        case BRIDGE.QUESTION: onQuestion?.(msg, ws); break
        case BRIDGE.QUESTION_EXPIRED: onQuestionExpired?.(msg); break
        case BRIDGE.CHANGES: onChanges?.(msg); break
        case BRIDGE.COMPACTED: onCompacted?.(msg); break
        default: log.debug(`bridge: ignoring message type ${msg.type}`)
      }
    })
    ws.on('close', () => {
      clearTimeout(helloTimer)
      if (!authed) return
      clients.delete(ws)
      log.info('bridge: companion disconnected')
      onDisconnect?.()
    })
    ws.on('error', (error) => log.debug(`bridge socket error: ${error.message}`))
  })

  const send = (msg) => {
    const text = JSON.stringify(msg)
    let n = 0
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN) { ws.send(text); n += 1 }
    return n
  }

  return {
    url: `ws://127.0.0.1:${httpServer.address().port}${path}`,
    get connected() { return clients.size > 0 },
    get clientCount() { return clients.size },
    get foreignUpgrades() { return foreignUpgrades },
    send,
    /** Answer a forwarded question. Returns how many companions received it (0 when disconnected). */
    answer(requestId, answers) { return send({ type: BRIDGE.ANSWER, requestId, answers }) },
    /** Ask the companion to compact one session now. Returns how many companions received it. */
    compact(requestId, sessionId) { return send({ type: BRIDGE.COMPACT, requestId, sessionId }) },
    close() {
      httpServer.off('upgrade', onUpgrade)
      for (const ws of clients) { try { ws.close(1001, 'extension shutting down') } catch {} }
      clients.clear()
      return new Promise((resolve) => wss.close(() => resolve()))
    },
  }
}
