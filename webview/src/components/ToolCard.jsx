/** Status glyph: spinner while running, ✓ / ✕ icons, and a text label for a cancelled call (D-15). */
function Status({ status }) {
  switch (status) {
    case 'in_progress':
      return (
        <span class="status" role="img" aria-label="Running">
          <span class="spinner" aria-hidden="true" />
        </span>
      )
    case 'completed':
      return (
        <span class="status status-ok" role="img" aria-label="Completed">
          ✓
        </span>
      )
    case 'failed':
      return (
        <span class="status status-err" role="img" aria-label="Failed">
          ✕
        </span>
      )
    default:
      return (
        <span class="status status-cancelled" role="img" aria-label="Cancelled">
          Cancelled
        </span>
      )
  }
}

/**
 * Expandable tool call card. `output` is the text parts of tool_call_update.content,
 * joined with newlines; the header toggles the input/output <pre>s.
 */
export default function ToolCard({ item, expanded, onToggle }) {
  const status = item.cancelled ? 'cancelled' : item.status
  const output = Array.isArray(item.output) ? item.output.join('\n') : ''
  return (
    <div class="tool-card" data-id={item.id} data-status={status}>
      <button class="tool-head" onClick={onToggle} aria-expanded={expanded}>
        <Status status={status} />
        <span class="tool-title">{item.title || 'Tool call'}</span>
      </button>
      {expanded && (
        <div class="tool-body">
          {item.input != null && item.input !== '' && <pre class="tool-io">{item.input}</pre>}
          <pre class="tool-io tool-output">{output || (status === 'in_progress' ? 'Running…' : 'No output')}</pre>
        </div>
      )}
    </div>
  )
}
