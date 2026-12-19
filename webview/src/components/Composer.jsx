import { useEffect, useState } from 'preact/hooks'
import { matchCommands, parseSlash } from '../slash.js'
import { resolvePickers } from '../pickers.js'
import { useT } from '../i18n/index.js'
import UsageBar from './UsageBar.jsx'
import Picker, { PickerSkeleton } from './Picker.jsx'

/** Tooltip line prefix per `changedFiles[].kind` (glyph + localized verb). */
const CHANGE_KIND_KEY = { added: 'changes.added', modified: 'changes.modified', deleted: 'changes.deleted' }

/**
 * Composer: usage bar, changed-files chip, model/effort pickers (live → cached → skeleton,
 * see pickers.js), the current-file attachment chips, textarea (Enter sends, Shift+Enter is
 * a newline), slash autocomplete, the bridge hint and the Send/Stop button. Everything
 * except the slash menu's highlight and the optimistic picker choice lives in App / the store.
 */
export default function Composer({
  tab,
  settings,
  draft,
  disabled,
  busy,
  runtimeLabel,
  pickerRequest,
  changedFiles,
  activeFile,
  bridge,
  onDraft,
  onSubmit,
  onCancel,
  onConfig,
  onNewSession,
  onOpenChanged,
  onSetAttach,
}) {
  const t = useT()
  const [slashIndex, setSlashIndex] = useState(0)
  const [dismissedFor, setDismissedFor] = useState(null)
  // A choice made before the session exists is shown at once; cleared once the host echoes it.
  const [optimistic, setOptimistic] = useState({})

  const pickers = resolvePickers(tab, settings, optimistic)
  useEffect(() => {
    if (pickers.source === 'live') setOptimistic({})
  }, [pickers.source])
  useEffect(() => {
    const echoed = Object.entries(optimistic).filter(([id, value]) => tab?.pendingConfig?.[id] === value)
    if (echoed.length && echoed.length === Object.keys(optimistic).length) setOptimistic({})
    else if (echoed.length) setOptimistic(Object.fromEntries(Object.entries(optimistic).filter(([id]) => !(id in tab.pendingConfig))))
  }, [tab?.pendingConfig])

  const commands = disabled || dismissedFor === draft ? [] : matchCommands(draft)
  const index = Math.min(slashIndex, Math.max(0, commands.length - 1))
  const exact = commands.some((c) => c.name === draft.trim())
  const pick = (configId, value) => {
    if (pickers.source !== 'live') setOptimistic((o) => ({ ...o, [configId]: value }))
    onConfig(configId, value)
  }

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
  // Current file → this session (Claude Code style): chips when attached, a ghost button to re-attach.
  const attach = tab?.attachActiveFile ?? true
  const fileChip = activeFile && attach ? attachChips(activeFile, t, () => onSetAttach(false)) : null
  // While the pickers can only show a skeleton, the host's notice ("正在连接运行时以加载模型列表…") sits here.
  const note = pickers.waiting ? tab?.notice ?? null : null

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
        {pickers.model && <Picker option={pickers.model.option} list={pickers.model.list} value={pickers.model.value} state={pickers.model.state} onPick={(v) => pick('model', v)} openNonce={pickerRequest?.configId === 'model' ? pickerRequest.nonce : 0} />}
        {pickers.effort && <Picker option={pickers.effort.option} list={pickers.effort.list} value={pickers.effort.value} state={pickers.effort.state} onPick={(v) => pick('reasoning_effort', v)} openNonce={pickerRequest?.configId === 'reasoning_effort' ? pickerRequest.nonce : 0} />}
        {pickers.waiting && <PickerSkeleton label={t('config.model')} />}
        {pickers.waiting && <PickerSkeleton label={t('config.effort')} />}
        {disabled && (
          <button class="btn btn-primary btn-sm" onClick={onNewSession}>
            {t('app.newSession')}
          </button>
        )}
      </div>
      {activeFile && (
        <div class="composer-context" data-attach={attach ? 'true' : 'false'}>
          {attach ? (
            fileChip
          ) : (
            <button class="chip chip-attach chip-add" data-action="attach-file" title={t('attach.addTip', { path: activeFile.path })} onClick={() => onSetAttach(true)}>
              <span aria-hidden="true">📎</span> {t('attach.add')}
            </button>
          )}
        </div>
      )}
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
      {note && (
        <div class="composer-note" role="status">
          {note}
        </div>
      )}
    </div>
  )
}

/** "📎 <basename>" (tooltip: path · line) and, with a selection, "⧉ N lines · <basename>"; each with an × that detaches. */
function attachChips(file, t, onDetach) {
  const name = basename(file.path)
  const remove = (e) => {
    e.stopPropagation()
    onDetach()
  }
  return (
    <>
      <span class="chip chip-attach" data-attach-kind="file" title={t('attach.fileTip', { path: file.path, line: file.line })}>
        <span aria-hidden="true">📎</span> {name}
        <button class="chip-x" aria-label={t('attach.remove')} title={t('attach.remove')} onClick={remove}>
          ×
        </button>
      </span>
      {file.hasSelection && (
        <span class="chip chip-attach" data-attach-kind="selection" title={t('attach.fileTip', { path: file.path, line: file.line })}>
          <span aria-hidden="true">⧉</span> {t('attach.selectionChip', { n: file.selectionLines ?? 0, name })}
          <button class="chip-x" aria-label={t('attach.remove')} title={t('attach.remove')} onClick={remove}>
            ×
          </button>
        </span>
      )}
    </>
  )
}

function basename(p) {
  if (!p) return ''
  const parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}
