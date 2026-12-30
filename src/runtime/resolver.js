/**
 * RuntimeResolver — locate `dsh` (PLAN D-2) and read its version (D-3 negotiation input).
 *
 * Priority: setting → PATH → desktop app's bundled CLI → `npx --yes @deepseek-ai/dsh@<pin>`.
 * The setting may be a bare path or a command line (`npx --yes @deepseek-ai/dsh@x`, `"/opt/DeepSeek
 * Harness/…/dsh" --profile acp`): it is split quote-aware, and a single token that is not a file
 * while the whole string is (an unquoted path with spaces) stays one path.
 * Never installs or upgrades anything. Every candidate is recorded in `attempts` so the
 * first-run banner can explain what was tried.
 */
import { access, constants as promisesConstants } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join, delimiter, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** Newest DSH the ACP contract regression was run against (Windows, 2026-12-30); also the "verified against" banner. */
export const DEFAULT_PIN = '0.4.0-rc.2'
/** `npx --yes pkg@ver --version` downloads the package on first use: give that probe room. */
export const NPX_PROBE_TIMEOUT_MS = 120_000
const PROBE_TIMEOUT_MS = 15_000
/** `npx`, `npx.cmd`, or a path ending in either — those probes may download a package first. */
const isNpxCommand = (cmd) => /(?:^|[\\/])npx(?:\.cmd)?$/i.test(String(cmd ?? ''))

/**
 * Split a command line into `[executable, ...args]`, honouring double/single quotes and backslash
 * escapes. Windows paths with spaces must be quoted; POSIX paths may also be pasted unquoted (see
 * `splitSettingCommand`).
 */
export function splitCommandLine(input) {
  const src = String(input ?? '').trim()
  const out = []
  let token = ''
  let quote = null
  let started = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quote) {
      // Inside double quotes only \" and \\ are escapes; other backslashes are literal (Windows paths).
      if (ch === '\\' && quote === '"' && (src[i + 1] === '"' || src[i + 1] === '\\')) { token += src[++i]; continue }
      if (ch === quote) { quote = null; continue }
      token += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue }
    if (/\s/.test(ch)) {
      if (started || token) { out.push(token); token = ''; started = false }
      continue
    }
    token += ch
    started = true
  }
  if (started || token) out.push(token)
  return out
}

/**
 * `dshAcp.command` → `{ path, args }`. A lone first token that does not exist while the whole string
 * does is an unquoted path with spaces (`/opt/DeepSeek Harness/…/dsh`), so the whole string is the path.
 */
export async function splitSettingCommand(command, exists = fileExists) {
  const parts = splitCommandLine(command)
  if (parts.length <= 1) return { path: parts[0] ?? '', args: [] }
  if (!(await exists(parts[0])) && (await exists(String(command).trim()))) return { path: String(command).trim(), args: [] }
  return { path: parts[0], args: parts.slice(1) }
}

/** Relative path of the bundled CLI launcher inside a desktop install. macOS is joined literally (path.join would use the running platform's separators and lowercase `Resources`). */
const DESKTOP_CLI_REL_WIN = join('resources', 'runtime', 'cli', 'bin')
const DESKTOP_CLI_REL_POSIX = '/Contents/Resources/runtime/cli/bin/dsh'

/**
 * Locations of the desktop app's bundled CLI launcher, in probe order.
 * macOS / Linux: one known location. Windows: the per-user NSIS default (both spellings electron-builder
 * has used), then the per-machine ones; an install into a custom directory (the installer's
 * "InstallLocation" in the Uninstall registry key) is discovered by {@link desktopInstallDirs} instead.
 * @param {NodeJS.Platform} [platform]
 * @param {string} [home]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]} absolute launcher paths; empty when the platform has no known location
 */
export function desktopCliCandidates(platform = process.platform, home = homedir(), env = process.env) {
  if (platform === 'darwin') return ['/Applications/DeepSeek Harness.app' + DESKTOP_CLI_REL_POSIX]
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    const systemDrive = home.split(sep)[0] ?? 'C:'
    const roots = [
      join(local, 'Programs', 'deepseek-harness'),
      join(local, 'Programs', 'DeepSeek Harness'),
      join(env.ProgramFiles ?? join(systemDrive, 'Program Files'), 'DeepSeek Harness'),
      join(env['ProgramFiles(x86)'] ?? join(systemDrive, 'Program Files (x86)'), 'DeepSeek Harness'),
    ]
    return [...new Set(roots)].map((root) => join(root, DESKTOP_CLI_REL_WIN, 'dsh.cmd'))
  }
  if (platform === 'linux') return ['/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh']
  return []
}

/** Locations of the desktop app's bundled CLI launcher (699-byte sh shim on macOS). First known candidate, or null. */
export function desktopCliPath(platform = process.platform, home = homedir(), env = process.env) {
  return desktopCliCandidates(platform, home, env)[0] ?? null
}

