/**
 * Picker resolution (docs/webview-protocol.md §Pickers) — pure, shared by App and Composer.
 *
 * Live `tab.config.options` when non-empty; otherwise `settings.cachedConfigOptions`
 * (marked "cached"); otherwise nothing (skeleton + the host's `tab.notice` under the
 * composer). In the cached state the shown value is the optimistic/pending choice
 * (`tab.pendingConfig`), else the cached `currentValue`, else the first option.
 * Live values always come from `tab.config` — the host resolves a pending value that is
 * not in the live list to its currentValue, so the UI never has to error.
 *
 * The runtime lists the same model name across providers: `dedupeByName` keeps one row
 * per name (first occurrence, its value mapping preserved).
 */
export function resolvePickers(tab, settings, optimistic = {}) {
  const live = nonEmpty(tab?.config?.options)
  const cached = nonEmpty(settings?.cachedConfigOptions)
  const source = live ? 'live' : cached ? 'cached' : 'none'
  const options = source === 'live' ? live : source === 'cached' ? cached : []
  const pending = tab?.pendingConfig ?? {}

  const pick = (id, configKey, fallbackValue) => {
    const option = options.find((o) => o.id === id)
    if (!option) return null
    const list = dedupeByName(option.options ?? [])
    if (source === 'live') return { option, list, value: tab.config?.[configKey] ?? '', state: 'live' }
    if (optimistic[id] !== undefined) return { option, list, value: optimistic[id], state: 'pending' }
    if (pending[id] !== undefined) return { option, list, value: pending[id], state: 'pending' }
    const current = option.currentValue ?? list[0]?.value ?? fallbackValue
    return { option, list, value: current, state: source }
  }

  return {
    source,
    waiting: source === 'none',
    model: pick('model', 'model', ''),
    effort: pick('reasoning_effort', 'effort', 'High'),
  }
}

function nonEmpty(list) {
  return Array.isArray(list) && list.length > 0 ? list : null
}

/** One row per display name; the first occurrence keeps its value mapping. */
export function dedupeByName(options) {
  const seen = new Set()
  return options.filter((o) => {
    const key = o.name ?? o.value
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
