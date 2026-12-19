import { useEffect, useMemo, useState } from 'preact/hooks'
import { useT } from '../i18n/index.js'

/**
 * Session picker ("历史" / the header title). Overlay list with two parts:
 *  1. "Open sessions" — one row per open tab: title (cwd as tooltip) + a small "×" that
 *     posts `closeSession { tabId }` (the row leaves when the host confirms `closed`);
 *     clicking the row posts `setActiveTab { tabId }`.
 *  2. History grouped by `folder` (cwd as tooltip), entries most recent first, with
 *     relative times; an `open` entry switches to its tab, a closed one resumes it.
 * A filter box narrows both parts by title / folder / cwd. With no tabs at all the list
 * shows the history plus a "New session" row. Esc and outside clicks close it.
 *
 * Deleting: every history row has a trash button → `deleteSession { sessionId }` (no
 * confirmation; the row shows "deleting…" until the snapshot removes it). "Clear history"
 * swaps the list for an inline confirmation → `deleteAllSessions {}`; Esc / outside click
 * cancel the confirmation first (the picker stays open).
 */
export default function SessionPicker({ sessions, tabs, onActivate, onResume, onClose, onCloseTab, onNew, onRefresh, onDelete, onDeleteAll }) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(() => new Set())

  const cancelConfirm = () => {
    if (confirming) {
      setConfirming(false)
      return true // consumed: the picker stays open
    }
    return false
  }

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape' && !cancelConfirm()) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, confirming])

  // A row leaves the list once the host's snapshot/sessions arrive; drop stale "deleting" marks.
  useEffect(() => {
    setDeleting((prev) => {
      const live = new Set((Array.isArray(sessions) ? sessions : []).map((s) => s.sessionId))
      const next = new Set([...prev].filter((id) => live.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [sessions])

  const askDelete = (sessionId) => {
    setDeleting((prev) => new Set(prev).add(sessionId))
    onDelete(sessionId)
  }

  const now = Date.now()
  const q = query.trim().toLowerCase()
  const matches = (...values) => !q || values.some((v) => String(v ?? '').toLowerCase().includes(q))
  const openTabs = useMemo(() => (Array.isArray(tabs) ? tabs : []).filter((tb) => matches(tb.title, tb.cwd)), [tabs, q])
  const groups = useMemo(() => groupSessions(sessions, tabs, q, t, now), [sessions, tabs, q, t, now])
  const total = Array.isArray(sessions) ? sessions.length : 0
  const shownHistory = groups.reduce((n, g) => n + g.items.length, 0)
  const hasTabs = Array.isArray(tabs) ? tabs.length > 0 : false

  return (
    <div
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !cancelConfirm()) onClose()
      }}
    >
      <div class="modal" role="dialog" aria-modal="true" aria-label={t('sessions.title')} data-session-picker>
        <div class="modal-head">
          <span class="modal-title">{t('sessions.title')}</span>
          <button class="icon-btn" aria-label={t('sessions.refresh')} title={t('sessions.refresh')} onClick={onRefresh}>
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path d="M13 8a5 5 0 1 1-1.5-3.6M13 3.5V6h-2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none" />
            </svg>
          </button>
          {total > 0 && (
            <button class="icon-btn" data-action="clear-history" aria-label={t('sessions.clear')} title={t('sessions.clear')} disabled={confirming} onClick={() => setConfirming(true)}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <path d="M2.5 4.5h11M6 2.5h4M4 4.5l.7 8.3a1 1 0 0 0 1 .7h4.6a1 1 0 0 0 1-.7L12 4.5M6.5 7v3.5M9.5 7v3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none" />
              </svg>
            </button>
          )}
          <button class="icon-btn" aria-label={t('sessions.close')} title={t('sessions.close')} onClick={onClose}>
            ×
          </button>
        </div>
        <div class="modal-filter">
          <input class="modal-filter-input" type="search" aria-label={t('sessions.filter')} placeholder={t('sessions.filter')} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
        </div>
        {confirming ? (
          <div class="modal-list" data-confirm="true">
            <div class="modal-confirm" role="alertdialog" aria-label={t('sessions.clear')}>
              <span class="modal-confirm-text">{t('sessions.clearConfirm')}</span>
              <div class="modal-confirm-actions">
                <button
                  class="btn btn-danger"
                  data-action="delete-all"
                  onClick={() => {
                    setConfirming(false) // back to the list, which shows the empty state once the snapshot lands
                    onDeleteAll()
                  }}
                >
                  {t('sessions.deleteAll')}
                </button>
                <button class="btn btn-secondary" data-action="cancel-delete-all" onClick={() => setConfirming(false)}>
                  {t('sessions.cancel')}
                </button>
              </div>
            </div>
          </div>
        ) : (
        <div class="modal-list" data-groups={groups.length} data-open-rows={openTabs.length}>
          {!hasTabs && (
            <button
              class="session-row session-new"
              data-action="new-session"
              onClick={() => {
                onClose()
                onNew()
              }}
            >
              <span class="session-title">+ {t('header.newSession')}</span>
            </button>
          )}
          {openTabs.length > 0 && (
            <section class="session-group" data-folder="__open__">
              <div class="session-group-head">
                {t('sessions.openGroup')}
                <span class="session-group-count">{openTabs.length}</span>
              </div>
              {openTabs.map((tb) => {
                const title = tb.title || t('app.newSession')
                return (
                  <div class="session-row session-row-open" key={tb.tabId} data-session={tb.sessionId ?? ''} data-tab={tb.tabId} data-open="true" title={tb.cwd}>
                    <button
                      class="session-row-main"
                      onClick={() => {
                        onClose()
                        onActivate(tb.tabId)
                      }}
                    >
                      <span class="session-title">{title}</span>
                    </button>
                    <button class="session-row-close" aria-label={t('sessions.closeTab', { title })} title={t('sessions.closeTab', { title })} onClick={() => onCloseTab(tb.tabId)}>
                      ×
                    </button>
                  </div>
                )
              })}
            </section>
          )}
          {total === 0 && <div class="modal-empty">{t('sessions.empty')}</div>}
          {total > 0 && shownHistory === 0 && openTabs.length === 0 && <div class="modal-empty">{t('sessions.noMatch')}</div>}
          {groups.map((g) => (
            <section class="session-group" key={g.key} data-folder={g.folder}>
              <div class="session-group-head" title={t('sessions.cwdTitle', { cwd: g.cwd })}>
                {g.folder}
              </div>
              {g.items.map((s) => {
                const openTab = s.open ? tabs.find((tb) => tb.sessionId === s.sessionId) : null
                const title = s.title || s.sessionId
                const isDeleting = deleting.has(s.sessionId)
                return (
                  <div
                    class="session-row session-row-history"
                    key={s.sessionId}
                    data-session={s.sessionId}
                    data-open={s.open ? 'true' : 'false'}
                    data-deleting={isDeleting ? 'true' : 'false'}
                    title={s.cwd}
                  >
                    <button
                      class="session-row-main"
                      disabled={isDeleting}
                      onClick={() => {
                        onClose()
                        if (openTab) onActivate(openTab.tabId)
                        else onResume(s.sessionId)
                      }}
                    >
                      <span class="session-title">{isDeleting ? t('sessions.deleting') : title}</span>
                      {s.open && !isDeleting && <span class="badge">{t('sessions.openBadge')}</span>}
                      {s.time && !isDeleting && <span class="session-time">{s.time}</span>}
                    </button>
                    <button
                      class="session-row-close session-row-trash"
                      data-action="delete-session"
                      aria-label={t('sessions.delete', { title })}
                      title={t('sessions.deleteTip')}
                      disabled={isDeleting}
                      onClick={() => askDelete(s.sessionId)}
                    >
                      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                        <path d="M2.5 4.5h11M6 2.5h4M4 4.5l.7 8.3a1 1 0 0 0 1 .7h4.6a1 1 0 0 0 1-.7L12 4.5M6.5 7v3.5M9.5 7v3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none" />
                      </svg>
                    </button>
                  </div>
                )
              })}
            </section>
          ))}
        </div>
        )}
      </div>
    </div>
  )
}

/** Group by folder (same folder name + cwd), entries by `updatedAt` desc (null last), groups by their newest entry. */
function groupSessions(sessions, tabs, query, t, now) {
  const list = Array.isArray(sessions) ? sessions : []
  const q = query.trim().toLowerCase()
  const rows = list
    .filter((s) => !q || [s.title, s.cwd, s.folder].some((v) => String(v ?? '').toLowerCase().includes(q)))
    .map((s) => ({ ...s, time: relativeTime(s.updatedAt, t, now), sort: s.updatedAt ?? -1 }))
    .sort((a, b) => b.sort - a.sort)
  const byKey = new Map()
  for (const s of rows) {
    const folder = s.folder || basename(s.cwd) || t('sessions.unknownFolder')
    const key = `${folder}\u0000${s.cwd ?? ''}`
    const g = byKey.get(key)
    if (g) g.items.push(s)
    else byKey.set(key, { key, folder, cwd: s.cwd ?? '', items: [s], newest: s.sort })
  }
  return [...byKey.values()].sort((a, b) => b.newest - a.newest)
}

function basename(p) {
  if (!p) return ''
  const parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

/** "刚刚 / 3 分钟前 / 2 小时前 / 昨天 / 3 天前", then a plain date; null → no time. */
export function relativeTime(updatedAt, t, now = Date.now()) {
  const ts = Number(updatedAt)
  if (!updatedAt || !Number.isFinite(ts)) return ''
  const minutes = Math.floor(Math.max(0, now - ts) / 60000)
  if (minutes < 1) return t('time.now')
  if (minutes < 60) return t('time.minutes', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('time.hours', { n: hours })
  if (hours < 48) return t('time.yesterday')
  const days = Math.floor(hours / 24)
  if (days < 7) return t('time.days', { n: days })
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
