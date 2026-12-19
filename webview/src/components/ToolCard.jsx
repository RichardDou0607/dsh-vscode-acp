import { useT } from '../i18n/index.js'

/** Status glyph: spinner while running, ✓ / ✕ icons, and a text label for a cancelled call (D-15). */
function Status({ status, t }) {
  switch (status) {
    case 'in_progress':
      return (
        <span class="status" role="img" aria-label={t('tool.running')}>
          <span class="spinner" aria-hidden="true" />
        </span>
      )
    case 'completed':
      return (
        <span class="status status-ok" role="img" aria-label={t('tool.completed')}>
          ✓
        </span>
      )
    case 'failed':
      return (
        <span class="status status-err" role="img" aria-label={t('tool.failed')}>
          ✕
        </span>
      )
    default:
      return (
        <span class="status status-cancelled" role="img" aria-label={t('tool.cancelled')}>
          {t('tool.cancelled')}
        </span>
      )
  }
}

/**
 * Expandable tool call card. `output` is the text parts of tool_call_update.content,
 * joined with newlines; the header toggles the input/output <pre>s.
 */
export default function ToolCard({ item, expanded, onToggle }) {
  const t = useT()
  const status = item.cancelled ? 'cancelled' : item.status
  const output = Array.isArray(item.output) ? item.output.join('\n') : ''
  const placeholder = status === 'in_progress' ? t('tool.running') : t('tool.noOutput')
  return (
    <div class="tool-card" data-id={item.id} data-status={status}>
      <button class="tool-head" onClick={onToggle} aria-expanded={expanded}>
        <Status status={status} t={t} />
        <span class="tool-title">{item.title || t('tool.title')}</span>
      </button>
      {expanded && (
        <div class="tool-body">
          {item.input != null && item.input !== '' && <pre class="tool-io">{item.input}</pre>}
          <pre class="tool-io tool-output">{output || placeholder}</pre>
        </div>
      )}
    </div>
  )
}
