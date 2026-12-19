import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkLocales, translate, normalizeLocale, locales } from '../../webview/src/i18n/index.js'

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
