import { useEffect, useRef } from 'preact/hooks'
import { MenuPopup, MenuHeader, MenuGroup, MenuDivider, MenuRow } from './Menu.jsx'
import { useT } from '../i18n/index.js'

/** Group a flat option list by `groupName` (same shape `pickers.js` resolves), keeping order. */
function groupOptions(list) {
  const groups = []
  for (const o of Array.isArray(list) ? list : []) {
    const name = o.groupName ?? o.group ?? ''
    const last = groups[groups.length - 1]
    if (last && last.name === name) last.items.push(o)
    else groups.push({ name, items: [o] })
  }
  return groups
}

const nameOf = (list, value) => (Array.isArray(list) ? list.find((o) => o.value === value)?.name : undefined) ?? (value ? String(value) : '')

/**
 * Model + reasoning effort, ONE control (after Claude Code's "Switch model or effort" pill): a
 * pill button `model effort ▾` opens a listbox — the model rows (grouped by provider, description,
 * check on the current one) and, below a divider, the effort section: a header row that cycles the
 * level on click plus a chip row to pick one directly. Picks post immediately (`onPick`) and the menu
 * STAYS OPEN so model and effort can be adjusted in one go; the pill and the check marks reflect what
 * the host confirmed. `openNonce` opens the menu for `/model` or `/effort`.
 * `state` ('live' | 'cached' | 'pending') is shown as the dot with its tooltip.
 */
export default function ModelMenu({ model, effort, state = 'live', onPick, open, onToggle, openNonce = 0, focusSection = 'model' }) {
  const t = useT()
  const button = useRef(null)
  const effortRow = useRef(null)

  useEffect(() => {
    if (!openNonce) return
    onToggle?.(true)
  }, [openNonce])

  // `/effort` puts the effort header in focus once the menu is open.
  useEffect(() => {
    if (open && focusSection === 'effort') effortRow.current?.focus()
  }, [open, focusSection, openNonce])

  const modelLabel = model ? nameOf(model.list, model.value) : ''
  const effortLabel = effort ? nameOf(effort.list, effort.value) : ''
  const statusTitle = state === 'pending' ? t('picker.pending') : state === 'cached' ? t('picker.cached') : null
  const groups = model ? groupOptions(model.list) : []
  const efforts = effort && Array.isArray(effort.list) ? effort.list : []
  const cycle = () => {
    if (!efforts.length) return
    const index = efforts.findIndex((o) => o.value === effort.value)
    const next = efforts[(index + 1) % efforts.length]
    onPick('reasoning_effort', next.value)
  }

  return (
    <span class="model-menu" data-menu="model">
      <button
        ref={button}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        class="model-pill"
        data-state={state}
        data-empty={model ? 'false' : 'true'}
        title={t('model.switchTitle')}
        onClick={(e) => {
          e.stopPropagation()
          onToggle?.(!open)
        }}
      >
        <span class="model-pill-label">{modelLabel || t('model.none')}</span>
        {effortLabel && <span class="model-pill-effort">{effortLabel}</span>}
        {statusTitle && <span class="picker-dot" data-state={state} title={statusTitle} aria-label={statusTitle} role="img" />}
      </button>
      <MenuPopup name="model" open={open} align="left" label={t('config.model')} wide>
        <MenuHeader title={t('config.model')} hint={t('model.hint')} />
        {groups.map((g, i) => (
          <MenuGroup key={`${g.name}-${i}`}>
            {g.name && <div class="menu-group-name">{g.name}</div>}
            {g.items.map((o) => (
              <MenuRow key={o.value} label={o.name || o.value} description={o.description} selected={o.value === model?.value} title={o.description} onPick={() => onPick('model', o.value)} />
            ))}
          </MenuGroup>
        ))}
        {efforts.length > 0 && (
          <>
            <MenuDivider />
            <div class="effort-section" role="group" aria-label={t('config.effort')}>
              <button ref={effortRow} type="button" class="menu-item effort-row" title={t('effort.cycleTip')} onClick={cycle}>
                <span class="menu-item-icon" aria-hidden="true">
                  <svg viewBox="0 0 16 16" width="14" height="14">
                    <path d="M9 1.5 3.5 9H7l-.5 5.5L12.5 8H9z" fill="currentColor" />
                  </svg>
                </span>
                <span class="menu-item-text">
                  <span class="menu-item-label">{t('config.effort')}</span>
                  <span class="menu-item-description">{effortLabel}</span>
                </span>
              </button>
              <div class="effort-levels" role="listbox" aria-label={t('config.effort')}>
                {efforts.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    role="option"
                    aria-selected={o.value === effort.value ? 'true' : 'false'}
                    class="effort-chip"
                    data-selected={o.value === effort.value ? 'true' : 'false'}
                    title={o.description ?? undefined}
                    onClick={() => onPick('reasoning_effort', o.value)}
                  >
                    {o.name || o.value}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}
      </MenuPopup>
    </span>
  )
}
