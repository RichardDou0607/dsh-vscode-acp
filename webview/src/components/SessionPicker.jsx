import { useEffect } from 'preact/hooks'
import { useT } from '../i18n/index.js'

/**
 * Modal list of resumable sessions (`sessions` message). Picking one posts
 * `resumeSession { sessionId }`; the backdrop and Escape close without side effects.
 */
export default function SessionPicker({ sessions, onPick, onClose, onRefresh }) {
  const t = useT()

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const list = Array.isArray(sessions) ? sessions : []
  return (
    <div
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div class="modal" role="dialog" aria-modal="true" aria-label={t('sessions.title')}>
        <div class="modal-head">
          <span class="modal-title">{t('sessions.title')}</span>
          <button class="btn btn-secondary btn-sm" onClick={onRefresh}>
            {t('sessions.refresh')}
          </button>
          <button class="icon-btn" aria-label={t('sessions.close')} onClick={onClose}>
            ×
          </button>
        </div>
        <div class="modal-list">
          {list.length === 0 && <div class="modal-empty">{t('sessions.empty')}</div>}
          {list.map((s) => (
            <button class="session-row" key={s.sessionId} title={s.cwd} onClick={() => onPick(s.sessionId)}>
              <span class="session-title">{s.title || s.sessionId}</span>
              <span class="session-cwd">{s.cwd}</span>
              {s.open && <span class="badge">{t('sessions.openBadge')}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
