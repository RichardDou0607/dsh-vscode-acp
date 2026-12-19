/**
 * Regex "markdown-ish" rendering helpers: fenced code blocks, inline code, bold,
 * links and `path/to/file.ts:12` references. Deliberately NOT a markdown parser —
 * the goal is readable assistant output with clickable file paths in ~90 lines.
 * Pure functions (no Preact) so Message.jsx only maps tokens to vnodes.
 */

/** Extensions that make a bare `name.ext` (no directory) look like a file and not prose. */
const FILE_EXT = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'json', 'jsonc', 'md', 'mdx', 'css', 'scss', 'less', 'html', 'htm', 'vue', 'svelte',
  'py', 'rs', 'go', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'cs', 'rb', 'php', 'sql', 'sh', 'bash', 'zsh', 'ps1',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'xml', 'lock', 'svg', 'txt', 'log', 'env',
])

const INLINE_RE = new RegExp(
  [
    '\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)', // 1: [text](url)
    '(https?:\\/\\/[^\\s<>()"\'`]+)', // 2: bare url
    '`([^`\\n]+)`', // 3: inline code
    '\\*\\*([^*\\n]+)\\*\\*', // 4: bold (contents are tokenized again)
    '((?:[\\w@.-]+\\/)*[\\w@.-]+\\.[A-Za-z][A-Za-z0-9]{1,7}(?::\\d+(?::\\d+)?)?)', // 5: path[:line[:col]]
  ].join('|'),
  'g',
)

/**
 * Split an assistant message into display blocks.
 * @returns {{ type: 'text', text: string } | { type: 'code', lang: string, code: string, open?: boolean }[]}
 *   `open` marks an unterminated fence (the message is still streaming).
 */
export function splitBlocks(text) {
  const blocks = []
  let rest = text ?? ''
  while (rest) {
    const start = rest.indexOf('```')
    if (start === -1) {
      blocks.push({ type: 'text', text: rest })
      break
    }
    if (start > 0) blocks.push({ type: 'text', text: rest.slice(0, start) })
    const after = rest.slice(start + 3)
    const nl = after.indexOf('\n')
    const lang = (nl === -1 ? after : after.slice(0, nl)).trim()
    const body = nl === -1 ? '' : after.slice(nl + 1)
    const end = body.indexOf('```')
    if (end === -1) {
      blocks.push({ type: 'code', lang, code: body, open: true })
      break
    }
    blocks.push({ type: 'code', lang, code: body.slice(0, end).replace(/\n$/, '') })
    rest = body.slice(end + 3)
  }
  // Fences already carry their own margins: drop the blank lines that only separated them.
  return blocks
    .map((block, i) => {
      if (block.type !== 'text') return block
      let { text: t } = block
      if (blocks[i - 1]?.type === 'code') t = t.replace(/^\n+/, '')
      if (blocks[i + 1]?.type === 'code') t = t.replace(/\n+$/, '')
      return { type: 'text', text: t }
    })
    .filter((block) => block.type !== 'text' || block.text !== '')
}

/**
 * Tokenize a non-fenced text block.
 * @returns {{ type: 'text', text } | { type: 'code', text } | { type: 'bold', children } |
 *           { type: 'link', text, href } | { type: 'path', raw, path, line, column }[]}
 */
export function tokenizeInline(text) {
  const out = []
  const src = text ?? ''
  let last = 0
  for (const m of src.matchAll(INLINE_RE)) {
    if (m.index > last) out.push({ type: 'text', text: src.slice(last, m.index) })
    const [, linkText, linkUrl, url, code, bold, path] = m
    if (linkUrl) out.push({ type: 'link', text: linkText, href: linkUrl })
    else if (url) out.push({ type: 'link', text: url, href: url })
    else if (code) out.push({ type: 'code', text: code })
    else if (bold) out.push({ type: 'bold', children: tokenizeInline(bold) })
    else {
      const ref = parsePathRef(path)
      out.push(isLikelyFile(ref.path) ? { type: 'path', raw: path, ...ref } : { type: 'text', text: path })
    }
    last = m.index + m[0].length
  }
  if (last < src.length) out.push({ type: 'text', text: src.slice(last) })
  return out
}

/** `src/a.ts:12:5` → `{ path: 'src/a.ts', line: 12, column: 5 }` (line/column null when absent). */
export function parsePathRef(raw) {
  const m = /^(.*?)(?::(\d+)(?::(\d+))?)?$/.exec(raw)
  return { path: m[1], line: m[2] ? Number(m[2]) : null, column: m[3] ? Number(m[3]) : null }
}

/**
 * Heuristic against linkifying prose: anything with a directory part is a path;
 * a bare `name.ext` needs a code/config extension (so `e.g.`, `1.2.3`, `v0.3.0` stay text).
 */
function isLikelyFile(path) {
  if (path.includes('/') || path.startsWith('.')) return true
  const dot = path.lastIndexOf('.')
  return dot > 0 && FILE_EXT.has(path.slice(dot + 1).toLowerCase())
}
