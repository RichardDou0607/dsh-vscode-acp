import { useT } from '../i18n/index.js'

/**
 * Pending approval. Rendered twice by App — inline in the stream at the position
 * of its tool item, and sticky above the composer — with the same `onAnswer`.
 * Option names come from the host (`permission.options[].name`); the "Remember for
 * this session" checkbox feeds `permission.rememberKind`.
 */
export default function PermissionCard({ permission, remember, onRemember, onAnswer, sticky = false }) {
  const t = useT()
  const options = Array.isArray(permission.options) ? permission.options : []
  return (
    <div class="perm-card" data-permission={sticky ? 'sticky' : 'inline'} data-request={permission.requestId} role="alert">
      <div class="perm-head">
        <span class="perm-badge" aria-hidden="true">
          !
        </span>
        <span class="perm-title">{permission.title || t('permission.title')}</span>
      </div>
      {permission.input && <pre class="perm-input">{permission.input}</pre>}
      <div class="perm-actions">
        {options.map((option) => (
          <button
            key={option.optionId}
            class={option.kind === 'allow_once' ? 'btn btn-primary' : 'btn btn-secondary'}
            onClick={() => onAnswer(option)}
          >
            {option.name || option.optionId}
          </button>
        ))}
      </div>
      <label class="perm-remember">
        <input type="checkbox" checked={remember} onChange={(e) => onRemember(e.currentTarget.checked)} />
        {t('permission.remember')}
      </label>
    </div>
  )
}
