/**
 * Context attachments (PLAN D-11): the active file, the selection and every file picked through
 * "添加文件…" ride along with the prompt as XML text blocks, exactly like Claude Code's
 * `ide_opened_file` / `ide_selection`. The selected text is always inlined; a file's content is
 * inlined too when the host decided it is small enough (`content`), otherwise only its path is
 * sent and the agent reads it itself. Picked files repeat the active file's block format (no
 * `line`), skip a path the active file already covers, and keep their picking order.
 */
export function buildPromptText(text, { openFile = null, selection = null, extraFiles = [], attachOpenFile = true, attachSelection = true } = {}) {
  const parts = [String(text ?? '').trim()]
  if (attachSelection && selection) {
    const attrs = `<ide_selection path="${selection.path}" startLine="${selection.startLine}" endLine="${selection.endLine}" startColumn="${selection.startColumn}"`
    parts.push(selection.text ? `${attrs}>\n${selection.text}\n</ide_selection>` : `${attrs} />`)
  }
  if (attachOpenFile && openFile) {
    const attrs = `<ide_opened_file path="${openFile.path}"${openFile.line ? ` line="${openFile.line}"` : ''}`
    parts.push(openFile.content ? `${attrs}>\n${openFile.content}\n</ide_opened_file>` : `${attrs} />`)
  }
  const covered = new Set([attachOpenFile && openFile ? openFile.path : null])
  for (const file of Array.isArray(extraFiles) ? extraFiles : []) {
    if (!file?.path || covered.has(file.path)) continue
    covered.add(file.path)
    parts.push(file.content ? `<ide_opened_file path="${file.path}">\n${file.content}\n</ide_opened_file>` : `<ide_opened_file path="${file.path}" />`)
  }
  return parts.join('\n\n')
}
