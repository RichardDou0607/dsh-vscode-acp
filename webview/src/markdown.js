/**
 * Markdown rendering, stage 1 (pure data, no Preact, no katex): turn an agent message into a tree of
 * render nodes that `Markdown.jsx` maps to vnodes.
 *
 *   fenced code  → { type: 'code', lang, code, open }        (split here so streaming fences stay "open"
 *                                                                and nothing inside a fence is touched)
 *   everything else → math is lifted out into placeholders (so `$a_i$` is never parsed as italics),
 *                     lexed by `marked` (GFM: headings, lists, task lists, tables, blockquotes, hr),
 *                     and mapped: block nodes + inline tokens. Inline `text` runs go through the
 *                     legacy linkifier (`tokenizeInline`) so file paths stay clickable.
 *
 *   block  = code | heading{depth,inline} | paragraph{inline} | list{ordered,items:[{checked,blocks}]}
 *          | table{align,header:[inline],rows:[[inline]]} | blockquote{blocks} | hr | math{tex,display:true}
 *   inline = text | code{ text } | bold{children} | em{children} | del{children} | link{text,href}
 *          | br | path{raw,path,line,column} | math{tex,display:false}
 *
 * Raw HTML in the message is rendered as text (never injected).
 */
import { lexer } from 'marked'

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

/** Math placeholders use private-use characters that `marked` leaves inside text tokens. */
const PLACEHOLDER_RE = /\uE000(\d+)\uE001/g
/**
 * `$$…$$` / `\[…\]` display math, then `$…$` / \(…\) inline math. An inline `$` must hug its content
 * (no space after the opening / before the closing delimiter), may not span lines, and a closing `$`
 * before a digit is money, not math.
 */
