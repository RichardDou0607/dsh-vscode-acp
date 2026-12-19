import { PERMISSION_MODE } from '../../../src/shared/protocol.js'
import { useT } from '../i18n/index.js'

const MODES = [PERMISSION_MODE.ASK, PERMISSION_MODE.ALLOW_SAME_KIND, PERMISSION_MODE.AUTO]
const LABEL_KEY = { [PERMISSION_MODE.ASK]: 'permission.ask', [PERMISSION_MODE.ALLOW_SAME_KIND]: 'permission.allowSameKind', [PERMISSION_MODE.AUTO]: 'permission.auto' }
const TIP_KEY = { [PERMISSION_MODE.ASK]: 'permission.askTip', [PERMISSION_MODE.ALLOW_SAME_KIND]: 'permission.allowSameKindTip', [PERMISSION_MODE.AUTO]: 'permission.autoTip' }

/**
 * Composer permission chip (Claude Code's "⚡ Auto" slot): a bolt glyph plus a native `<select>`
 * over the three permission modes. Selecting posts `setPermissionMode`; the host persists
 * `dshAcp.permissionMode`, its config listener applies the policy and answers with a snapshot, so
 * `value` always reflects what the host confirmed — never an optimistic local choice.
 * `auto` tints the chip with the warning colour (the runtime banner carries the full warning).
 */
export default function PermissionPicker({ value, onChange }) {
  const t = useT()
  const mode = MODES.includes(value) ? value : PERMISSION_MODE.ASK
  return (
    <label class="perm-chip" data-mode={mode} title={t('permission.modeTitle')}>
      <svg class="perm-bolt" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path d="M9 1.5 3.5 9H7l-.5 5.5L12.5 8H9z" fill="currentColor" />
      </svg>
      <select value={mode} onChange={(e) => onChange(e.currentTarget.value)} aria-label={t('permission.label')}>
        {MODES.map((m) => (
          <option key={m} value={m} title={t(TIP_KEY[m])}>
            {t(LABEL_KEY[m])}
          </option>
        ))}
      </select>
    </label>
  )
}
