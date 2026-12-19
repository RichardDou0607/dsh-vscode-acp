import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isProbablyText, FILE_MAX_COUNT, FILE_INLINE_MAX_BYTES } from '../../src/shared/attachments.js'

const utf8 = (s) => new TextEncoder().encode(s)

test('isProbablyText: UTF-8 text (incl. CJK/emoji) passes, a NUL in the leading window fails, empty passes', () => {
  assert.equal(isProbablyText(utf8('# acp-probe workspace\n\nconst a = 1\n')), true)
  assert.equal(isProbablyText(utf8('中文 😀 \u00e9\u00e8')), true, 'multi-byte sequences never contain NUL bytes')
  assert.equal(isProbablyText(new Uint8Array(0)), true)
  assert.equal(isProbablyText(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00])), false, 'PNG signature')
  assert.equal(isProbablyText(Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x35, 0x00])), false, 'PDF with a NUL early')
  // Only the first 8 KB are sniffed: a NUL far beyond it does not condemn a large text file.
  const big = new Uint8Array(20_000).fill(0x61)
  big[19_000] = 0
  assert.equal(isProbablyText(big), true)
  assert.equal(FILE_MAX_COUNT, 20)
  assert.equal(FILE_INLINE_MAX_BYTES, 32_000)
})
