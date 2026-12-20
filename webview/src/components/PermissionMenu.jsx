import { PERMISSION_MODE } from '../../../src/shared/protocol.js'
import { MenuPopup, MenuHeader, MenuRow } from './Menu.jsx'
import { useT } from '../i18n/index.js'

const MODES = [PERMISSION_MODE.ASK, PERMISSION_MODE.ALLOW_SAME_KIND, PERMISSION_MODE.AUTO]
const LABEL_KEY = { [PERMISSION_MODE.ASK]: 'permission.ask', [PERMISSION_MODE.ALLOW_SAME_KIND]: 'permission.allowSameKind', [PERMISSION_MODE.AUTO]: 'permission.auto' }
const TIP_KEY = { [PERMISSION_MODE.ASK]: 'permission.askTip', [PERMISSION_MODE.ALLOW_SAME_KIND]: 'permission.allowSameKindTip', [PERMISSION_MODE.AUTO]: 'permission.autoTip' }

/** The mode after `mode` in cycling order (Shift+Tab in the composer). */
export function nextPermissionMode(mode) {
  const index = MODES.indexOf(mode)
  return MODES[(index + 1) % MODES.length]
}

/**
 * Permission mode (Claude Code's "mode menu"): a bolt chip `⚡ <mode>` opens a listbox of the three
 * modes (label · description · check). Selecting posts `setPermissionMode`; the host persists
 * `dshAcp.permissionMode`, its config listener applies the policy and answers with a snapshot, so
 * `value` is always the host-confirmed mode. `auto` tints the chip with the warning colour.
 */
export default function PermissionMenu({ value, onChange, open, onToggle }) {
  const t = useT()
  const mode = MODES.includes(value) ? value : PERMISSION_MODE.ASK
  return (
    <span class="perm-menu" data-menu="mode">
      <button
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        class="perm-chip"
        data-mode={mode}
        title={t('permission.modeTitle')}
        onClick={(e) => {
          e.stopPropagation()
          onToggle?.(!open)
        }}
      >
        <svg class="perm-bolt" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M9 1.5 3.5 9H7l-.5 5.5L12.5 8H9z" fill="currentColor" />
        </svg>
        <span class="perm-chip-label">{t(LABEL_KEY[mode])}</span>
      </button>
      <MenuPopup name="mode" open={open} align="right" label={t('permission.label')}>
        <MenuHeader title={t('permission.label')} hint={t('permission.hint')} />
        {MODES.map((m) => (
          <MenuRow key={m} label={t(LABEL_KEY[m])} description={t(TIP_KEY[m])} selected={m === mode} onPick={() => onChange(m)} />
        ))}
      </MenuPopup>
    </span>
  )
}
