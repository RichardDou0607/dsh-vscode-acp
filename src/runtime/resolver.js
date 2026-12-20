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
import { join, delimiter } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_PIN = '0.3.0-rc.4'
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

/** Locations of the desktop app's bundled CLI launcher (699-byte sh shim on macOS). */
export function desktopCliPath(platform = process.platform, home = homedir()) {
  if (platform === 'darwin') return '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  if (platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Programs', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
  if (platform === 'linux') return '/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh'
  return null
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

/** Find an executable named `name` (or `name.cmd` on Windows) on PATH. Returns the full path or null. */
export async function which(name, { platform = process.platform, env = process.env } = {}) {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean)
  const candidates = platform === 'win32' ? [name, `${name}.cmd`, `${name}.exe`, `${name}.bat`] : [name]
  for (const dir of dirs) for (const c of candidates) {
    const p = join(dir, c)
    if (await fileExists(p) && (platform === 'win32' || await isExecutable(p))) return p
  }
  return null
}

async function runVersion(cmd, args, env, timeoutMs = PROBE_TIMEOUT_MS) {
  const { stdout } = await execFileAsync(cmd, [...args, '--version'], { encoding: 'utf8', env, timeout: timeoutMs, windowsHide: true })
  return stdout
}

/**
 * @param {{ command?: string, pinVersion?: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string }} options
 * @param {{ exists?: (p: string) => Promise<boolean>, which?: typeof which, runVersion?: typeof runVersion }} deps
 */
export async function resolveRuntime(options = {}, deps = {}) {
  const { command = '', pinVersion = DEFAULT_PIN, platform = process.platform, env = process.env, home = homedir() } = options
  const exists = deps.exists ?? fileExists
  const findInPath = deps.which ?? which
  const version = deps.runVersion ?? runVersion
  const attempts = []
  const setting = command.trim() ? await splitSettingCommand(command, exists) : null

  const probe = async (source, candidate, cmd, args, timeoutMs = PROBE_TIMEOUT_MS) => {
    try {
      const out = await version(cmd, args, env, timeoutMs)
      const parsed = parseVersion(out)
      if (!parsed) { attempts.push({ source, candidate, ok: false, reason: `unparseable --version: ${out.trim().slice(0, 60)}` }); return null }
      return { command: { kind: source === 'npx' ? 'npx' : 'file', path: cmd, args }, source, version: parsed.raw, attempts }
    } catch (error) {
      attempts.push({ source, candidate, ok: false, reason: error.code === 'ENOENT' ? 'not found' : (error.killed ? `timeout (${timeoutMs / 1000}s)` : (error.message ?? String(error)).split('\n')[0]) })
      return null
    }
  }

  // Candidates are evaluated lazily, in priority order, so `attempts` reads as the actual try order.
  const desktop = desktopCliPath(platform, home)
  const npxCmd = platform === 'win32' ? 'npx.cmd' : 'npx'
  const steps = [
    ...(setting ? [{ source: 'setting', candidate: command.trim(), cmd: setting.path, args: setting.args, timeoutMs: isNpxCommand(setting.path) ? NPX_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS }] : []),
    { source: 'path', candidate: 'dsh (PATH)', resolve: async () => { const p = await findInPath('dsh', { platform, env }); return p ? { cmd: p, args: [] } : null } },
    ...(desktop ? [{ source: 'desktop', candidate: desktop, resolve: async () => (await exists(desktop)) ? { cmd: desktop, args: [] } : null }] : []),
    // npx may download the package, so it is strictly the last resort; it is "always present".
    { source: 'npx', candidate: `npx @deepseek-ai/dsh@${pinVersion}`, timeoutMs: NPX_PROBE_TIMEOUT_MS, resolve: async () => ({ cmd: npxCmd, args: ['--yes', `@deepseek-ai/dsh@${pinVersion}`] }) },
  ]

  for (const step of steps) {
    const located = step.cmd ? { cmd: step.cmd, args: step.args } : await step.resolve()
    if (!located) { attempts.push({ source: step.source, candidate: step.candidate, ok: false, reason: 'not found' }); continue }
    const hit = await probe(step.source, step.candidate, located.cmd, located.args, step.timeoutMs ?? PROBE_TIMEOUT_MS)
    if (hit) return hit
  }
  return { command: null, source: null, version: null, attempts }
}
