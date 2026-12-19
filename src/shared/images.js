/**
 * Prompt images — the one place that knows what an ACP `image` block may contain. Imported by
 * BOTH sides: the webview validates a picked/pasted file before it becomes a chip (instant
 * feedback), the controller validates again before anything reaches the runtime (the webview is
 * untrusted input like any other postMessage). Pure: no DOM, no vscode, no node.
 *
 * The runtime's own limits (dsh-attachment-local defaults: 50 MB per image, 20 per message,
 * 200 MB aggregate) are far above these; the binding constraint here is base64 through
 * `postMessage`, so the UI stays honest about what it will actually carry.
 */
export const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
/** Decoded bytes per image the composer accepts. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024
/** Images per message (matches the runtime's default `maxImagesPerMessage`). */
export const IMAGE_MAX_COUNT = 20

const isBase64Char = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47 // A-Z a-z 0-9 + /

/**
 * Structural canonical-base64 check: length % 4 === 0, alphabet only, `=` padding (≤ 2) at the very end.
 * A linear scan on purpose — the runtime's `(?:[…]{4})*` regex overflows V8's backtracking stack on a
 * multi-megabyte image (reproduced in test/unit/images.test.mjs). Zero trailing bits are left to the
 * runtime's round-trip check; every encoder that feeds this (FileReader, the host's own copies) is canonical.
 */
export function isCanonicalBase64(s) {
  const n = s.length
  if (n === 0 || n % 4 !== 0) return false
  let pad = 0
  if (s.charCodeAt(n - 1) === 61) { pad++; if (s.charCodeAt(n - 2) === 61) pad++ }
  for (let i = 0; i < n - pad; i++) if (!isBase64Char(s.charCodeAt(i))) return false
  return true
}

/**
 * Validate a list of `{ name, mimeType, data }` candidates (already base64, no data: prefix).
 * Returns `{ ok: true, images }` with normalized copies, or `{ ok: false, reason, index, name }`.
 * `reason` ∈ 'empty' | 'type' | 'data' | 'too-large' | 'too-many'.
 */
export function validateImages(images) {
  const list = Array.isArray(images) ? images : []
  if (!list.length) return { ok: false, reason: 'empty', index: -1, name: '' }
  if (list.length > IMAGE_MAX_COUNT) return { ok: false, reason: 'too-many', index: IMAGE_MAX_COUNT, name: list[IMAGE_MAX_COUNT]?.name ?? '' }
  const out = []
  for (let index = 0; index < list.length; index++) {
    const raw = list[index] ?? {}
    const name = String(raw.name ?? `image-${index + 1}`).slice(0, 120)
    const mimeType = String(raw.mimeType ?? '').toLowerCase()
    const data = typeof raw.data === 'string' ? raw.data : ''
    if (!IMAGE_MEDIA_TYPES.includes(mimeType)) return { ok: false, reason: 'type', index, name }
    if (!data || !isCanonicalBase64(data)) return { ok: false, reason: 'data', index, name }
    // base64: 4 chars ↔ 3 bytes; padding is part of `data`.
    const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
    if (bytes > IMAGE_MAX_BYTES) return { ok: false, reason: 'too-large', index, name }
    out.push({ name, mimeType, data })
  }
  return { ok: true, images: out }
}

/**
 * ACP `session/prompt` blocks for one turn: images first (wire order is preserved by the
 * runtime), then the text — omitted when empty, which is legal for an image-only message.
 */
export function buildPromptBlocks(text, images = []) {
  const blocks = images.map((i) => ({ type: 'image', mimeType: i.mimeType, data: i.data }))
  const body = String(text ?? '').trim()
  if (body) blocks.push({ type: 'text', text: body })
  return blocks
}