/** Uninstall registry roots the NSIS installer (per-user HKCU, per-machine HKLM) writes to. */
const UNINSTALL_ROOTS = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
]
const DISPLAY_NAME = /DeepSeek Harness/i

/**
 * Parse `reg query <root> /s /d /f "DeepSeek Harness"` output into the keys whose DisplayName matches.
 * @param {string} output
 * @returns {string[]} full key paths (e.g. `HKEY_CURRENT_USER\…\Uninstall\{guid}`)
 */
export function parseUninstallSearch(output) {
  const keys = []
  let current = null
  for (const raw of String(output ?? '').split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (/^HKEY_/i.test(line)) { current = line; continue }
    if (current !== null && /^\s*DisplayName\s+REG_\w+\s+(.*)$/i.test(line) && DISPLAY_NAME.test(line)) { keys.push(current); current = null }
  }
  return keys
}

/**
 * Install directory of one uninstall entry: `InstallLocation` (preferred) or the folder of `DisplayIcon`
 * (`<dir>\DeepSeek Harness.exe,0`).
 * @param {string} installLocation `reg query <key> /v InstallLocation` output ("" when absent)
 * @param {string} displayIcon `reg query <key> /v DisplayIcon` output ("" when absent)
 * @returns {string|null}
 */
export function parseInstallDir(installLocation, displayIcon) {
  const pick = (text) => {
    const m = /^\s*(?:InstallLocation|DisplayIcon)\s+REG_\w+\s+(.+?)\s*$/im.exec(String(text ?? ''))
    return m ? m[1] : null
  }
  const location = pick(installLocation)
  if (location) return location
  const icon = pick(displayIcon)
  if (!icon) return null
  return icon.replace(/,\s*-?\d+\s*$/, '').replace(/[\\/][^\\/]+$/, '')
}

/**
 * Windows only: install directories of every "DeepSeek Harness" uninstall entry — the directory the
 * installer was pointed at, which may be anywhere (e.g. `D:\DeepSeek Harness`). Other platforms: [].
 * @param {{ platform?: NodeJS.Platform, execFile?: typeof execFile }} [options]
 * @returns {Promise<string[]>}
 */
export async function desktopInstallDirs({ platform = process.platform, execFile: run = execFile } = {}) {
  if (platform !== 'win32') return []
  const run_ = promisify(run)
  const reg = (args) => run_('reg', args, { encoding: 'utf8', windowsHide: true, timeout: 8_000 }).then((r) => r.stdout, () => '')
  const dirs = []
  for (const root of UNINSTALL_ROOTS) {
    for (const key of parseUninstallSearch(await reg(['query', root, '/s', '/d', '/f', 'DeepSeek Harness']))) {
      const location = await reg(['query', key, '/v', 'InstallLocation'])
      const icon = location.trim() ? '' : await reg(['query', key, '/v', 'DisplayIcon'])
      const dir = parseInstallDir(location, icon)
      if (dir && !dirs.includes(dir)) dirs.push(dir)
    }
  }
  return dirs
}

/** Parse the first semver-looking token out of `--version` output. */
export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(text ?? '')
  if (!m) return null
  return { raw: m[0], major: +m[1], minor: +m[2], patch: +m[3], prerelease: m[4] ?? null }
}

/** Compare two parsed versions: negative when a < b, 0 when equal, positive when a > b. Prerelease sorts below release. */
export function compareVersions(a, b) {
  for (const k of ['major', 'minor', 'patch']) if (a[k] !== b[k]) return a[k] - b[k]
  if (a.prerelease === b.prerelease) return 0
  if (!a.prerelease) return 1
  if (!b.prerelease) return -1
  return a.prerelease < b.prerelease ? -1 : 1
}

async function fileExists(path) {
  try { await access(path, promisesConstants.F_OK); return true } catch { return false }
}

async function isExecutable(path) {
  try { await access(path, promisesConstants.X_OK); return true } catch { return false }
}

/** PATH separator of a platform (the `platform` option may differ from the running one, e.g. in tests). */
const pathDelimiter = (platform) => (platform === 'win32' ? ';' : delimiter)

/** Find an executable named `name` (or `name.cmd` on Windows) on PATH. Returns the full path or null. */
export async function which(name, { platform = process.platform, env = process.env } = {}) {
  const dirs = (env.PATH ?? '').split(pathDelimiter(platform)).filter(Boolean)
  const candidates = platform === 'win32' ? [name, `${name}.cmd`, `${name}.exe`, `${name}.bat`] : [name]
  for (const dir of dirs) for (const c of candidates) {
    const p = join(dir, c)
    if (await fileExists(p) && (platform === 'win32' || await isExecutable(p))) return p
  }
  return null
}

/** Quote one token for `cmd.exe`: a path with spaces is wrapped in double quotes; a clean or already quoted token stays. */
const quoteForCmd = (token) => (/^\s*".*"\s*$/.test(token) || !/\s/.test(token)) ? token : `"${token}"`

