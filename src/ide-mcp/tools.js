/**
 * IDE MCP tool definitions (PLAN Phase 2 task 2) — pure and `vscode`-free: every capability is
 * injected, so the tool surface is unit-testable and the controller supplies the real editors.
 *
 * Result conventions mirror Claude Code's IDE tools (research §D6 / PLAN D-12):
 *   openDiff → FILE_SAVED + path | DIFF_REJECTED + tab_name | DIFF_PENDING + tab_name | DIFF_TIMEOUT + tab_name
 *   getDiffResult(tab_name) → waits (≤55 s) for the decision: FILE_SAVED | DIFF_REJECTED | DIFF_PENDING | TAB_NOT_FOUND
 *   close_tab → TAB_CLOSED + text | TAB_NOT_FOUND + tab_name
 *   closeAllDiffTabs → CLOSED_<n>_DIFF_TABS
 * Every path argument must resolve inside a workspace folder (PATH_OUTSIDE_WORKSPACE otherwise).
 */
import { z } from 'zod'
import { resolve, sep } from 'node:path'

export class ToolError extends Error {
  constructor(code, message) { super(message); this.name = 'ToolError'; this.code = code }
}

/** Resolve `p` against `cwd` and require it to live under one of `roots`. Returns the absolute path. */
export function resolveInsideWorkspace(p, { roots, cwd }) {
  if (typeof p !== 'string' || !p.trim()) throw new ToolError('INVALID_PATH', 'path is required')
  const abs = resolve(cwd, p)
  const real = roots.find((root) => isUnder(abs, root))
  if (!real) throw new ToolError('PATH_OUTSIDE_WORKSPACE', `${p} resolves outside the workspace folders (${roots.join(', ')})`)
  return abs
}

export function isUnder(abs, root) {
  // Both sides are resolved first so a drive-relative root (`/w` on Windows) and a native absolute
  // target compare on equal footing; Windows paths are case-insensitive and use `\` (resolve() normalizes `/`).
  const fold = (p) => { const r = resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r }
  const a = fold(abs)
  const r = fold(root)
  return a.startsWith(r.endsWith(sep) ? r : r + sep) || a === r
}

const text = (t) => ({ type: 'text', text: String(t) })
const ok = (...parts) => ({ content: parts.map(text) })
const fail = (code, message) => ({ content: [text(`${code}: ${message}`)], isError: true })

