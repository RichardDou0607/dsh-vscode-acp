import { useEffect, useRef, useState } from 'preact/hooks'
import { IMAGE_MAX_BYTES, IMAGE_MAX_COUNT, IMAGE_MEDIA_TYPES, validateImages } from '../../../src/shared/images.js'
import { matchCommands, parseSlash } from '../slash.js'
import { resolvePickers } from '../pickers.js'
import { useT } from '../i18n/index.js'
import UsageBar from './UsageBar.jsx'
import Picker from './Picker.jsx'
import PermissionPicker from './PermissionPicker.jsx'

/** Tooltip line prefix per `changedFiles[].kind` (glyph + localized verb). */
const CHANGE_KIND_KEY = { added: 'changes.added', modified: 'changes.modified', deleted: 'changes.deleted' }

let imageSeq = 0
const nextImageId = () => `img-${Date.now().toString(36)}-${++imageSeq}`

/**
 * Composer, after Claude Code's: a status row (usage · changed files · runtime), then ONE rounded
 * box that holds the textarea and, inside it at the bottom, the control bar
 * `➕ | model · effort pill | 📎 chips … ⚡ permissions ▾ | ↑ send / ■ stop`. Enter sends,
 * Shift+Enter is a newline, ➕ offers "attach current file" and "add image" (file picker, paste or
 * drop), images render as thumbnail chips until sent. No hint line: the only text under the box is
 * the host's transient status note. Everything except the slash menu's highlight, the optimistic
 * picker choice and the ➕ menu lives in App / the store.
 */