/**
 * How to run `cmd args… --version` on a platform. On Windows a `.cmd`/`.bat` cannot be exec'd directly
 * (Node refuses with EINVAL since the CVE-2024-27980 fix): it runs through the shell with the path quoted,
 * because `shell: true` joins the command line verbatim and `D:\DeepSeek Harness\…\dsh.cmd` has a space.
 * @param {string} cmd
 * @param {string[]} args
 * @param {NodeJS.Platform} [platform]
 * @returns {{ file: string, args: string[], shell: boolean }}
 */
export function versionCommand(cmd, args, platform = process.platform) {
  // Same single-command-line shape as shellCommand(): one quoted `file`, no `args` (DEP0190).
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(String(cmd ?? ''))) return { file: [quoteForCmd(cmd), ...args.map(quoteForCmd)].join(' '), args: [], shell: true }
  return { file: cmd, args, shell: false }
}

async function runVersion(cmd, args, env, timeoutMs = PROBE_TIMEOUT_MS, platform = process.platform) {
  const { file, args: argv, shell } = versionCommand(cmd, [...args, '--version'], platform)
  const { stdout } = await execFileAsync(file, argv, { encoding: 'utf8', env, timeout: timeoutMs, windowsHide: true, ...(shell ? { shell: true } : {}) })
  return stdout
}

/**
 * @param {{ command?: string, pinVersion?: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string }} options
 * @param {{ exists?: (p: string) => Promise<boolean>, which?: typeof which, runVersion?: typeof runVersion, installDirs?: typeof desktopInstallDirs }} deps
 */
export async function resolveRuntime(options = {}, deps = {}) {
  const { command = '', pinVersion = DEFAULT_PIN, platform = process.platform, env = process.env, home = homedir() } = options
  const exists = deps.exists ?? fileExists
  const findInPath = deps.which ?? which
  const version = deps.runVersion ?? ((cmd, args, e, t) => runVersion(cmd, args, e, t, platform))
  const installDirs = deps.installDirs ?? ((o) => desktopInstallDirs({ ...o, platform }))
  const attempts = []
  const setting = command.trim() ? await splitSettingCommand(command, exists) : null

  const probe = async (source, candidate, cmd, args, timeoutMs = PROBE_TIMEOUT_MS) => {
    try {
      const out = await version(cmd, args, env, timeoutMs, platform)
      const parsed = parseVersion(out)
      if (!parsed) { attempts.push({ source, candidate, ok: false, reason: `unparseable --version: ${out.trim().slice(0, 60)}` }); return null }
      return { command: { kind: source === 'npx' ? 'npx' : 'file', path: cmd, args }, source, version: parsed.raw, attempts }
    } catch (error) {
      attempts.push({ source, candidate, ok: false, reason: error.code === 'ENOENT' ? 'not found' : (error.killed ? `timeout (${timeoutMs / 1000}s)` : (error.message ?? String(error)).split('\n')[0]) })
      return null
    }
  }

  // Candidates are evaluated lazily, in priority order, so `attempts` reads as the actual try order.
  // The desktop launcher is looked up in every known install location and, on Windows, in the
  // directories the installer recorded in the Uninstall registry (a custom install dir such as
  // `D:\DeepSeek Harness`); the first one that exists is probed.
  const desktop = desktopCliPath(platform, home, env)
  const npxCmd = platform === 'win32' ? 'npx.cmd' : 'npx'
  const steps = [
    ...(setting ? [{ source: 'setting', candidate: command.trim(), cmd: setting.path, args: setting.args, timeoutMs: isNpxCommand(setting.path) ? NPX_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS }] : []),
    { source: 'path', candidate: 'dsh (PATH)', resolve: async () => { const p = await findInPath('dsh', { platform, env }); return p ? { cmd: p, args: [] } : null } },
    ...(desktop ? [{
      source: 'desktop', candidate: desktop,
      resolve: async () => {
        for (const c of desktopCliCandidates(platform, home, env)) if (await exists(c)) return { cmd: c, args: [], candidate: c }
        for (const dir of await installDirs({ platform })) {
          const c = join(dir, DESKTOP_CLI_REL_WIN, 'dsh.cmd')
          if (await exists(c)) return { cmd: c, args: [], candidate: c }
        }
        return null
      },
    }] : []),
    // npx may download the package, so it is strictly the last resort; it is "always present".
    { source: 'npx', candidate: `npx @deepseek-ai/dsh@${pinVersion}`, timeoutMs: NPX_PROBE_TIMEOUT_MS, resolve: async () => ({ cmd: npxCmd, args: ['--yes', `@deepseek-ai/dsh@${pinVersion}`] }) },
  ]

  for (const step of steps) {
    const located = step.cmd ? { cmd: step.cmd, args: step.args } : await step.resolve()
    if (!located) { attempts.push({ source: step.source, candidate: step.candidate, ok: false, reason: 'not found' }); continue }
    const hit = await probe(step.source, located.candidate ?? step.candidate, located.cmd, located.args, step.timeoutMs ?? PROBE_TIMEOUT_MS)
    if (hit) return hit
  }
  return { command: null, source: null, version: null, attempts }
}