export function formatDiagnostics(entries, { asRelativePath = (p) => p } = {}) {
  const SEVERITY = ['error', 'warning', 'information', 'hint']
  const lines = []
  let count = 0
  for (const [uri, diags] of entries) {
    if (!diags?.length) continue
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

/** Render the open-editors list for the model: one line per editor, active first. */
export function formatOpenEditors(editors) {
  if (!editors.length) return 'No editors are open.'
  return editors.map((e) => `${e.isActive ? '* ' : '  '}${e.path}:${e.line ?? 1}${e.isSelected ? ' (selection present)' : ''}`).join('\n')
}

const diffSchema = z.object({
  old_file_path: z.string().describe('Workspace-relative path of the file as it is now (left side). Use the same path as new_file_path for an edit; for a new file pass any placeholder — the left side will be empty.'),
  new_file_path: z.string().describe('Workspace-relative path that will be written when the user accepts.'),
  new_file_contents: z.string().describe('Complete proposed content of the file.'),
  tab_name: z.string().optional().describe('Short label for the diff tab, e.g. "README.md". Defaults to the file name.'),
})

/**
 * @param {{
 *   roots: () => string[], cwd: () => string, asRelativePath?: (p: string) => string,
 *   getDiagnostics?: (uri?: any) => [uri, diagnostics[]][],
 *   getOpenEditors?: () => ({ path: string, line?: number, isActive?: boolean, isSelected?: boolean }[]) | null,
 *   openDiff?: (args: { oldAbs: string, newAbs: string, newFileContents: string, tabName: string }) => Promise<{ status: string, detail: string }>,
 *   closeTab?: (tabName: string) => Promise<{ status: 'TAB_CLOSED'|'TAB_NOT_FOUND', text?: string }>,
 *   closeAllDiffTabs?: () => Promise<number>,
 *   openFile?: (args: { abs: string, line?: number, column?: number }) => Promise<string>,
 * }} deps
 */
export function createIdeTools(deps = {}) {
  const { roots, cwd, asRelativePath = (p) => p, log = null } = deps
  const tools = []
  const guard = (name, fn) => async (args) => {
    try { return await fn(args) }
    catch (error) {
      if (error instanceof ToolError) { log?.warn(`IDE tool ${name} refused: ${error.code} ${error.message}`); return fail(error.code, error.message) }
      log?.error(`IDE tool ${name} failed: ${error.message}`)
      throw error
    }
  }

  if (deps.getDiagnostics) {
    tools.push({
      name: 'getDiagnostics',
      description: 'Get VS Code diagnostics (errors/warnings) for one file or the whole workspace. Call after editing files to verify the changes compile/lint cleanly.',
      schema: z.object({ uri: z.string().optional().describe('Optional document URI or workspace-relative path; omit for all open files.') }),
      handler: guard('getDiagnostics', async ({ uri }) => {
        const abs = uri ? resolveInsideWorkspace(uri, { roots: roots(), cwd: cwd() }) : undefined
        const target = abs ? { fsPath: abs, scheme: 'file', path: abs, toString: () => `file://${abs}` } : undefined
        const entries = deps.getDiagnostics(target)
        const { count, text: t } = formatDiagnostics(entries, { asRelativePath })
        return { ...ok(t), structuredContent: { count } }
      }),
    })
  }

  if (deps.getOpenEditors) {
    tools.push({
      name: 'getOpenEditors',
      description: 'List the text editors the user currently has open (workspace-relative path and cursor line; * marks the active one). Read-only; use it to orient yourself before asking about "this file".',
      schema: z.object({}),
      // Gated at call time (returns null when the user disabled attachOpenFile) so toggling the
      // setting never needs a server restart.
      handler: guard('getOpenEditors', async () => {
        const list = deps.getOpenEditors()
        return list ? ok(formatOpenEditors(list)) : fail('GET_OPEN_EDITORS_DISABLED', 'the user has disabled sharing open editors (setting dshAcp.attachOpenFile).')
      }),
    })
  }

  if (deps.openDiff) {
    tools.push({
      name: 'openDiff',
      description: 'Propose a file change as a native VS Code diff tab and WAIT for the user. Prefer this over editing files directly when it is available: the file is only written when the user clicks Accept (result FILE_SAVED + path); if they reject or close the tab nothing is written (DIFF_REJECTED + tab name) and you should ask or adjust. If the user is still reviewing after ~55 s you get DIFF_PENDING + tab name — this is NOT a final answer: leave the tab open and you MUST call getDiffResult(tab_name) and keep calling it while it returns DIFF_PENDING, until you get FILE_SAVED or DIFF_REJECTED. Accept closes the tab; close_tab is only for tabs you must close yourself.',
      schema: diffSchema,
      handler: guard('openDiff', async ({ old_file_path, new_file_path, new_file_contents, tab_name }) => {
        const base = { roots: roots(), cwd: cwd() }
        const oldAbs = resolveInsideWorkspace(old_file_path, base)
        const newAbs = resolveInsideWorkspace(new_file_path, base)
        const tabName = (tab_name || newAbs.split(/[\\/]/).pop() || 'diff').slice(0, 80)
        const r = await deps.openDiff({ oldAbs, newAbs, newFileContents: new_file_contents ?? '', tabName })
        return ok(r.status, r.detail)
      }),
    })
    if (deps.diffResult) {
      tools.push({
        name: 'getDiffResult',
        description: 'Wait for the user\'s decision on an openDiff proposal (up to ~55 s). Returns FILE_SAVED + path, DIFF_REJECTED + tab name, or DIFF_PENDING + tab name when they are still reviewing — call it again. TAB_NOT_FOUND when no such proposal exists.',
        schema: z.object({ tab_name: z.string() }),
        handler: guard('getDiffResult', async ({ tab_name }) => { const r = await deps.diffResult(tab_name); return ok(r.status, r.detail) }),
      })
    }
    tools.push({
      name: 'close_tab',
      description: 'Close a diff tab opened with openDiff by its tab name and return its current text (TAB_CLOSED + text). Returns TAB_NOT_FOUND when no such tab is open.',
      schema: z.object({ tab_name: z.string() }),
      handler: guard('close_tab', async ({ tab_name }) => {
        const r = await deps.closeTab(tab_name)
        return r.status === 'TAB_CLOSED' ? ok('TAB_CLOSED', r.text ?? '') : ok('TAB_NOT_FOUND', tab_name)
      }),
    })
    if (deps.closeAllDiffTabs) {
      tools.push({
        name: 'closeAllDiffTabs',
        description: 'Close every diff tab opened with openDiff in this window. Returns CLOSED_<n>_DIFF_TABS.',
        schema: z.object({}),
        handler: guard('closeAllDiffTabs', async () => ok(`CLOSED_${await deps.closeAllDiffTabs()}_DIFF_TABS`)),
      })
    }
  }

  if (deps.openFile) {
    tools.push({
      name: 'openFile',
      description: 'Open a workspace file in the editor (optionally at a line) — use it to take the user to a file you are talking about.',
      schema: z.object({ uri: z.string().describe('Workspace-relative path or file URI.'), line: z.number().int().min(1).optional(), column: z.number().int().min(1).optional() }),
      handler: guard('openFile', async ({ uri, line, column }) => {
        const abs = resolveInsideWorkspace(uri, { roots: roots(), cwd: cwd() })
        return ok(await deps.openFile({ abs, line, column }))
      }),
    })
  }
  return tools
}
