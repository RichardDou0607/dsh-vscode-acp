import { useState } from 'preact/hooks'
import { useT } from '../i18n/index.js'

/**
 * Collapsible reasoning block. Muted on purpose: it is context, not the answer.
 * `collapsed` is decided by the store (expanded while streaming unless toggled).
 * The chevron is a ::before pseudo-element of the button (see styles.css).
 */
export default function Thought({ item, collapsed, onToggle }) {
  const t = useT()
  return (
    <div class="thought" data-collapsed={collapsed ? 'true' : 'false'} data-id={item.id}>
      <button class="thought-head" onClick={onToggle} aria-expanded={!collapsed}>
        <span>{item.partial ? t('thought.thinking') : t('thought.done')}</span>
      </button>
      {!collapsed && <div class="thought-body">{item.text}</div>}
    </div>
  )
}
