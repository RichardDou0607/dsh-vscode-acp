/**
 * Picked-file attachments ("添加文件…" in the ➕ menu): limits and the text/binary sniff shared by
 * the host (which reads the file) and the tests. Pure: no DOM, no vscode, no node.
 */
/** Files per message (the composer keeps every picked file as a chip until send). */
export const FILE_MAX_COUNT = 20
/** Files up to this size are inlined into the prompt (same budget as the active-file attachment). */
export const FILE_INLINE_MAX_BYTES = 32_000

/**
 * A NUL byte in the leading window means "not text" (images, PDFs, executables…): those are
 * attached by path only, so no binary garbage ever reaches the model.
 */
export function isProbablyText(bytes) {
  const window = Math.min(bytes.length, 8192)
  for (let i = 0; i < window; i++) if (bytes[i] === 0) return false
  return true
}
