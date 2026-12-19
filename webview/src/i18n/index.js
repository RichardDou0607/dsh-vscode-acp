/**
 * UI copy lives in one flat table per locale (./en.js, ./zh.js) with identical key
 * sets. `t(key, params)` never renders a raw key: a missing key in the current
 * locale falls back to English, and a key unknown everywhere renders as ''.
 *
 * Components use `useT()` (bound to the locale in `I18nContext`, set by App from
 * `settings.locale`), so a snapshot that changes the locale re-renders everything.
 * `translate` / `t` / `checkLocales` are pure (no Preact) and run under plain node.
 */
import { createContext } from 'preact'
import { useContext } from 'preact/hooks'
import en from './en.js'
import zh from './zh.js'

export const locales = Object.freeze({ en, zh })
export const DEFAULT_LOCALE = 'en'

/** BCP-47 tag → table: anything starting with `zh` is Chinese, everything else English. */
export function normalizeLocale(tag) {
  return typeof tag === 'string' && tag.toLowerCase().startsWith('zh') ? 'zh' : DEFAULT_LOCALE
}

/** `translate('zh', 'chip.changedMany', { n: 3 })` → '3 个文件已更改'. */
export function translate(locale, key, params) {
  const text = locales[locale]?.[key] ?? en[key]
  if (text === undefined) return ''
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m))
}

let currentLocale = DEFAULT_LOCALE
/** Module-level locale for callers outside the component tree (main.jsx, tests). */
export function setLocale(tag) {
  currentLocale = normalizeLocale(tag)
  return currentLocale
}
export function getLocale() {
  return currentLocale
}
export function t(key, params) {
  return translate(currentLocale, key, params)
}

export const I18nContext = createContext(DEFAULT_LOCALE)

/** `const t = useT()` inside a component under `<I18nContext.Provider>`. */
export function useT() {
  const locale = useContext(I18nContext)
  return (key, params) => translate(locale, key, params)
}

/** Dev-time / unit check: every locale must define exactly the English key set. Returns the problems (empty = ok). */
export function checkLocales() {
  const problems = []
  for (const [name, table] of Object.entries(locales)) {
    for (const key of Object.keys(en)) if (!(key in table)) problems.push(`${name}: missing "${key}"`)
    for (const key of Object.keys(table)) if (!(key in en)) problems.push(`${name}: extra "${key}"`)
    for (const [key, value] of Object.entries(table)) {
      if (typeof value !== 'string' || value.trim() === '') problems.push(`${name}: "${key}" is not a non-empty string`)
      const params = (value.match(/\{(\w+)\}/g) ?? []).sort().join(',')
      const expected = (en[key]?.match(/\{(\w+)\}/g) ?? []).sort().join(',')
      if (params !== expected) problems.push(`${name}: "${key}" placeholders ${params || '(none)'} ≠ en ${expected || '(none)'}`)
    }
  }
  return problems
}
