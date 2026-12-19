/**
 * IdeMcpServer — loopback Streamable-HTTP MCP server the agent calls back into (PLAN D-8/D-14).
 *
 *  - Bearer token in `Authorization`; wrong token → 401 (DSH then rolls `session/new` back).
 *  - Preferred port from settings; EADDRINUSE → random port and `fellBack: true` so the UI can
 *    warn that sessions restored from a previous host may point at the old port.
 *  - Built on `@modelcontextprotocol/server` ≥ 2.5 + `toNodeHandler`, which serve both the
 *    2026-07-28 `server/discover` handshake DSH tries first and the 2025-11-25 `initialize`.
 *
 * Tools are injected (`createIdeTools`) so this module has no `vscode` import and is testable.
 */
import { createServer } from 'node:http'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { z } from 'zod'

const SEVERITY = ['error', 'warning', 'information', 'hint']

/** Format `vscode.languages.getDiagnostics()` output for the model. */
export function formatDiagnostics(entries, { asRelativePath = (p) => p } = {}) {
  const lines = []
  let count = 0
  for (const [uri, diags] of entries) {
    if (!diags.length) continue
    const file = asRelativePath(typeof uri === 'string' ? uri : uri?.fsPath ?? String(uri))
    for (const d of diags) {
      count += 1
      const where = d.range ? `:${d.range.start.line + 1}:${d.range.start.character + 1}` : ''
      const sev = SEVERITY[d.severity] ?? String(d.severity)
      const src = d.source ? ` (${d.source}${d.code !== undefined ? ` ${d.code}` : ''})` : ''
      lines.push(`${file}${where} [${sev}] ${d.message}${src}`)
    }
  }
  return { count, text: count ? lines.join('\n') : 'No problems detected.' }
}

/**
 * @param {{ getDiagnostics: (uri?: any) => [uri, diagnostics[]][], asRelativePath?: (p: string) => string }} deps
 */
export function createIdeTools({ getDiagnostics, asRelativePath } = {}) {
  const tools = []
  if (getDiagnostics) {
    tools.push({
      name: 'getDiagnostics',
      description: 'Get VS Code diagnostics (errors/warnings) for one file or the whole workspace. Call after editing files to verify the changes compile/lint cleanly.',
      schema: z.object({ uri: z.string().optional().describe('Optional document URI or workspace-relative path; omit for all open files.') }),
      handler: async ({ uri }) => {
        const target = uri && !/^[a-z][a-z0-9+.-]*:/i.test(uri) ? { fsPath: uri, scheme: 'file', path: uri, toString: () => uri } : uri || undefined
        const entries = getDiagnostics(target)
        const { count, text } = formatDiagnostics(entries, { asRelativePath })
        return { content: [{ type: 'text', text }], structuredContent: { count } }
      },
    })
  }
  return tools
}

/**
 * @param {{ port: number, token: string, tools: ReturnType<typeof createIdeTools>, log: object, host?: string }} options
 * @returns {Promise<{ url: string, port: number, token: string, fellBack: boolean, hits: string[], close: () => Promise<void> }>}
 */
export async function startIdeMcpServer({ port, token, tools, log, host = '127.0.0.1' }) {
  if (!token) throw new Error('IdeMcpServer requires a bearer token')
  const mcp = new McpServer({ name: 'dsh-vscode-ide', version: '0.1.0' })
  for (const t of tools) mcp.registerTool(t.name, { description: t.description, inputSchema: t.schema }, t.handler)
  const nodeHandler = toNodeHandler(createMcpHandler(() => mcp))
  const hits = []
  let fellBack = false

  const http = createServer((req, res) => {
    const route = `${req.method} ${req.url ?? '/'}`
    if (req.headers.authorization !== `Bearer ${token}`) {
      hits.push(`${route} → 401`)
      log.warn(`IDE MCP: rejected request without valid bearer token (${route})`)
      res.writeHead(401, { 'content-type': 'text/plain' }); res.end('unauthorized'); return
    }
    res.on('finish', () => hits.push(`${route} → ${res.statusCode}`))
    Promise.resolve(nodeHandler(req, res)).catch((error) => {
      hits.push(`${route} → error ${error.message}`)
      log.error(`IDE MCP handler error: ${error.message}`)
      if (!res.headersSent) { res.writeHead(500); res.end() } else res.end()
    })
  })

  const listen = (p) => new Promise((resolve, reject) => {
    const onErr = (e) => { http.off('listening', onOk); reject(e) }
    const onOk = () => { http.off('error', onErr); resolve() }
    http.once('error', onErr); http.once('listening', onOk)
    http.listen(p, host)
  })
  try {
    await listen(port)
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error
    fellBack = true
    log.warn(`IDE MCP: port ${port} busy, falling back to a random port (restored sessions may lose IDE tools)`)
    await listen(0)
  }
  const actual = http.address().port
  log.info(`IDE MCP server listening on http://${host}:${actual}/mcp (${tools.length} tool(s)${fellBack ? ', port fallback' : ''})`)
  return {
    url: `http://${host}:${actual}/mcp`, port: actual, token, fellBack, hits,
    close: () => new Promise((resolve) => { http.closeAllConnections?.(); http.close(() => resolve()) }),
  }
}