export default function Composer({
  tab,
  settings,
  draft,
  images = [],
  imagePrompts = false,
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
  onAddImages,
  onRemoveImage,
  onSetPermissionMode,
  onToast,
}) {
  const t = useT()
  const [slashIndex, setSlashIndex] = useState(0)
  const [dismissedFor, setDismissedFor] = useState(null)
  // A choice made before the session exists is shown at once; cleared once the host echoes it.
  const [optimistic, setOptimistic] = useState({})
  const [menuOpen, setMenuOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef(null)

  const pickers = resolvePickers(tab, settings, optimistic)
  useEffect(() => {
    if (pickers.source === 'live') setOptimistic({})
  }, [pickers.source])
  useEffect(() => {
    const echoed = Object.entries(optimistic).filter(([id, value]) => tab?.pendingConfig?.[id] === value)
    if (echoed.length && echoed.length === Object.keys(optimistic).length) setOptimistic({})
    else if (echoed.length) setOptimistic(Object.fromEntries(Object.entries(optimistic).filter(([id]) => !(id in tab.pendingConfig))))
  }, [tab?.pendingConfig])

  // The ➕ menu closes on any pointer outside it or on Escape (the textarea's own Escape only
  // dismisses the slash menu; both can be open at once, so this listener lives on the document).
  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e) => {
      if (!e.target?.closest?.('.composer-add')) setMenuOpen(false)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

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

  const hasContent = draft.trim().length > 0 || images.length > 0
  const canSend = !disabled && hasContent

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
      if (hasContent && (!busy || parseSlash(draft))) onSubmit(draft)
    }
  }

  // ── images: file picker / paste / drop all funnel through validateImages (shared with the host) ──
  const rejectMessage = (r) =>
    r.reason === 'too-large'
      ? t('attach.imageTooLarge', { name: r.name, mb: IMAGE_MAX_BYTES / 1024 / 1024 })
      : r.reason === 'too-many'
        ? t('attach.tooManyImages', { n: IMAGE_MAX_COUNT })
        : r.reason === 'type'
          ? t('attach.imageBadType', { name: r.name })
          : t('attach.imageBadData', { name: r.name })

  const readImage = (file) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const url = String(reader.result ?? '')
        const comma = url.indexOf(',')
        resolve({ id: nextImageId(), name: file.name, mimeType: file.type.toLowerCase(), data: url.slice(comma + 1), size: file.size })
      }
      reader.onerror = () => reject(new Error(`read failed: ${file.name}`))
      reader.readAsDataURL(file)
    })

  const addFiles = async (fileList) => {
    const files = [...fileList].filter(Boolean)
    if (!files.length || disabled) return
    const pictures = files.filter((f) => IMAGE_MEDIA_TYPES.includes(String(f.type).toLowerCase()))
    const other = files.find((f) => !pictures.includes(f))
    if (other) onToast('warn', t('attach.imageBadType', { name: other.name }))
    if (!pictures.length) return
    let read
    try {
      read = await Promise.all(pictures.map(readImage))
    } catch (error) {
      onToast('warn', t('attach.imageBadData', { name: error.message.replace(/^read failed: /, '') }))
      return
    }
    const checked = validateImages([...images, ...read])
    if (!checked.ok) {
      onToast('warn', rejectMessage(checked))
      return
    }
    onAddImages(checked.images.slice(images.length))
  }

  const onPaste = (e) => {
    const files = [...(e.clipboardData?.items ?? [])]
      .filter((i) => i.kind === 'file')
      .map((i) => i.getAsFile())
      .filter(Boolean)
    if (!files.length) return // text paste → the textarea handles it
    e.preventDefault()
    void addFiles(files)
  }

  const onDragOver = (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return
    e.preventDefault() // without this VS Code would open the dropped file in an editor
    setDragging(true)
  }
  const onDrop = (e) => {
    if (!dragging) return
    e.preventDefault()
    setDragging(false)
    void addFiles(e.dataTransfer?.files ?? [])
  }

  const placeholder = disabled
    ? t('composer.placeholderDisabled')
    : busy
      ? t('composer.placeholderBusy')
      : t('composer.placeholder')
  // Companion plugin reachability: only the two degraded states are worth a mark (a dot with a tooltip, no text).
  const bridgeHint = bridge === 'disconnected' ? t('bridge.disconnected') : bridge === 'unavailable' ? t('bridge.unavailable') : null
  const files = changedFiles ?? []
  // One tooltip line per file: "+ added src/a.ts". Unknown kinds get no prefix.
  const tooltip = files
    .map((f) => {
      const key = CHANGE_KIND_KEY[f.kind]
      return `${key ? `${t(key)} ` : ''}${f.display ?? f.path}`
    })
    .join('\n')
  // Current file → this session (Claude Code style): a chip while attached; ➕ → "attach current file" re-enables it.
  const attach = tab?.attachActiveFile ?? true
  const attachChips = activeFile && attach ? fileChips(activeFile, t, () => onSetAttach(false)) : null
  const fileItem = !activeFile
    ? { label: t('attach.add'), about: t('attach.noFile'), disabled: true }
    : attach
      ? { label: t('attach.attached'), about: basename(activeFile.path), disabled: true }
      : { label: t('attach.add'), about: basename(activeFile.path), disabled: false }
  // While the pickers can only show a skeleton, the host's notice ("正在连接运行时以加载模型列表…") sits here.
  const note = pickers.waiting ? tab?.notice ?? null : null
  const pillStatus = pickers.model?.state === 'pending' ? 'pending' : pickers.model?.state === 'cached' ? 'cached' : 'live'
  const pillTitle = pillStatus === 'pending' ? t('picker.pending') : pillStatus === 'cached' ? t('picker.cached') : null
  const hasChips = Boolean(attachChips) || images.length > 0

  return (
    <div class="composer" data-composer data-dragging={dragging ? 'true' : 'false'} onDragOver={onDragOver} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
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
        {bridgeHint && <span class="bridge-dot" data-bridge={bridge} role="img" aria-label={bridgeHint} title={`${t('bridge.title')} · ${bridgeHint}`} />}
        {disabled && (
          <button class="btn btn-primary btn-sm" onClick={onNewSession}>
            {t('app.newSession')}
          </button>
        )}
      </div>
      <div class="composer-box" data-busy={busy ? 'true' : 'false'}>
        {menuOpen && (
          <div class="attach-menu" role="menu" aria-label={t('attach.menuTitle')}>
            <button class="attach-item" role="menuitem" data-action="attach-file" disabled={fileItem.disabled} onClick={() => { onSetAttach(true); setMenuOpen(false) }}>
              <span class="attach-item-icon" aria-hidden="true">📎</span>
              <span class="attach-item-text">
                <span class="attach-item-label">{fileItem.label}</span>
                <span class="attach-item-about">{fileItem.about}</span>
              </span>
            </button>
            <button class="attach-item" role="menuitem" data-action="attach-image" data-available={imagePrompts ? 'true' : 'false'} onClick={() => { setMenuOpen(false); fileInput.current?.click() }}>
              <span class="attach-item-icon" aria-hidden="true">🖼</span>
              <span class="attach-item-text">
                <span class="attach-item-label">{t('attach.image')}</span>
                <span class="attach-item-about">{imagePrompts ? t('attach.imageAbout') : t('attach.imageUnavailable')}</span>
              </span>
            </button>
          </div>
        )}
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
          onPaste={onPaste}
        />
        <div class="composer-bar">
          <div class="composer-bar-left">
            <button
              class="composer-add"
              data-action="attach-menu"
              title={t('attach.menuTitle')}
              aria-label={t('attach.menuTitle')}
              aria-haspopup="menu"
              aria-expanded={menuOpen ? 'true' : 'false'}
              disabled={disabled}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none" />
              </svg>
            </button>
            {pickers.waiting ? (
              <span class="model-pill" data-state="waiting" aria-disabled="true" title={t('config.model')}>
                <span class="skeleton-bar" aria-hidden="true" />
              </span>
            ) : pickers.model ? (
              <span class="model-pill" data-state={pillStatus} title={pillTitle ?? t('config.model')}>
                <Picker hideLabel option={pickers.model.option} list={pickers.model.list} value={pickers.model.value} state={pickers.model.state} onPick={(v) => pick('model', v)} openNonce={pickerRequest?.configId === 'model' ? pickerRequest.nonce : 0} />
                {pickers.effort && <span class="pill-sep" aria-hidden="true">·</span>}
                {pickers.effort && <Picker hideLabel option={pickers.effort.option} list={pickers.effort.list} value={pickers.effort.value} state={pickers.effort.state} onPick={(v) => pick('reasoning_effort', v)} openNonce={pickerRequest?.configId === 'reasoning_effort' ? pickerRequest.nonce : 0} />}
              </span>
            ) : null}
            {hasChips && <span class="bar-divider" aria-hidden="true" />}
            {attachChips}
            {images.map((img) => (
              <span class="chip chip-attach chip-image" data-attach-kind="image" key={img.id} title={img.name}>
                <img class="chip-thumb" src={`data:${img.mimeType};base64,${img.data}`} alt="" />
                <span class="chip-name">{img.name}</span>
                <button class="chip-x" aria-label={t('attach.removeImage', { name: img.name })} title={t('attach.removeImage', { name: img.name })} onClick={() => onRemoveImage(img.id)}>
                  ×
                </button>
              </span>
            ))}
          </div>
          <div class="composer-bar-right">
            {settings && <PermissionPicker value={settings.permissionMode} onChange={onSetPermissionMode} />}
            {busy ? (
              <button class="composer-send" data-busy="true" data-action="stop" onClick={onCancel} title={t('composer.stopTitle')} aria-label={t('composer.stopTitle')}>
                <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                  <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" />
                </svg>
              </button>
            ) : (
              <button class="composer-send" data-busy="false" data-action="send" disabled={!canSend} onClick={() => onSubmit(draft)} title={t('composer.sendTitle')} aria-label={t('composer.sendTitle')}>
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                  <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
      {note && (
        <div class="composer-note" role="status">
          {note}
        </div>
      )}
      <input
        ref={fileInput}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        hidden
        data-file-input
        onChange={(e) => {
          void addFiles(e.currentTarget.files ?? [])
          e.currentTarget.value = '' // the same file can be picked again
        }}
      />
    </div>
  )
}

/** "📎 <basename>" (tooltip: path · line) and, with a selection, "⧉ N lines · <basename>"; each with an × that detaches. */
function fileChips(file, t, onDetach) {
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
