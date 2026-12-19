/**
 * `runtime.banner` (install guidance, reconnect notice…). Actions post
 * `{ type: 'bannerAction', id }` — the ids are the host's (`install` | `npx` | `reconnect` | …).
 */
export default function Banner({ banner, onAction }) {
  if (!banner) return null
  const kind = banner.kind === 'warn' || banner.kind === 'error' ? banner.kind : 'info'
  const glyph = kind === 'error' ? '✕' : kind === 'warn' ? '⚠' : 'ℹ'
  const actions = Array.isArray(banner.actions) ? banner.actions : []
  return (
    <div class="banner" data-kind={kind} role={kind === 'error' ? 'alert' : 'status'}>
      <span class="banner-icon" aria-hidden="true">
        {glyph}
      </span>
      <span class="banner-text">{banner.text}</span>
      {actions.length > 0 && (
        <span class="banner-actions">
          {actions.map((action) => (
            <button key={action.id} class="btn btn-secondary btn-sm" onClick={() => onAction(action.id)}>
              {action.label || action.id}
            </button>
          ))}
        </span>
      )}
    </div>
  )
}
