/**
 * Context attachments (PLAN D-11): the active file and selection ride along with every prompt
 * as XML text blocks, exactly like Claude Code's `ide_opened_file` / `ide_selection`. The agent
 * reads the file itself; only the selected text is inlined.
 */
export function buildPromptText(text, { openFile = null, selection = null, attachOpenFile = true, attachSelection = true } = {}) {
  const parts = [String(text ?? '').trim()]
  if (attachSelection && selection) {
    const attrs = `<ide_selection path="${selection.path}" startLine="${selection.startLine}" endLine="${selection.endLine}" startColumn="${selection.startColumn}"`
    parts.push(selection.text ? `${attrs}>\n${selection.text}\n</ide_selection>` : `${attrs} />`)
  }
  if (attachOpenFile && openFile) parts.push(`<ide_opened_file path="${openFile.path}"${openFile.line ? ` line="${openFile.line}"` : ''} />`)
  return parts.join('\n\n')
}
