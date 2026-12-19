import { useEffect, useMemo, useState } from 'preact/hooks'
import { useT } from '../i18n/index.js'

/**
 * Session history ("历史"): every workspace folder the extension has seen, fed by the
 * global `sessions` message. Rendered as an overlay list grouped by `folder` (cwd as
 * tooltip), entries most recent first, with a filter box. Picking an `open` entry
 * switches to its tab (`setActiveTab`); a closed one resumes it (`resumeSession`);
 * both close the picker. Esc and outside clicks close without side effects.
 */
export default function SessionPicker({ sessions, tabs, onActivate, onResume, onClose, onRefresh }) {
  const t = useT()
  const [query, setQuery] = useState('')

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const now = Date.now()
  const groups = useMemo(() => groupSessions(sessions, tabs, query, t, now), [sessions, tabs, query, t, now])
  const total = Array.isArray(sessions) ? sessions.length : 0
  const shown = groups.reduce((n, g) => n + g.items.length, 0)

  return (
    <div
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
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
          <button class="icon-btn" aria-label={t('sessions.close')} title={t('sessions.close')} onClick={onClose}>
            ×
          </button>
        </div>
        <div class="modal-filter">
          <input class="modal-filter-input" type="search" aria-label={t('sessions.filter')} placeholder={t('sessions.filter')} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
        </div>
        <div class="modal-list" data-groups={groups.length}>
          {total === 0 && <div class="modal-empty">{t('sessions.empty')}</div>}
          {total > 0 && shown === 0 && <div class="modal-empty">{t('sessions.noMatch')}</div>}
          {groups.map((g) => (
            <section class="session-group" key={g.key} data-folder={g.folder}>
              <div class="session-group-head" title={t('sessions.cwdTitle', { cwd: g.cwd })}>
                {g.folder}
              </div>
              {g.items.map((s) => {
                const openTab = s.open ? tabs.find((tb) => tb.sessionId === s.sessionId) : null
                return (
                  <button
                    class="session-row"
                    key={s.sessionId}
                    data-session={s.sessionId}
                    data-open={s.open ? 'true' : 'false'}
                    title={s.cwd}
                    onClick={() => {
                      onClose()
                      if (openTab) onActivate(openTab.tabId)
                      else onResume(s.sessionId)
                    }}
                  >
                    <span class="session-title">{s.title || s.sessionId}</span>
                    {s.open && <span class="badge">{t('sessions.openBadge')}</span>}
                    {s.time && <span class="session-time">{s.time}</span>}
                  </button>
                )
              })}
            </section>
          ))}
        </div>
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
