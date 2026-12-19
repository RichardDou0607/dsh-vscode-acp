import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateImages, buildPromptBlocks, isCanonicalBase64, IMAGE_MEDIA_TYPES, IMAGE_MAX_BYTES, IMAGE_MAX_COUNT } from '../../src/shared/images.js'

// 1x1 transparent PNG (67 bytes) as FileReader.readAsDataURL would hand it over: canonical base64, no prefix.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const img = (over = {}) => ({ name: 'shot.png', mimeType: 'image/png', data: PNG, ...over })

test('validateImages: accepts the four runtime media types with canonical base64 and normalizes names', () => {
  for (const mimeType of IMAGE_MEDIA_TYPES) {
    const r = validateImages([img({ mimeType })])
    assert.equal(r.ok, true, mimeType)
    assert.deepEqual(r.images, [{ name: 'shot.png', mimeType, data: PNG }])
  }
  assert.equal(validateImages([img({ name: undefined })]).images[0].name, 'image-1', 'missing name → generated')
  assert.equal(validateImages([img({ name: 'x'.repeat(500) })]).images[0].name.length, 120, 'name is capped')
  assert.equal(validateImages([img({ mimeType: 'IMAGE/PNG' })]).ok, true, 'media type is case-insensitive')
})

test('validateImages: rejects empty input, unknown types, non-canonical data, oversize images and too many — with the offending index', () => {
  assert.deepEqual(validateImages([]), { ok: false, reason: 'empty', index: -1, name: '' })
  assert.deepEqual(validateImages('nope'), { ok: false, reason: 'empty', index: -1, name: '' })
  assert.deepEqual(validateImages([img(), img({ name: 'a.svg', mimeType: 'image/svg+xml' })]), { ok: false, reason: 'type', index: 1, name: 'a.svg' })
  assert.equal(validateImages([img({ mimeType: 'text/plain' })]).reason, 'type')
  assert.equal(validateImages([img({ data: '' })]).reason, 'data')
  assert.equal(validateImages([img({ data: 'data:image/png;base64,' + PNG })]).reason, 'data', 'a data: URL prefix is not canonical base64')
  assert.equal(validateImages([img({ data: PNG + '\n' })]).reason, 'data', 'whitespace is rejected like the runtime does')
  assert.equal(validateImages([img({ data: PNG.slice(0, -1) })]).reason, 'data', 'broken padding')
  // Longest unpadded base64 whose decoded size (len * 3 / 4) stays within the limit, then 4 chars more.
  const maxLen = Math.floor(((IMAGE_MAX_BYTES * 4) / 3) / 4) * 4
  const justOver = 'A'.repeat(maxLen + 4)
  assert.equal(validateImages([img({ name: 'big.png', data: justOver })]).reason, 'too-large')
  const atLimit = 'A'.repeat(maxLen)
  assert.equal(validateImages([img({ name: 'ok.png', data: atLimit })]).ok, true)
  const many = Array.from({ length: IMAGE_MAX_COUNT + 1 }, (_, i) => img({ name: `p${i}.png` }))
  assert.deepEqual(validateImages(many), { ok: false, reason: 'too-many', index: IMAGE_MAX_COUNT, name: `p${IMAGE_MAX_COUNT}.png` })
  assert.equal(validateImages(many.slice(0, IMAGE_MAX_COUNT)).ok, true)
})

test('buildPromptBlocks: images first in wire order, then the text — omitted when empty (image-only message)', () => {
  const blocks = buildPromptBlocks('  what is this?  ', [img(), img({ name: 'b.jpg', mimeType: 'image/jpeg', data: '/9j/' + PNG })])
  assert.deepEqual(blocks, [
    { type: 'image', mimeType: 'image/png', data: PNG },
    { type: 'image', mimeType: 'image/jpeg', data: '/9j/' + PNG },
    { type: 'text', text: 'what is this?' },
  ])
  assert.deepEqual(buildPromptBlocks('q'), [{ type: 'text', text: 'q' }])
  assert.deepEqual(buildPromptBlocks('   ', [img()]), [{ type: 'image', mimeType: 'image/png', data: PNG }], 'no empty text block')
  assert.deepEqual(buildPromptBlocks('', []), [], 'nothing to send is the caller\'s problem, not a hidden empty block')
})

test('isCanonicalBase64: structural check without a backtracking regex (multi-megabyte inputs must not overflow)', () => {
  assert.equal(isCanonicalBase64(PNG), true)
  assert.equal(isCanonicalBase64('QQ=='), true, 'two padding chars')
  assert.equal(isCanonicalBase64('QUJD'), true, 'no padding')
  assert.equal(isCanonicalBase64('QQ='), false, 'length not a multiple of 4')
  assert.equal(isCanonicalBase64('QUJD='), false, 'length not a multiple of 4 with padding')
  assert.equal(isCanonicalBase64('Q=Q='), false, 'padding inside the body')
  assert.equal(isCanonicalBase64('A==='), false, 'three padding chars')
  assert.equal(isCanonicalBase64('===='), false)
  assert.equal(isCanonicalBase64('QUJD\n'), false, 'whitespace')
  assert.equal(isCanonicalBase64('QUJD-RU'), false, 'URL-safe alphabet')
  assert.equal(isCanonicalBase64(''), false)
  // The regression this guards: ~14 M chars used to blow the stack in a `(?:[…]{4})*` regex.
  const huge = 'A'.repeat(14_000_000)
  assert.equal(isCanonicalBase64(huge), true, 'a 14M-char body is a plain linear scan')
  assert.equal(isCanonicalBase64(huge + '!'), false)
})
