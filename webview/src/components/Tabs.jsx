/**
 * Session tab strip — only rendered when there is more than one tab (App decides).
 * Each tab is a select button plus a separate close button (no nested buttons).
 * The busy spinner is a ::before of the active/streaming tab (see styles.css).
 */
export default function Tabs({ tabs, activeTabId, onSelect, onClose }) {
  return (
    <div class="tabs" role="tablist" aria-label="Sessions">
      {tabs.map((tab) => {
        const active = tab.tabId === activeTabId
        return (
          <div class="tab" key={tab.tabId} data-active={active ? 'true' : 'false'} data-status={tab.status}>
            <button class="tab-select" role="tab" aria-selected={active} title={tab.title || tab.tabId} onClick={() => onSelect(tab.tabId)}>
              <span class="tab-title">{tab.title || 'New session'}</span>
            </button>
            <button class="tab-close" aria-label={`Close ${tab.title || 'session'}`} title="Close session" onClick={() => onClose(tab.tabId)}>
              ×
            </button>
          </div>
        )
      })}
    </div>
  )
}
