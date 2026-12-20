/**
 * Generic composer menu pieces (Claude Code's `menuPopup` family, redrawn with DSH tokens): a floating
 * listbox panel above the bar, a titled header, provider group captions, rows (icon · label ·
 * description · check) and dividers. The owner positions it (`.menu-popup` is absolute inside the box),
 * gives it a `data-menu` name so outside-pointer detection knows what belongs to it, and renders it
 * only while open. No native `<select>` anywhere: the macOS popup cannot be styled and splits what
 * belongs together (model + effort).
 */

/** The floating panel. `align` picks the corner it hugs: left of the bar (model) or right (mode). */
export function MenuPopup({ name, open, align = 'left', label, wide = false, children }) {
  if (!open) return null
  return (
    <div class="menu-popup" role="listbox" aria-label={label} data-menu={name} data-align={align} data-wide={wide ? 'true' : 'false'}>
      {children}
    </div>
  )
}

export function MenuHeader({ title, hint }) {
  return (
    <div class="menu-header" role="presentation">
      <span class="menu-header-title">{title}</span>
      {hint ? <span class="menu-header-hint">{hint}</span> : null}
    </div>
  )
}

/** Caption for a group of rows (e.g. a model provider). */
export function MenuGroup({ children }) {
  return (
    <div class="menu-group" role="presentation">
      {children}
    </div>
  )
}

export function MenuDivider() {
  return <div class="menu-divider" role="separator" />
}

/**
 * One selectable row. `selected` shows the check; `onPick` fires on click. `muted` dims rows that
 * cannot be chosen (kept visible so the list stays complete).
 */
export function MenuRow({ icon, label, description, selected = false, disabled = false, onPick, title }) {
  return (
    <button type="button" role="option" aria-selected={selected ? 'true' : 'false'} class="menu-item" data-selected={selected ? 'true' : 'false'} disabled={disabled} title={title ?? undefined} onClick={onPick}>
      {icon !== undefined && (
        <span class="menu-item-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span class="menu-item-text">
        <span class="menu-item-label">{label}</span>
        {description ? <span class="menu-item-description">{description}</span> : null}
      </span>
      <span class="menu-item-check" aria-hidden="true">
        {selected ? (
          <svg viewBox="0 0 16 16" width="14" height="14">
            <path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none" />
          </svg>
        ) : null}
      </span>
    </button>
  )
}
