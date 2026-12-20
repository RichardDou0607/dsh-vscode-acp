import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderMarkdown, splitBlocks, extractMath, tokenizeInline } from '../../webview/src/markdown.js'

const types = (nodes) => nodes.map((n) => n.type)
const text = (inline) => inline.map((t) => t.text ?? t.raw ?? t.type).join('')

test('renderMarkdown: GFM table → header cells, rows, alignment; headings, lists, task items, blockquote, hr', () => {
  const nodes = renderMarkdown([
    '## Title **b**',
    '',
    '| Name | Value | Notes |',
    '|:-----|------:|:-----:|',
    '| a | 1 | x |',
    '| `src/a.ts:3` | 2 | **y** |',
    '',
    '1. one',
    '2. two',
    '',
    '- [x] done',
    '- [ ] todo',
    '',
    '> quoted *em*',
    '',
    '---',
    '',
    'after',
  ].join('\n'))
  assert.deepEqual(types(nodes), ['heading', 'table', 'list', 'list', 'blockquote', 'hr', 'paragraph'])
  const [heading, table, ordered, bullets, quote, hr, para] = nodes
  assert.equal(heading.depth, 2)
  assert.deepEqual(heading.inline.map((t) => t.type), ['text', 'bold'])
  assert.deepEqual(table.align, ['left', 'right', 'center'])
  assert.equal(table.header.length, 3)
  assert.equal(table.rows.length, 2)
  assert.deepEqual(table.rows[1][0].map((t) => t.type), ['code'])
  assert.equal(table.rows[1][0][0].text, 'src/a.ts:3')
  assert.deepEqual(table.rows[1][2].map((t) => t.type), ['bold'])
  assert.equal(ordered.ordered, true)
  assert.equal(ordered.start, 1)
  assert.deepEqual(ordered.items.map((i) => text(i.blocks[0].inline)), ['one', 'two'])
  assert.equal(bullets.ordered, false)
  assert.deepEqual(bullets.items.map((i) => i.checked), [true, false])
  assert.deepEqual(bullets.items.map((i) => i.blocks.map((b) => text(b.inline)).join('')), ['done', 'todo'], 'the "[x] " marker text is dropped (the checkbox renders it)')
  assert.deepEqual(quote.blocks[0].inline.map((t) => t.type), ['text', 'em'])
  assert.equal(text(para.inline), 'after')
})

test('renderMarkdown: math is lifted before lexing — display $$…$$ becomes a math block, $a_i$ stays math (not italics), code fences are untouched', () => {
  const nodes = renderMarkdown([
    'Inline $a_i$ and \\(b^2\\) in a sentence.',
    '',
    '$$',
    '\\int_0^1 x\\,dx = \\frac{1}{2}',
    '$$',
    '',
    '```bash',
    'echo "$HOME" && echo $$',
    '```',
    '',
    'Price is $5 and $6, not math.',
  ].join('\n'))
  assert.deepEqual(types(nodes), ['paragraph', 'math', 'code', 'paragraph'])
  const [para, math, code, price] = nodes
  assert.deepEqual(para.inline.map((t) => t.type), ['text', 'math', 'text', 'math', 'text'])
  assert.equal(para.inline[1].tex, 'a_i')
  assert.equal(para.inline[1].display, false)
  assert.equal(para.inline[3].tex, 'b^2')
  assert.equal(math.display, true)
  assert.equal(math.tex, '\\int_0^1 x\\,dx = \\frac{1}{2}')
  assert.equal(code.type, 'code')
  assert.equal(code.lang, 'bash')
  assert.equal(code.code, 'echo "$HOME" && echo $$', 'fenced content is never treated as math')
  assert.equal(text(price.inline), 'Price is $5 and $6, not math.')
})

test('renderMarkdown: an unterminated fence stays open while streaming; paths linkify inside paragraphs; raw HTML is shown as text', () => {
  const [para, code] = renderMarkdown('See webview/src/App.jsx:12 and <script>alert(1)</script>\n\n```js\nlet a = 1\n')
  assert.equal(code.open, true)
  assert.equal(code.code, 'let a = 1\n')
  assert.equal(para.inline.some((t) => t.type === 'html'), false, 'html is never injected, only shown')
  assert.equal(para.inline[1].path, 'webview/src/App.jsx')
  assert.equal(para.inline[1].line, 12)
  assert.equal(text(para.inline), 'See webview/src/App.jsx:12 and <script>alert(1)</script>', 'the raw tag is displayed verbatim')
})

test('splitBlocks / extractMath / tokenizeInline: the building blocks', () => {
  assert.deepEqual(splitBlocks('a\n```ts\nx\n```\nb').map((b) => b.type), ['text', 'code', 'text'])
  assert.deepEqual(splitBlocks('```md\n unclosed')[0], { type: 'code', lang: 'md', code: ' unclosed', open: true })
  const lifted = extractMath('x $a$ y $$b$$ z')
  assert.equal(lifted.items.length, 2)
  assert.deepEqual(lifted.items.map((m) => m.display), [false, true])
  assert.match(lifted.text, /\uE0000\uE001[\s\S]*\uE0001\uE001/)
  assert.deepEqual(tokenizeInline(lifted.text, lifted.items).map((t) => t.type), ['text', 'math', 'text', 'math', 'text'])
  assert.deepEqual(tokenizeInline('e.g. 1.2.3 v0.3.0 README.md').map((t) => t.type), ['text', 'path'], 'prose stays prose, files linkify')
  assert.deepEqual(tokenizeInline('', []).length, 0)
  assert.deepEqual(renderMarkdown('').length, 0)
})
