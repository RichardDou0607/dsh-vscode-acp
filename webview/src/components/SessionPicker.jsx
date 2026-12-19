import { useEffect } from 'preact/hooks'

/**
 * Modal list of resumable sessions (`sessions` message). Picking one posts
 * `resumeSession { sessionId }`; the backdrop and Escape close without side effects.
 */
export default function SessionPicker({ sessions, onPick, onClose, onRefresh }) {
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
      <div class="modal" role="dialog" aria-modal="true" aria-label="Resume session">
        <div class="modal-head">
          <span class="modal-title">Resume session</span>
          <button class="btn btn-secondary btn-sm" onClick={onRefresh}>
            Refresh
          </button>
          <button class="icon-btn" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div class="modal-list">
          {list.length === 0 && <div class="modal-empty">No previous sessions found.</div>}
          {list.map((s) => (
            <button class="session-row" key={s.sessionId} title={s.cwd} onClick={() => onPick(s.sessionId)}>
              <span class="session-title">{s.title || s.sessionId}</span>
              <span class="session-cwd">{s.cwd}</span>
              {s.open && <span class="badge">open</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