const MATH_RE = /(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$|(?<!\\)\\\[([\s\S]+?)\\\]|(?<!\\)\$(?!\s|\$)([^$\n]+?)(?<!\s)\$(?!\d)|(?<!\\)\\\(([^()\n]+?)\\\)/g

/**
 * Split a message into fenced code blocks and the text between them.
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

/** Lift math out of a text run. Returns the placeholder text and the lifted items in order. */
export function extractMath(text) {
  const items = []
  const replaced = String(text ?? '').replace(MATH_RE, (m, d, b, i, p) => {
    const tex = (d ?? b ?? i ?? p ?? '').trim()
    if (!tex) return m
    items.push({ tex, display: d !== undefined || b !== undefined })
    return `\uE000${items.length - 1}\uE001`
  })
  return { text: replaced, items }
}

/**
 * Tokenize a non-fenced text run: math placeholders first, then the legacy inline grammar
 * (links, inline code, bold, file paths) on the plain stretches. `math` is the list from `extractMath`.
 * @returns inline tokens (see the module doc)
 */
export function tokenizeInline(text, math = []) {
  const out = []
  const src = String(text ?? '')
  let last = 0
  for (const m of src.matchAll(PLACEHOLDER_RE)) {
    if (m.index > last) out.push(...tokenizePlain(src.slice(last, m.index), math))
    const item = math[Number(m[1])]
    if (item) out.push({ type: 'math', tex: item.tex, display: item.display })
    else out.push({ type: 'text', text: m[0] })
    last = m.index + m[0].length
  }
  if (last < src.length) out.push(...tokenizePlain(src.slice(last), math))
  return out
}

function tokenizePlain(src, math) {
  const out = []
  let last = 0
  for (const m of src.matchAll(INLINE_RE)) {
    if (m.index > last) out.push({ type: 'text', text: src.slice(last, m.index) })
    const [, linkText, linkUrl, url, code, bold, path] = m
    if (linkUrl) out.push({ type: 'link', text: linkText, href: linkUrl })
    else if (url) out.push({ type: 'link', text: url, href: url })
    else if (code) out.push({ type: 'code', text: code })
    else if (bold) out.push({ type: 'bold', children: tokenizeInline(bold, math) })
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

// ───────────────────────────── marked tokens → render nodes ─────────────────────────────

/**
 * Render a whole message to block nodes (see the module doc). Safe to call on partial output.
 * @param {string} text
 * @returns {object[]}
 */
export function renderMarkdown(text) {
  const nodes = []
  for (const block of splitBlocks(text)) {
    if (block.type === 'code') {
      nodes.push({ type: 'code', lang: block.lang, code: block.code, ...(block.open ? { open: true } : {}) })
      continue
    }
    const { text: prepared, items } = extractMath(block.text)
    for (const token of lexer(prepared)) nodes.push(...blockNodes(token, items))
  }
  return nodes
}

function blockNodes(token, math) {
  switch (token.type) {
    case 'space':
      return []
    case 'code':
      return [{ type: 'code', lang: token.lang ?? '', code: token.text ?? '' }]
    case 'heading':
      return [{ type: 'heading', depth: Math.min(6, Math.max(1, token.depth ?? 1)), inline: inlineTokens(token.tokens, math) }]
    case 'paragraph': {
      const inline = inlineTokens(token.tokens, math)
      const only = inline.length === 1 && inline[0].type === 'math' && inline[0].display
      return [only ? { type: 'math', tex: inline[0].tex, display: true } : { type: 'paragraph', inline }]
    }
    case 'text': // list-item text without a paragraph wrapper
      return [{ type: 'paragraph', inline: inlineTokens(token.tokens, math) }]
    case 'list':
      return [{ type: 'list', ordered: Boolean(token.ordered), start: token.start, items: (token.items ?? []).map((item) => ({ checked: item.task ? Boolean(item.checked) : null, blocks: (item.tokens ?? []).flatMap((t) => blockNodes(t, math)) })) }]
    case 'blockquote':
      return [{ type: 'blockquote', blocks: (token.tokens ?? []).flatMap((t) => blockNodes(t, math)) }]
    case 'table': {
      const cell = (c) => inlineTokens(c?.tokens, math)
      return [{ type: 'table', align: token.align ?? [], header: (token.header ?? []).map(cell), rows: (token.rows ?? []).map((row) => row.map(cell)) }]
    }
    case 'hr':
      return [{ type: 'hr' }]
    case 'html':
      return [{ type: 'paragraph', inline: [{ type: 'text', text: token.raw ?? token.text ?? '' }] }] // never injected
    case 'def':
    case 'escape':
    case 'checkbox': // task items render the box from the item's `checked`; the "[x] " text is dropped
      return []
    default:
      return token.raw ? [{ type: 'paragraph', inline: tokenizeInline(token.raw, math) }] : []
  }
}

/** marked inline tokens → our inline tokens (math placeholders and file paths resolved in `text` runs). */
function inlineTokens(tokens, math) {
  const out = []
  for (const token of tokens ?? []) {
    switch (token.type) {
      case 'text':
      case 'escape':
        out.push(...tokenizeInline(token.text ?? token.raw ?? '', math))
        break
      case 'codespan':
        out.push({ type: 'code', text: token.text ?? '' })
        break
      case 'strong':
        out.push({ type: 'bold', children: inlineTokens(token.tokens, math) })
        break
      case 'em':
        out.push({ type: 'em', children: inlineTokens(token.tokens, math) })
        break
      case 'del':
        out.push({ type: 'del', children: inlineTokens(token.tokens, math) })
        break
      case 'link':
      case 'image': // remote images are not fetched; the alt text stays a link
        out.push({ type: 'link', text: token.text ?? token.href ?? '', href: token.href ?? '' })
        break
      case 'br':
        out.push({ type: 'br' })
        break
      case 'checkbox':
        break // rendered from the list item's `checked`
      default:
        if (token.raw) out.push(...tokenizeInline(token.raw, math))
    }
  }
  return out
}
