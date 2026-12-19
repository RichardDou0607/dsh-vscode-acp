import { useT } from '../i18n/index.js'

/**
 * Session tab strip — only rendered when there is more than one tab (App decides).
 * Each tab is a select button plus a separate close button (no nested buttons).
 * The busy spinner is a ::before of the active/streaming tab (see styles.css).
 */
export default function Tabs({ tabs, activeTabId, onSelect, onClose }) {
  const t = useT()
  return (
    <div class="tabs" role="tablist" aria-label={t('tabs.listLabel')}>
      {tabs.map((tab) => {
        const active = tab.tabId === activeTabId
        const title = tab.title || t('tabs.untitled')
        return (
          <div class="tab" key={tab.tabId} data-active={active ? 'true' : 'false'} data-status={tab.status}>
            <button class="tab-select" role="tab" aria-selected={active} title={title} onClick={() => onSelect(tab.tabId)}>
              <span class="tab-title">{title}</span>
            </button>
            <button class="tab-close" aria-label={t('tabs.closeLabel', { title })} title={t('tabs.closeTitle')} onClick={() => onClose(tab.tabId)}>
              ×
            </button>
          </div>
        )
      })}
    </div>
  )
}
