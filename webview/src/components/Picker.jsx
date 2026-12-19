import { useEffect, useRef } from 'preact/hooks'
import { useT } from '../i18n/index.js'

/** Known config ids get a localized label; anything else keeps the host's name. */
const CONFIG_LABEL_KEY = { model: 'config.model', reasoning_effort: 'config.effort' }

/**
 * Compact ghost `<select>` for one `configOption` (`model` / `reasoning_effort`).
 * Native on purpose: keyboard, screen-reader and long-label handling come for free.
 * `state` is 'live' | 'cached' | 'pending' (see pickers.js): non-live states show a small
 * dot with a tooltip ("cached list" / "applied once the session is ready").
 * `openNonce` bumps when a `/model` or `/effort` command asks the dropdown to open.
 */
export default function Picker({ option, list, value, state = 'live', onPick, openNonce = 0 }) {
  const t = useT()
  const ref = useRef(null)

  useEffect(() => {
    if (!openNonce) return
    const el = ref.current
    if (!el) return
    try {
      el.showPicker?.()
    } catch {
      el.focus() // no transient user activation (e.g. automation) — at least focus it
    }
  }, [openNonce])

  if (!option) return null
  const label = CONFIG_LABEL_KEY[option.id] ? t(CONFIG_LABEL_KEY[option.id]) : option.name
  const options = Array.isArray(list) ? list : []
  const known = options.some((o) => o.value === value)
  const groups = []
  for (const o of options) {
    const name = o.groupName ?? o.group ?? ''
    const last = groups[groups.length - 1]
    if (last && last.name === name) last.items.push(o)
    else groups.push({ name, items: [o] })
  }
  const statusTitle = state === 'pending' ? t('picker.pending') : state === 'cached' ? t('picker.cached') : null

  return (
    <label class="picker" data-state={state} title={label}>
      <span class="picker-label">{label}</span>
      {statusTitle && <span class="picker-dot" data-state={state} title={statusTitle} aria-label={statusTitle} role="img" />}
      <select ref={ref} value={known ? value : ''} onChange={(e) => onPick(e.currentTarget.value)} aria-label={label} title={statusTitle ?? undefined}>
        {!known && (
          <option value="" disabled>
            {value || '—'}
          </option>
        )}
        {groups.map((g, i) =>
          g.name ? (
            <optgroup key={i} label={g.name}>
              {g.items.map(renderOption)}
            </optgroup>
          ) : (
            g.items.map(renderOption)
          ),
        )}
      </select>
    </label>
  )
}

function renderOption(o) {
  return (
    <option key={o.value} value={o.value} title={o.description}>
      {o.name || o.value}
    </option>
  )
}

/**
 * Placeholder while a fresh tab's runtime session is still being created and no cached
 * list exists: a disabled ghost control with a pulsing skeleton bar.
 */
export function PickerSkeleton({ label }) {
  return (
    <span class="picker picker-skeleton" data-skeleton aria-disabled="true" title={label}>
      <span class="picker-label">{label}</span>
      <span class="skeleton-bar" aria-hidden="true" />
    </span>
  )
}
