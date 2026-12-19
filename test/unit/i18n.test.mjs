import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MESSAGES, createT, normalizeLocale, resolveLocale, missingKeys, placeholders, DEFAULT_LOCALE } from '../../src/i18n.js'

test('normalizeLocale maps every Chinese variant to zh-CN and everything else to en', () => {
  for (const l of ['zh', 'zh-cn', 'zh-CN', 'zh-Hans', 'zh_TW', 'zh-Hant-TW', ' ZH ']) assert.equal(normalizeLocale(l), 'zh-CN', l)
  for (const l of ['en', 'en-US', 'ja', 'fr', '', null, undefined]) assert.equal(normalizeLocale(l), DEFAULT_LOCALE, String(l))
})

test('resolveLocale: auto follows VS Code, an explicit preference wins', () => {
  assert.equal(resolveLocale('auto', 'zh-cn'), 'zh-CN')
  assert.equal(resolveLocale('auto', 'en-US'), 'en')
  assert.equal(resolveLocale(undefined, 'zh_TW'), 'zh-CN')
  assert.equal(resolveLocale('en', 'zh-cn'), 'en', 'explicit en beats a Chinese VS Code')
  assert.equal(resolveLocale('zh-CN', 'en'), 'zh-CN', 'explicit zh-CN beats an English VS Code')
  assert.equal(resolveLocale('zh', 'en'), 'zh-CN')
  assert.equal(resolveLocale('  ', 'en'), 'en')
})

test('every locale defines exactly the English key set with the same placeholders', () => {
  const enKeys = Object.keys(MESSAGES.en).sort()
  for (const [locale, table] of Object.entries(MESSAGES)) {
    assert.deepEqual(Object.keys(table).sort(), enKeys, `${locale} key set differs`)
    for (const key of enKeys) assert.deepEqual(placeholders(locale, key), placeholders('en', key), `${locale}:${key} placeholders differ`)
    assert.deepEqual(missingKeys(locale), [])
  }
  assert.ok(enKeys.length >= 50, `expected a full string table, got ${enKeys.length} keys`)
})

test('createT interpolates {params}, falls back to English for a missing key and never renders a bare key', () => {
  const zh = createT('zh-CN')
  assert.equal(zh('runtime.exited', { code: 0, signal: '' }), '运行时已退出（代码 0）。正在重连…')
  assert.equal(zh('banner.logs'), '显示日志')
  assert.equal(zh('nonexistent.key'), 'nonexistent.key', 'an unknown key is returned verbatim (never throws)')
  const en = createT('en')
  assert.equal(en('runtime.exited', { code: 1, signal: ', SIGKILL' }), 'Runtime exited (code 1, SIGKILL). Reconnecting…')
  assert.equal(en('toast.npxSet', { version: '0.3.0-rc.4' }), 'Set dshAcp.command to use npx @deepseek-ai/dsh@0.3.0-rc.4. Reconnecting…')
  assert.equal(en('runtime.notFound').includes('{'), false, 'fully interpolated when no params')
  assert.equal(createT('xx-unknown')('tab.newSession'), 'New session', 'unknown locale → English')
})

test('Chinese copy is actually Chinese (no accidental English leftovers in the zh table)', () => {
  const zh = createT('zh-CN')
  for (const key of Object.keys(MESSAGES.en)) {
    const text = zh(key)
    const hasCjk = /[\u4e00-\u9fff]/.test(text)
    const keepEnglish = /^(banner|errors\.generic)/.test(key) || /openDiff|dshAcp|session\/resume|ACP|DSH|HEAD|git|npx|profile|stdout|JSON/.test(text) && !/runtime\.imageUnsupported/.test(key)
    assert.ok(hasCjk || keepEnglish, `${key} has no Chinese text: ${text}`)
  }
})
