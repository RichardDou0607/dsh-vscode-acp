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
 * Directory name DSH uses for a workspace cwd — a faithful port of `projectKey()` in
 * `@deepseek-ai/dsh-session-persistence-jsonl` (format.ts), verified against real directories on macOS
 * and on Windows (DSH 0.4.0-rc.2): `/`, `\` and `:` are separators that become `-`, a run of separators
 * collapses into one (`D:\插件工厂` → `D-~63D2…`), every other character outside [A-Za-z0-9._-]
 * (including `~`) becomes `~XXXX` (UTF-16 unit, upper-case hex), leading `-` are dropped, and the whole
 * is wrapped in `--…--` and capped at 251 characters. On Windows the runtime keys the directory on its
 * own `process.cwd()`, whose drive letter is upper-case, while VS Code's `uri.fsPath` spells it
 * lower-case — so a lower-case drive letter is folded to upper-case here.
 */
export function encodeCwd(cwd) {
  let src = String(cwd ?? '')
  if (/^[a-z]:/.test(src)) src = src[0].toUpperCase() + src.slice(1)
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < src.length; i++) {
    const code = src.charCodeAt(i)
    const ch = src[i]
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /[A-Za-z0-9._-]/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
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
