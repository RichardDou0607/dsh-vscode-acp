import { useState } from 'preact/hooks'
import { matchCommands, parseSlash } from '../slash.js'
import { useT } from '../i18n/index.js'
import UsageBar from './UsageBar.jsx'
import Picker, { PickerSkeleton } from './Picker.jsx'

/** Tooltip line prefix per `changedFiles[].kind` (glyph + localized verb). */
const CHANGE_KIND_KEY = { added: 'changes.added', modified: 'changes.modified', deleted: 'changes.deleted' }

/**
 * Composer: usage bar, changed-files chip, model/effort pickers (skeletons until the
 * runtime session reports its options), textarea (Enter sends,
 * Shift+Enter is a newline), slash autocomplete, the bridge hint and the Send/Stop
 * button. Session actions live in the header (new session / history). Everything
 * except the slash menu's highlight lives in App / the store.
 */
export default function Composer({
  tab,
  draft,
  disabled,
  busy,
  runtimeLabel,
  pickerRequest,
  changedFiles,
  bridge,
  onDraft,
  onSubmit,
  onCancel,
  onConfig,
  onNewSession,
  onOpenChanged,
}) {
  const t = useT()
  const [slashIndex, setSlashIndex] = useState(0)
  const [dismissedFor, setDismissedFor] = useState(null)

  const commands = disabled || dismissedFor === draft ? [] : matchCommands(draft)
  const index = Math.min(slashIndex, Math.max(0, commands.length - 1))
  const exact = commands.some((c) => c.name === draft.trim())
  const config = tab?.config
  const options = Array.isArray(config?.options) ? config.options : []
  const model = options.find((o) => o.id === 'model')
  const effort = options.find((o) => o.id === 'reasoning_effort')
  // A fresh tab gets its runtime session right away; options arrive a moment later.
  const waitingForOptions = Boolean(config) && options.length === 0

  const complete = (cmd) => {
    onDraft(cmd.name + ' ')
    setDismissedFor(null)
    setSlashIndex(0)
  }

  const onKeyDown = (e) => {
    if (e.isComposing || e.keyCode === 229) return // an IME confirmation must not send
    if (commands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSlashIndex((index + 1) % commands.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSlashIndex((index - 1 + commands.length) % commands.length)
        return
      }
      if (e.key === 'Tab' || e.key === 'Escape') {
        e.preventDefault()
        if (e.key === 'Tab') complete(commands[index])
        else setDismissedFor(draft)
        return
      }
      // Enter on a prefix completes; Enter on an exact command name falls through and runs it.
      if (e.key === 'Enter' && !e.shiftKey && !exact) {
        e.preventDefault()
        complete(commands[index])
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      // Plain text waits for the turn to finish; slash commands (/cancel, /new, /close,
      // /resume, /model, /effort) must stay available while the agent is working.
      if (!busy || parseSlash(draft)) onSubmit(draft)
    }
  }

  const placeholder = disabled
    ? t('composer.placeholderDisabled')
    : busy
      ? t('composer.placeholderBusy')
      : t('composer.placeholder')
  // Companion plugin reachability: only the two degraded states are worth a word.
  const bridgeHint = bridge === 'disconnected' ? t('bridge.disconnected') : bridge === 'unavailable' ? t('bridge.unavailable') : null
  const files = changedFiles ?? []
  // One tooltip line per file: "+ added src/a.ts". Unknown kinds get no prefix.
  const tooltip = files
    .map((f) => {
      const key = CHANGE_KIND_KEY[f.kind]
      return `${key ? `${t(key)} ` : ''}${f.display ?? f.path}`
    })
    .join('\n')

  return (
    <div class="composer" data-composer>
      <div class="composer-toolbar">
        {tab?.usage ? <UsageBar usage={tab.usage} /> : <span class="spacer" />}
        {files.length > 0 && (
          <button class="chip chip-changed" data-changed-files={files.length} title={tooltip} onClick={onOpenChanged}>
            {t(files.length === 1 ? 'chip.changedOne' : 'chip.changedMany', { n: files.length })}
          </button>
        )}
        {runtimeLabel && (
          <span class="runtime-chip" role="status">
            {runtimeLabel}
          </span>
        )}
        {model && (
          <Picker
            option={model}
            value={config.model}
            onPick={(v) => onConfig('model', v)}
            openNonce={pickerRequest?.configId === 'model' ? pickerRequest.nonce : 0}
          />
        )}
        {effort && (
          <Picker
            option={effort}
            value={config.effort}
            onPick={(v) => onConfig('reasoning_effort', v)}
            openNonce={pickerRequest?.configId === 'reasoning_effort' ? pickerRequest.nonce : 0}
          />
        )}
        {waitingForOptions && <PickerSkeleton label={t('config.model')} />}
        {waitingForOptions && <PickerSkeleton label={t('config.effort')} />}
        {disabled && (
          <button class="btn btn-primary btn-sm" onClick={onNewSession}>
            {t('app.newSession')}
          </button>
        )}
      </div>
      <div class="composer-input-wrap">
        {commands.length > 0 && (
          <div class="slash-menu" role="listbox" aria-label={t('app.slashLabel')}>
            {commands.map((c, i) => (
              <button
                key={c.name}
                class="slash-item"
                role="option"
                aria-selected={i === index}
                data-active={i === index ? 'true' : 'false'}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => complete(c)}
              >
                <span class="slash-name">{c.name}</span>
                <span class="slash-about">{c.about}</span>
              </button>
            ))}
          </div>
        )}
        <textarea
          class="composer-input"
          aria-label={t('composer.messageLabel')}
          value={draft}
          rows={2}
          placeholder={placeholder}
          disabled={disabled}
          onInput={(e) => {
            setDismissedFor(null)
            onDraft(e.currentTarget.value)
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div class="composer-actions">
        {bridgeHint && (
          <span class="bridge-hint" data-bridge={bridge} title={t('bridge.title')}>
            {bridgeHint}
          </span>
        )}
        <span class="composer-hint">{t('composer.hint')}</span>
        {busy ? (
          <button class="btn btn-stop" onClick={onCancel} title={t('composer.stopTitle')}>
            <span class="stop-glyph" aria-hidden="true" />
            {t('composer.stop')}
          </button>
        ) : (
          <button class="btn btn-primary btn-send" disabled={disabled || !draft.trim()} onClick={() => onSubmit(draft)}>
            {t('composer.send')}
            <span class="send-glyph" aria-hidden="true">
              ↵
            </span>
          </button>
        )}
      </div>
    </div>
  )
}
