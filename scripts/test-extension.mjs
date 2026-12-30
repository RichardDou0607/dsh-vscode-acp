#!/usr/bin/env node
/**
 * Launch the real VS Code extension host with this extension in development mode and run
 * test/extension/suite.mjs inside it. Uses the locally installed VS Code (no download), with a
 * throwaway user-data/extensions dir so nothing of the user's environment leaks in or out.
 *
 *   node scripts/test-extension.mjs            # finds the local VS Code (standard dirs → PATH shim → registry); env VSCODE_EXECUTABLE overrides
 *   DSH_SMOKE_SKIP_MCP=1 ...                   # (reserved)
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname, basename, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** `where`/`which` for one executable name; first hit or null. */
function whichPath(name) {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    return out.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null
  } catch { return null }
}

/** Windows only: InstallLocation of every "Microsoft Visual Studio Code" uninstall entry. */
function vscodeInstallDirs() {
  if (process.platform !== 'win32') return []
  const dirs = []
  for (const hive of ['HKCU', 'HKLM']) {
    const uninstallRoot = `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`
    let search = ''
    try { search = execFileSync('reg', ['query', uninstallRoot, '/s', '/d', '/f', 'Visual Studio Code'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { continue }
    let key = null
    for (const raw of search.split(/\r?\n/)) {
      const line = raw.trimEnd()
      if (/^HKEY_/i.test(line)) { key = line; continue }
      if (key !== null && /^\s*DisplayName\s+REG_\w+\s+.*Visual Studio Code/i.test(line)) {
        try {
          const v = execFileSync('reg', ['query', key, '/v', 'InstallLocation'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
          const m = /InstallLocation\s+REG_\w+\s+(.+?)\s*$/im.exec(v)
          if (m && !dirs.includes(m[1])) dirs.push(m[1])
        } catch { /* no InstallLocation */ }
        key = null
      }
    }
  }
  return dirs
}

/** Locate the VS Code binary: env override, then the usual app bundles (stable → insiders). */
function findExecutable() {
  const env = process.env
  const home = env.HOME ?? env.USERPROFILE ?? homedir()
  // The `code` / `code.cmd` shim lives in `<install>\bin\`, beside the binary.
  const onPath = whichPath(process.platform === 'win32' ? 'code.cmd' : 'code')
  const fromPath = onPath ? join(dirname(dirname(onPath)), process.platform === 'win32' ? 'Code.exe' : process.platform === 'darwin' ? 'Electron' : 'code') : null
  const candidates = [
    env.VSCODE_EXECUTABLE,
    '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
    '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders',
    join(home, 'Applications', 'Visual Studio Code.app', 'Contents', 'MacOS', 'Code'),
    join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Programs', 'Microsoft VS Code', 'Code.exe'),
    join(env.ProgramFiles ?? join(home.split(sep)[0] ?? 'C:', 'Program Files'), 'Microsoft VS Code', 'Code.exe'),
    '/usr/share/code/code', '/usr/bin/code', '/snap/bin/code', '/opt/VSCode/code', '/var/lib/flatpak/exports/bin/com.visualstudio.code',
    fromPath,
    ...vscodeInstallDirs().map((dir) => join(dir, 'Code.exe')),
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
// The disposable workspace is git-ignored; on a fresh clone / VM / CI the README the suites open
// does not exist yet — seed it (the probe normally writes the same file).
const readme = join(workspace, 'README.md')
if (!existsSync(readme)) writeFileSync(readme, '# acp-probe workspace\nDisposable workspace for the ACP probe. Safe to delete.\n')

// `--installed`: verify the packaged VSIX instead of the development tree. The VSIX is unpacked and its
// `extension/` folder is loaded verbatim (exactly the files `code --install-extension` deploys), with
// zh-cn so the Chinese host strings are exercised on the real machine and real ~/.dsh.
// Pre-seed the throwaway user-data-dir: a dedicated IDE MCP port so the test window never collides
// with the user's own running VS Code (which may hold the preferred 47321), and English UI.
mkdirSync(join(tmp, 'user-data', 'User'), { recursive: true })
writeFileSync(join(tmp, 'user-data', 'User', 'settings.json'), JSON.stringify({ 'dshAcp.ideMcpPort': 47399, 'dshAcp.uiLanguage': 'en' }, null, 2))

const installed = process.argv.includes('--installed')
let vsix = null
let vsixExtensionDir = null
if (installed) {
  const candidates = readdirSync(root).filter((f) => f.endsWith('.vsix')).map((f) => join(root, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  vsix = candidates[0]
  if (!vsix) { console.error('[smoke] --installed needs a .vsix in the repo root (run npm run package)'); process.exit(2) }
  vsixExtensionDir = join(tmp, 'vsix', 'extension')
  mkdirSync(join(tmp, 'vsix'), { recursive: true })
  // A .vsix is a zip: `unzip` on macOS/Linux, bsdtar (ships with Windows 10+) on Windows.
  if (process.platform === 'win32') execFileSync('tar', ['-xf', vsix, '-C', join(tmp, 'vsix')])
  else execFileSync('unzip', ['-q', vsix, '-d', join(tmp, 'vsix')])
  if (!existsSync(join(vsixExtensionDir, 'package.json'))) { console.error('[smoke] unpacked VSIX has no extension/package.json'); process.exit(2) }
  console.log(`[smoke] verifying the packaged bits of ${basename(vsix)} (${vsixExtensionDir.replace(tmp, '<tmp>')})`)
}

const args = [
  '--new-window',
  '--locale=en', // deterministic: the dev suite asserts English strings; the installed run switches zh-CN via dshAcp.uiLanguage
  '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust',
  `--user-data-dir=${join(tmp, 'user-data')}`,
  `--extensions-dir=${join(tmp, 'extensions')}`,
  '--extensionDevelopmentPath=' + (installed ? vsixExtensionDir : root),
  '--extensionTestsPath=' + join(root, 'test', 'extension', 'suite.mjs'),
  workspace,
]

/**
 * One VS Code launch. `phase` selects the suite branch (undefined = the full smoke). Resolves with
 * `{ ok, code, report, seconds }`; the caller decides the process exit code.
 */
function launch({ phase, resultPath, label = 'smoke' }) {
  const started = Date.now()
  const env = { ...process.env, DSH_SMOKE_RESULT: resultPath }
  if (phase) env.DSH_SMOKE_PHASE = phase; else delete env.DSH_SMOKE_PHASE
  if (installed) env.DSH_SMOKE_INSTALLED = '1'; else delete env.DSH_SMOKE_INSTALLED
  delete env.ELECTRON_RUN_AS_NODE // a truthy value makes Electron run as plain Node instead of VS Code
  const phaseArgs = phase ? ['--disable-restore-windows', '--skip-welcome'] : []
  const child = spawn(executable, [...args, ...phaseArgs], { stdio: ['ignore', 'pipe', 'pipe'], env })
  let tail = ''
  const tee = (d, out) => { tail = (tail + d.toString()).slice(-8_000); out.write(d) }
  child.stdout.on('data', (d) => tee(d, process.stdout))
  child.stderr.on('data', (d) => tee(d, process.stderr))
  const timer = setTimeout(() => {
    console.error(`[${label}] global timeout (10 min) → killing VS Code`)
    // Windows: take the whole tree (main + renderer + extension host), not only the launcher process.
    if (process.platform === 'win32' && child.pid) { try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* already gone */ } }
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }, 10 * 60_000)
  return new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      const seconds = Number(((Date.now() - started) / 1000).toFixed(1))
      let report = null
      if (existsSync(resultPath)) { try { report = JSON.parse(readFileSync(resultPath, 'utf8')) } catch (e) { console.error(`[${label}] result.json unreadable:`, e.message) } }
      console.log(`\n[${label}] VS Code exited code=${code} signal=${signal ?? '-'} after ${seconds}s`)
      if (report) {
        console.log(`[${label}] steps: ${report.steps.filter((s) => s.ok).length}/${report.steps.length} ok`)
        for (const s of report.steps) console.log(`  ${s.ok ? '✅' : '❌'} ${s.name} (${s.ms}ms)${s.ok && s.detail ? ' ' + JSON.stringify(s.detail).slice(0, 220) : ''}`)
        if (!report.ok) { console.error(`[${label}] error:\n` + report.error); console.error(`[${label}] last log lines:\n` + (report.logLines ?? []).slice(-25).join('\n')) }
      } else {
        console.error(`[${label}] no result.json written; VS Code tail:\n` + tail.slice(-3_000))
      }
      resolve({ ok: code === 0 && report?.ok === true, code, report, seconds })
    })
  })
}

async function main() {
  const reload = process.argv.includes('--reload')
  // `--nocred`: the credential-free phase for machines without model keys (VMs, CI, Windows/Linux).
  const nocred = process.argv.includes('--nocred')
  const runs = installed
    ? [{ phase: 'installed', resultPath, label: 'installed' }]
    : nocred
      ? [{ phase: 'nocred', resultPath, label: 'nocred' }]
    : reload
      ? [{ phase: 'setup', resultPath: join(tmp, 'setup.json'), label: 'reload:setup' }, { phase: 'verify', resultPath: join(tmp, 'verify.json'), label: 'reload:verify' }]
      : [{ phase: undefined, resultPath, label: 'smoke' }]
  if (reload) console.log('[reload] two VS Code launches share one user-data-dir: setup (leave two sessions open) → verify (cold restore + resume)')
  const results = []
  for (const run of runs) {
    if (run.phase === 'verify') process.env.DSH_SMOKE_SETUP_RESULT = join(tmp, 'setup.json') // the durable truth the previous launch left
    results.push({ ...run, ...(await launch(run)) })
  }
  if (process.env.DSH_SMOKE_KEEP_TMP) console.log(`[smoke] artifacts kept in ${tmp}`)
  else rmSync(tmp, { recursive: true, force: true })
  const ok = results.every((r) => r.ok)
  const summary = results.map((r) => `${r.label} ${r.report ? `${r.report.steps.filter((s) => s.ok).length}/${r.report.steps.length}` : 'n/a'} exit=${r.code}`).join(' · ')
  console.log(`[Smoke] cmd=node scripts/test-extension.mjs${installed ? ' --installed' : ''}${reload ? ' --reload' : ''}${nocred ? ' --nocred' : ''} exit=${ok ? 0 : 1}；${summary}`)
  process.exit(ok ? 0 : 1)
}

main().catch((error) => { console.error('[smoke] launcher failed:', error); process.exit(2) })
