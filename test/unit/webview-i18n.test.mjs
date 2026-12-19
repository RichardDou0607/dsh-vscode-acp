import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkLocales, translate, normalizeLocale, locales } from '../../webview/src/i18n/index.js'

test('webview string tables: no duplicate keys in the source (an object literal silently keeps only the last one)', () => {
  // Regression: a new `permission.title` for the picker once shadowed the approval card's title.
  for (const file of ['en.js', 'zh.js']) {
    const source = readFileSync(new URL(`../../webview/src/i18n/${file}`, import.meta.url), 'utf8')
    const seen = new Map()
    for (const match of source.matchAll(/^\s*'([^']+)':\s/gm)) seen.set(match[1], (seen.get(match[1]) ?? 0) + 1)
    assert.deepEqual([...seen].filter(([, n]) => n > 1), [], `${file} has duplicate keys`)
  }
})

test('webview string tables: en and zh have identical key sets and placeholders (checkLocales reports nothing)', () => {
  const problems = checkLocales()
  assert.deepEqual(problems, [])
  const en = Object.keys(locales.en).sort()
  const zh = Object.keys(locales.zh).sort()
  assert.deepEqual(zh, en)
  assert.ok(en.length >= 70, `expected the full table, got ${en.length} keys`)
})

test('webview translate(): zh* → Chinese, everything else English, {param} interpolation, missing key falls back', () => {
  assert.equal(normalizeLocale('zh-cn'), 'zh')
  assert.equal(normalizeLocale('zh-Hant'), 'zh')
  assert.equal(normalizeLocale('en-US'), 'en')
  assert.equal(normalizeLocale(undefined), 'en')
  // Find a key whose zh text is Chinese to prove the table is wired, without hard-coding copy.
  const sample = Object.entries(locales.zh).find(([, v]) => /[\u4e00-\u9fff]/.test(v))
  assert.ok(sample, 'zh table contains Chinese text')
  const [key] = sample
  assert.equal(translate('zh', key), locales.zh[key])
  assert.equal(translate('en', key), locales.en[key])
  assert.equal(translate('zz', key), locales.en[key], 'unknown locale → English')
  assert.equal(translate('zh', 'no.such.key'), '', 'a missing key renders as empty text, never the raw key')
  const withParam = Object.entries(locales.en).find(([, v]) => /\{\w+\}/.test(v))
  if (withParam) {
    const name = withParam[1].match(/\{(\w+)\}/)[1]
    assert.equal(translate('en', withParam[0], { [name]: 'X' }).includes('X'), true)
  }
})
