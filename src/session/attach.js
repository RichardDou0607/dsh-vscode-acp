/**
 * Context attachments (PLAN D-11): the active file and selection ride along with every prompt
 * as XML text blocks, exactly like Claude Code's `ide_opened_file` / `ide_selection`. The selected
 * text is always inlined; the open file's content is inlined too when the host decided it is small
 * enough (`openFile.content`), otherwise only its path is sent and the agent reads it itself.
 */
export function buildPromptText(text, { openFile = null, selection = null, attachOpenFile = true, attachSelection = true } = {}) {
  const parts = [String(text ?? '').trim()]
  if (attachSelection && selection) {
    const attrs = `<ide_selection path="${selection.path}" startLine="${selection.startLine}" endLine="${selection.endLine}" startColumn="${selection.startColumn}"`
    parts.push(selection.text ? `${attrs}>\n${selection.text}\n</ide_selection>` : `${attrs} />`)
  }
  if (attachOpenFile && openFile) {
    const attrs = `<ide_opened_file path="${openFile.path}"${openFile.line ? ` line="${openFile.line}"` : ''}`
    parts.push(openFile.content ? `${attrs}>\n${openFile.content}\n</ide_opened_file>` : `${attrs} />`)
  }
  return parts.join('\n\n')
}
