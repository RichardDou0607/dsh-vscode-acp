/**
 * Make a credential file (or the `llm-deepseek` directory) of the real `~/.dsh` visible inside an isolated
 * DSH_HOME without duplicating its bytes wherever the OS allows. Used by the ACP probes (`spike/`) and the
 * extension-host smoke suite (`test/extension/`), which both derive a throwaway profile next to the real
 * credentials and remove it afterwards.
 *
 * Files: symlink (POSIX; Windows needs Developer Mode or the SeCreateSymbolicLink privilege) → hard link
 * (NTFS, same volume, no privilege) → copy. Directories: symlink → Windows junction (no privilege) →
 * recursive copy. The caller removes the isolated home afterwards; `rmSync` unlinks a junction or symlink
 * without following it, so the real `~/.dsh` is untouched.
 *
 * @param {string} src - real credential path under `~/.dsh`.
 * @param {string} dst - path inside the isolated home.
 * @returns {'symlink' | 'junction' | 'hardlink' | 'copy'}
 */
import { symlinkSync, linkSync, copyFileSync, cpSync, statSync } from 'node:fs'

export function linkCredential(src, dst) {
  const dir = statSync(src).isDirectory()
  try { symlinkSync(src, dst, dir ? 'dir' : 'file'); return 'symlink' } catch (e) { if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e }
  if (dir && process.platform === 'win32') { symlinkSync(src, dst, 'junction'); return 'junction' }
  if (!dir) {
    try { linkSync(src, dst); return 'hardlink' } catch (e) { if (e.code !== 'EXDEV' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e }
    copyFileSync(src, dst)
    return 'copy'
  }
  cpSync(src, dst, { recursive: true })
  return 'copy'
}
