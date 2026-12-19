#!/usr/bin/env node
/**
 * Launch the real VS Code extension host with this extension in development mode and run
 * test/extension/suite.mjs inside it. Uses the locally installed VS Code (no download), with a
 * throwaway user-data/extensions dir so nothing of the user's environment leaks in or out.
 *
 *   node scripts/test-extension.mjs            # macOS default app path; env VSCODE_EXECUTABLE overrides
 *   DSH_SMOKE_SKIP_MCP=1 ...                   # (reserved)
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
/** Locate the VS Code binary: env override, then the usual app bundles (stable → insiders). */
function findExecutable() {
  const candidates = [
    process.env.VSCODE_EXECUTABLE,
    '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
    '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders',
    join(process.env.HOME ?? '', 'Applications', 'Visual Studio Code.app', 'Contents', 'MacOS', 'Code'),
  ].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return c
  console.error('[smoke] VS Code executable not found; set VSCODE_EXECUTABLE=/path/to/Code . Tried:\n  ' + candidates.join('\n  '))
  process.exit(2)
}
const executable = findExecutable()
const tmp = mkdtempSync(join(tmpdir(), 'dsh-acp-smoke-'))
const resultPath = join(tmp, 'result.json')
const workspace = join(root, 'spike', 'workspace')
mkdirSync(workspace, { recursive: true })

const args = [
  '--new-window',
  '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust',
  `--user-data-dir=${join(tmp, 'user-data')}`,
  `--extensions-dir=${join(tmp, 'extensions')}`,
  '--extensionDevelopmentPath=' + root,
  '--extensionTestsPath=' + join(root, 'test', 'extension', 'suite.mjs'),
  workspace,
]

const started = Date.now()
const env = { ...process.env, DSH_SMOKE_RESULT: resultPath }
delete env.ELECTRON_RUN_AS_NODE // a truthy value makes Electron run as plain Node instead of VS Code
const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], env })
let tail = ''
child.stdout.on('data', (d) => { tail = (tail + d.toString()).slice(-8_000); process.stdout.write(d) })
child.stderr.on('data', (d) => { tail = (tail + d.toString()).slice(-8_000); process.stderr.write(d) })
const timer = setTimeout(() => { console.error('[smoke] global timeout (10 min) → killing VS Code'); child.kill('SIGKILL') }, 10 * 60_000)

child.on('exit', (code, signal) => {
  clearTimeout(timer)
  const elapsed = ((Date.now() - started) / 1000).toFixed(1)
  let report = null
  if (existsSync(resultPath)) { try { report = JSON.parse(readFileSync(resultPath, 'utf8')) } catch (e) { console.error('[smoke] result.json unreadable:', e.message) } }
  console.log(`\n[smoke] VS Code exited code=${code} signal=${signal ?? '-'} after ${elapsed}s`)
  if (report) {
    console.log(`[smoke] steps: ${report.steps.filter((s) => s.ok).length}/${report.steps.length} ok`)
    for (const s of report.steps) console.log(`  ${s.ok ? '✅' : '❌'} ${s.name} (${s.ms}ms)${s.ok && s.detail ? ' ' + JSON.stringify(s.detail).slice(0, 220) : ''}`)
    if (!report.ok) { console.error('[smoke] error:\n' + report.error); console.error('[smoke] last log lines:\n' + (report.logLines ?? []).slice(-25).join('\n')) }
  } else {
    console.error('[smoke] no result.json written; VS Code tail:\n' + tail.slice(-3_000))
  }
  if (process.env.DSH_SMOKE_KEEP_TMP) console.log(`[smoke] artifacts kept in ${tmp}`)
  else rmSync(tmp, { recursive: true, force: true })
  const ok = code === 0 && report?.ok === true
  console.log(`[Smoke] cmd=node scripts/test-extension.mjs exit=${ok ? 0 : 1}；steps ${report ? `${report.steps.filter((s) => s.ok).length}/${report.steps.length}` : 'n/a'}`)
  process.exit(ok ? 0 : 1)
})
