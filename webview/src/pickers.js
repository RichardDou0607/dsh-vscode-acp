/**
 * Picker resolution (docs/webview-protocol.md §Pickers) — pure, shared by App and Composer.
 *
 * Live `tab.config.options` when non-empty; otherwise `settings.cachedConfigOptions`
 * (marked "cached"); otherwise nothing (skeleton + the host's `tab.notice` under the
 * composer). In the cached state the shown value is the optimistic/pending choice
 * (`tab.pendingConfig`), else the cached `currentValue`, else the first option.
 *
 * A raw config value is not always an option value: the runtime reports `currentValue`
 * as a JSON string such as '["deepseek-official","deepseek-v4-flash"]' ([provider, model]).
 * `resolveOption` maps any raw value to an option of the list — exact value, then the
 * parsed ids/names, then the first option — so the picker label is always a model name
 * (never a string starting with `[` or `"`), in every state.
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

  const pick = (id, configKey) => {
    const option = options.find((o) => o.id === id)
    if (!option) return null
    const list = dedupeByName(option.options ?? [])
    let raw, state
    if (source === 'live') {
      raw = tab.config?.[configKey]
      state = 'live'
    } else if (optimistic[id] !== undefined) {
      raw = optimistic[id]
      state = 'pending'
    } else if (pending[id] !== undefined) {
      raw = pending[id]
      state = 'pending'
    } else {
      raw = option.currentValue
      state = source
    }
    const matched = resolveOption(list, raw)
    // A pending/live value missing from the list shows the host's current (first) option, never the raw string.
    return { option, list, value: matched?.value ?? list[0]?.value ?? '', state, matched: Boolean(matched) }
  }

  return {
    source,
    waiting: source === 'none',
    model: pick('model', 'model'),
    effort: pick('reasoning_effort', 'effort'),
  }
}

/** Map a raw config value to an option of `list`; null when nothing matches. */
export function resolveOption(list, raw) {
  if (raw === undefined || raw === null || raw === '') return null
  for (const candidate of candidateIds(raw)) {
    const exact = list.find((o) => o.value === candidate)
    if (exact) return exact
    const byName = list.find((o) => o.name === candidate)
    if (byName) return byName
    const lower = candidate.toLowerCase()
    const ci = list.find((o) => String(o.value).toLowerCase() === lower || String(o.name).toLowerCase() === lower)
    if (ci) return ci
    // "provider/model" ids: compare the model part
    const tail = lower.split('/').pop()
    const partial = list.find((o) => String(o.value).toLowerCase().split('/').pop() === tail)
    if (partial) return partial
  }
  return null
}

/** A raw value → candidate ids: itself, plus every element of a JSON array/object string. */
function candidateIds(raw) {
  const out = []
  const push = (v) => {
    if (typeof v === 'string' && v.trim()) out.push(v.trim())
  }
  push(raw)
  if (typeof raw === 'string' && /^[\s]*[[{]/.test(raw)) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) parsed.forEach(push)
      else if (parsed && typeof parsed === 'object') Object.values(parsed).forEach(push)
    } catch {
      /* not JSON — the raw string is the only candidate */
    }
  }
  return out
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
