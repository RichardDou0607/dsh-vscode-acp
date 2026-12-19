import { useT } from '../i18n/index.js'
import Tabs from './Tabs.jsx'

/**
 * Single-surface header (docs/webview-protocol.md §Layout contract): brand wordmark,
 * the open-session tab strip on the left, and two ghost icon buttons on the right —
 * "new session" (+) → `newSession`, "history" (clock) → the session picker.
 * The runtime banner renders right below it (App).
 */
export default function Header({ tabs, activeTabId, onSelect, onClose, onNewSession, onOpenHistory }) {
  const t = useT()
  return (
    <header class="header" data-header>
      <span class="wordmark" aria-hidden="true">
        {t('header.wordmark')}
      </span>
      <Tabs tabs={tabs} activeTabId={activeTabId} onSelect={onSelect} onClose={onClose} />
      <div class="header-actions">
        <button class="icon-btn" data-action="new-session" title={t('header.newSession')} aria-label={t('header.newSession')} onClick={onNewSession}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none" />
          </svg>
        </button>
        <button class="icon-btn" data-action="history" title={t('header.history')} aria-label={t('header.history')} onClick={onOpenHistory}>
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5" fill="none" />
            <path d="M8 5v3.2l2 1.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none" />
          </svg>
        </button>
      </div>
    </header>
  )
}
