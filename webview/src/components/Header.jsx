import { useT } from '../i18n/index.js'
import { TAB_STATUS, THEME } from '../../../src/shared/protocol.js'

/**
 * Single-surface header, one compact 40px row (docs/webview-protocol.md §Layout contract):
 * `[DSH wordmark] [current session title ▾] …spacer… [+ new session] [◷ history] [☾/☀ theme]`.
 * The title is a ghost button (ellipsis, capped at ~55% of the row) that opens the session
 * picker; it doubles as the only tab affordance, so nothing here ever scrolls horizontally.
 * The three icon buttons (new session, history, theme) are 28×28 ghost controls with explicit
 * aria-labels; the theme button posts the opposite of the effective theme (sun = dark now, moon = light).
 */
export default function Header({ tabs, activeTabId, theme, themeSetting, onToggleTheme, onNewSession, onOpenHistory }) {
  const t = useT()
  const active = tabs.find((tb) => tb.tabId === activeTabId) ?? tabs[0] ?? null
  const title = active?.title || ''
  const busy = active && (active.status === TAB_STATUS.STREAMING || active.status === TAB_STATUS.AWAITING_PERMISSION)
  return (
    <header class="header" data-header data-tabs={tabs.length}>
      <span class="wordmark" aria-hidden="true">
        {t('header.wordmark')}
      </span>
      {active && (
        <button
          class="header-title"
          data-busy={busy ? 'true' : 'false'}
          title={title}
          aria-label={t('header.currentSession', { title })}
          aria-haspopup="dialog"
          onClick={onOpenHistory}
        >
          <span class="header-title-text">{title}</span>
        </button>
      )}
      <span class="spacer" />
      <div class="header-actions">
        <button
          class="icon-btn"
          data-action="theme"
          data-theme={theme}
          title={t('header.theme', { mode: themeSetting === THEME.AUTO ? t('theme.auto') : t(theme === THEME.DARK ? 'theme.dark' : 'theme.light') })}
          aria-label={t('header.theme', { mode: themeSetting === THEME.AUTO ? t('theme.auto') : t(theme === THEME.DARK ? 'theme.dark' : 'theme.light') })}
          onClick={onToggleTheme}
        >
          {theme === THEME.DARK ? (
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.5" fill="none" />
              <path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none" />
            </svg>
          ) : (
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path d="M10.2 2.2a5.8 5.8 0 1 0 3.6 9.4A6.3 6.3 0 0 1 10.2 2.2z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" fill="none" />
            </svg>
          )}
        </button>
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
