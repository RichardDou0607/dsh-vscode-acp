/**
 * DSH's persisted-session store: `~/.dsh/sessions/<encoded cwd>/<sessionId>/` (one directory per
 * session, JSONL log + attachments). ACP has no delete method — `session/close` only flushes and
 * disposes — so "delete a session" means closing it and removing that directory.
 */
import { existsSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** DSH's DSH_HOME (defaults to ~/.dsh). */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * Directory name DSH uses for a workspace cwd: path separators become `-`, the whole is wrapped in
 * `--…--`, and every character outside [A-Za-z0-9._-] (including `~`) becomes `~XXXX` (UTF-16 unit,
 * upper-case hex). Verified against real directories on this machine (POSIX). Windows cwd values
 * use `\`, so they are normalised to `/` first; the exact DSH-side Windows rule is still unverified
 * (a wrong guess only affects "delete session", which then leaves the files in place).
 */
export function encodeCwd(cwd) {
  const units = String(cwd ?? '').replace(/\\/g, '/').split('/').filter(Boolean).join('-')
  let out = '--'
  for (let i = 0; i < units.length; i++) {
    const code = units.charCodeAt(i)
    const ch = units[i]
    out += (code < 128 && /[A-Za-z0-9._-]/.test(ch)) ? ch : `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return `${out}--`
}

export function sessionDir(cwd, sessionId, home = dshHome()) {
  return join(home, 'sessions', encodeCwd(cwd), sessionId)
}

/** Remove a persisted session. Returns true when something was deleted. */
export function deletePersistedSession({ cwd, sessionId, home } = {}) {
  if (!cwd || !sessionId) return false
  const dir = sessionDir(cwd, sessionId, home)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  return true
}
