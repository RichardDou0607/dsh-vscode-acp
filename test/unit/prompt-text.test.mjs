import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPromptText } from '../../src/session/attach.js'
import { renderShell } from '../../src/webview/shell.js'

test('buildPromptText appends <ide_selection>/<ide_opened_file> like Claude Code (D-11), honoring the attach toggles', () => {
  const selection = { path: 'src/a.ts', startLine: 5, endLine: 9, startColumn: 1, text: 'const a = 1' }
  const openFile = { path: 'src/a.ts', line: 7 }
  const full = buildPromptText('  explain this  ', { openFile, selection })
  assert.equal(full, 'explain this\n\n<ide_selection path="src/a.ts" startLine="5" endLine="9" startColumn="1">\nconst a = 1\n</ide_selection>\n\n<ide_opened_file path="src/a.ts" line="7" />')
  const emptySelection = { ...selection, text: '' }
  assert.equal(buildPromptText('q', { openFile: null, selection: emptySelection }), 'q\n\n<ide_selection path="src/a.ts" startLine="5" endLine="9" startColumn="1" />')
  const withContent = buildPromptText('q', { openFile: { path: 'src/a.ts', line: 7, content: 'export const a = 1\nexport const b = 2' }, selection: null })
  assert.equal(withContent, 'q\n\n<ide_opened_file path="src/a.ts" line="7">\nexport const a = 1\nexport const b = 2\n</ide_opened_file>', 'content is inlined inside the block')
  assert.equal(buildPromptText('q', { openFile: { path: 'src/a.ts', line: 7, content: null }, selection: null }), 'q\n\n<ide_opened_file path="src/a.ts" line="7" />', 'no content → self-closing path only')
  assert.equal(buildPromptText('q', { openFile, selection, attachOpenFile: false, attachSelection: false }), 'q')
  assert.equal(buildPromptText('q', {}), 'q')
})

test('renderShell substitutes every placeholder, including repeated CSP sources', () => {
  const out = renderShell('<meta csp="{{CSP_SOURCE}} {{CSP_SOURCE}}"><script nonce="{{Nonce}}" src="{{JS_URI}}"></script><link href="{{CSS_URI}}">', { cspSource: 'https://x', nonce: 'n1', jsUri: 'https://x/webview.js', cssUri: 'https://x/styles.css' })
  assert.equal(out, '<meta csp="https://x https://x"><script nonce="n1" src="https://x/webview.js"></script><link href="https://x/styles.css">')
})
