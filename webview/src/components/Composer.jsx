import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { IMAGE_MAX_BYTES, IMAGE_MAX_COUNT, IMAGE_MEDIA_TYPES, validateImages } from '../../../src/shared/images.js'
import { matchCommands, parseSlash } from '../slash.js'
import { resolvePickers } from '../pickers.js'
import { useT } from '../i18n/index.js'
import UsageBar from './UsageBar.jsx'
import ModelMenu from './ModelMenu.jsx'
import PermissionMenu, { nextPermissionMode } from './PermissionMenu.jsx'

/** Tooltip line prefix per `changedFiles[].kind` (glyph + localized verb). */
const CHANGE_KIND_KEY = { added: 'changes.added', modified: 'changes.modified', deleted: 'changes.deleted' }
/** Width reserved for the "+N" overflow chip until it has been measured once. */
const PLUS_CHIP_FALLBACK_WIDTH = 44
const CHIP_GAP = 8

let imageSeq = 0
const nextImageId = () => `img-${Date.now().toString(36)}-${++imageSeq}`

/**
 * Composer, after Claude Code's: a status row (usage · changed files · runtime), then ONE rounded
 * box that holds the textarea and, inside it at the bottom, the control bar
 * `➕ | model · effort pill | 📎 chips … ⚡ permissions ▾ | ↑ send / ■ stop`. Enter sends,
 * Shift+Enter is a newline, ➕ offers "attach current file" and "add image" (file picker, paste or
 * drop), images render as thumbnail chips until sent. No hint line: the only text under the box is
 * the host's transient status note. "添加文件…" asks the host for a workspace multi-select and
 * shows every picked file as a 📄 chip (sent as `<ide_opened_file>` blocks; the host inlines small
 * text files, larger or binary ones travel by path).
 *
 * The bar NEVER wraps (feedback: long model names and many attachments must stay on one line):
 * the pill shrinks with ellipsized selects, and the attachment viewport renders only the chips
 * that fit — the rest collapse into a "+N" chip (and a count badge on ➕); the ➕ menu lists every
 * attachment with its own ×. Everything else (slash highlight, optimistic picker choice, ➕ menu)
 * is UI-local; host-owned data lives in App / the store.
 */
export default function Composer({
  tab,
  settings,
  draft,
  images = [],
  files = [],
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
  onPickFiles,
  onRemoveFile,
  onSetPermissionMode,
  onToast,
}) {
  const t = useT()
  const [slashIndex, setSlashIndex] = useState(0)
  const [dismissedFor, setDismissedFor] = useState(null)
  // A choice made before the session exists is shown at once; cleared once the host echoes it.
  const [optimistic, setOptimistic] = useState({})
  /** Which composer menu is open: 'attach' (➕) | 'model' (pill, /model, /effort) | 'mode' (⚡) | null. One at a time. */
  const [menu, setMenu] = useState(null)
  const menuOpen = menu === 'attach'
  const closeMenu = () => setMenu(null)
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef(null)
  const viewport = useRef(null)
  const measureRow = useRef(null)
  /** How many attachment chips fit on the bar (clamped before paint from the hidden measuring row). */
  const [visibleChips, setVisibleChips] = useState(0)
  /** Whether the "+N" chip itself fits once the visible chips are placed (else the ➕ badge alone carries the count). */
  const [plusFits, setPlusFits] = useState(false)
  const visibleRef = useRef(0)
  const plusRef = useRef(false)
  const chipWidths = useRef(new Map())

  const pickers = resolvePickers(tab, settings, optimistic)
  useEffect(() => {
    if (pickers.source === 'live') setOptimistic({})
  }, [pickers.source])
  useEffect(() => {
    const echoed = Object.entries(optimistic).filter(([id, value]) => tab?.pendingConfig?.[id] === value)
    if (echoed.length && echoed.length === Object.keys(optimistic).length) setOptimistic({})
    else if (echoed.length) setOptimistic(Object.fromEntries(Object.entries(optimistic).filter(([id]) => !(id in tab.pendingConfig))))
  }, [tab?.pendingConfig])

  // The open menu closes on any pointer outside it (trigger + panel carry the same data-menu) or on
  // Escape (the textarea's own Escape only dismisses the slash menu; both can be open at once, so
  // this listener lives on the document).
  useEffect(() => {
    if (!menu) return
    const onDown = (e) => {
      if (!e.target?.closest?.(`[data-menu="${menu}"]`)) setMenu(null)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setMenu(null)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu])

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

  const hasContent = draft.trim().length > 0 || images.length > 0 || files.length > 0
  const canSend = !disabled && hasContent

  const onKeyDown = (e) => {
    if (e.isComposing || e.keyCode === 229) return // an IME confirmation must not send
    // Shift+Tab cycles the permission mode (Claude Code's message-box shortcut); Tab alone keeps its
    // slash-completion meaning and never moves focus out of the composer while a menu is open.
    if (e.key === 'Tab' && e.shiftKey && settings && !commands.length) {
      e.preventDefault()
      onSetPermissionMode(nextPermissionMode(settings.permissionMode))
      return
    }
    if (e.key === 'Tab' && menu) e.preventDefault()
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
    // validateImages returns normalized copies (name/mimeType/data only): re-attach the chip id and
    // size from the read files, otherwise every chip would share `id: undefined` and dedupe away.
    onAddImages(read.map((file, i) => ({ ...file, name: checked.images[images.length + i].name })))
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
  const changed = changedFiles ?? []
  // One tooltip line per file: "+ added src/a.ts". Unknown kinds get no prefix.
  const tooltip = changed
    .map((f) => {
      const key = CHANGE_KIND_KEY[f.kind]
      return `${key ? `${t(key)} ` : ''}${f.display ?? f.path}`
    })
    .join('\n')
  // Current file → this session (Claude Code style): chips while attached; ➕ → "attach current file" re-enables it.
  const attach = tab?.attachActiveFile ?? true
  const detachFile = () => onSetAttach(false)
  // Attachments in bar order: the current file (and its selection), then the images.
  const attachments = []
  if (activeFile && attach) {
    attachments.push({
      key: `file:${activeFile.path}`,
      icon: '📎',
      name: basename(activeFile.path),
      title: t('attach.fileTip', { path: activeFile.path, line: activeFile.line }),
      remove: detachFile,
      removeLabel: t('attach.remove'),
    })
    if (activeFile.hasSelection) {
      attachments.push({
        key: `selection:${activeFile.path}`,
        icon: '⧉',
        name: t('attach.selectionChip', { n: activeFile.selectionLines ?? 0, name: basename(activeFile.path) }),
        title: t('attach.fileTip', { path: activeFile.path, line: activeFile.line }),
        remove: detachFile,
        removeLabel: t('attach.remove'),
      })
    }
  }
  for (const img of images) {
    attachments.push({
      key: `image:${img.id}`,
      icon: '🖼',
      name: img.name,
      title: img.name,
      thumbnail: `data:${img.mimeType};base64,${img.data}`,
      remove: () => onRemoveImage(img.id),
      removeLabel: t('attach.removeImage', { name: img.name }),
    })
  }
  for (const file of files) {
    attachments.push({
      key: `picked:${file.path}`,
      icon: '📄',
      name: file.name,
      title: file.path,
      remove: () => onRemoveFile(file.path),
      removeLabel: t('attach.removeFile', { name: file.name }),
    })
  }
  const attachmentKeys = attachments.map((a) => a.key).join('\n')
  const hiddenCount = Number.isFinite(visibleChips) ? Math.max(0, attachments.length - visibleChips) : 0
  const fileItem = !activeFile
    ? { label: t('attach.add'), about: t('attach.noFile'), disabled: true }
    : attach
      ? { label: t('attach.attached'), about: basename(activeFile.path), disabled: true }
      : { label: t('attach.add'), about: basename(activeFile.path), disabled: false }
  // While the pickers can only show a skeleton, the host's notice ("正在连接运行时以加载模型列表…") sits here.
  const note = pickers.waiting ? tab?.notice ?? null : null
  const pillStatus = pickers.model?.state === 'pending' ? 'pending' : pickers.model?.state === 'cached' ? 'cached' : 'live'

  // ── chip overflow: a hidden measuring row always holds EVERY chip, so widths are known up front;
  // the visible viewport then renders only what fits (never wraps) and folds the rest into "+N" ──
  useLayoutEffect(() => {
    const row = measureRow.current
    const el = viewport.current
    if (!row || !el) return
    const apply = (count, withPlus, defer) => {
      if (count === visibleRef.current && withPlus === plusRef.current) return
      visibleRef.current = count
      plusRef.current = withPlus
      // Observer deliveries defer a frame so the re-render never lands inside them ("RO loop").
      if (defer) requestAnimationFrame(() => { setVisibleChips(count); setPlusFits(withPlus) })
      else { setVisibleChips(count); setPlusFits(withPlus) }
    }
    const compute = (defer) => {
      for (const child of row.children) {
        const key = child.dataset.chipKey
        if (key) chipWidths.current.set(key, child.getBoundingClientRect().width)
      }
      const available = el.clientWidth
      let used = 0
      let count = 0
      for (const a of attachments) {
        const w = chipWidths.current.get(a.key)
        if (w === undefined) break
        const next = used + (count ? CHIP_GAP : 0) + w
        if (next > available + 0.5) break
        used = next
        count++
      }
      if (count < attachments.length) {
        const plus = chipWidths.current.get('__plus') ?? PLUS_CHIP_FALLBACK_WIDTH
        while (count > 0 && used + CHIP_GAP + plus > available + 0.5) {
          used -= chipWidths.current.get(attachments[count - 1].key) + (count > 1 ? CHIP_GAP : 0)
          count--
        }
        // At count 0 the "+N" chip may still not fit (the box is at its limit stop): drop it, keep the badge.
        apply(count, used + (count ? CHIP_GAP : 0) + plus <= available + 0.5, defer)
        return
      }
      apply(count, false, defer)
    }
    compute(false) // the measuring row is complete → clamp before paint
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => compute(true))
    observer?.observe(el)
    return () => observer?.disconnect()
  }, [attachmentKeys, attachments.length])
  const shown = attachments.slice(0, visibleChips)
  const showPlus = hiddenCount > 0 && plusFits
  const showDivider = attachments.length > 0 && (shown.length > 0 || showPlus)
  /** One attachment chip; used by the visible viewport and by the hidden measuring row alike. */
  const renderChip = (a) => (
    <span
      class="chip chip-attach"
      data-attach-kind={a.thumbnail ? 'image' : a.icon === '⧉' ? 'selection' : 'file'}
      data-attach-source={a.key.startsWith('picked:') ? 'picked' : undefined}
      data-chip-key={a.key}
      key={a.key}
      title={a.title}
    >
      {a.thumbnail ? <img class="chip-thumb" src={a.thumbnail} alt="" /> : <span aria-hidden="true">{a.icon}</span>}
      <span class="chip-name">{a.name}</span>
      <button class="chip-x" aria-label={a.removeLabel} title={a.removeLabel} onClick={a.remove}>
        ×
      </button>
    </span>
  )

  return (
    <div class="composer" data-composer data-dragging={dragging ? 'true' : 'false'} onDragOver={onDragOver} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
      <div class="composer-toolbar">
        {tab?.usage ? <UsageBar usage={tab.usage} /> : <span class="spacer" />}
        {changed.length > 0 && (
          <button class="chip chip-changed" data-changed-files={changed.length} title={tooltip} onClick={onOpenChanged}>
            {t(changed.length === 1 ? 'chip.changedOne' : 'chip.changedMany', { n: changed.length })}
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
      <div class="composer-box" data-busy={busy ? 'true' : 'false'} data-attachments={attachments.length} data-hidden-attachments={hiddenCount}>
        {/* the measuring row lives inside the box as a zero-size clip: every chip at its natural width, never painted */}
        {attachments.length > 0 && (
          <div class="chip-measure" ref={measureRow} aria-hidden="true">
            {attachments.map(renderChip)}
            <span class="chip chip-attach chip-plus" data-chip-key="__plus">
              +{Math.max(attachments.length - 1, 1)}
            </span>
          </div>
        )}
        {menuOpen && (
          <div class="attach-menu" role="menu" aria-label={t('attach.menuTitle')} data-menu="attach">
            {attachments.length > 0 && (
              <>
                <div class="attach-menu-heading" role="presentation">{t('attach.attachedList', { n: attachments.length })}</div>
                {attachments.map((a) => (
                  <div class="attach-item attach-item-attachment" role="menuitem" key={a.key} data-chip-key={a.key} title={a.title}>
                    <span class="attach-item-icon" aria-hidden="true">{a.icon}</span>
                    <span class="attach-item-text">
                      <span class="attach-item-label">{a.name}</span>
                    </span>
                    <button class="attach-item-x" aria-label={a.removeLabel} title={a.removeLabel} onClick={a.remove}>
                      ×
                    </button>
                  </div>
                ))}
                <div class="attach-menu-sep" role="separator" />
              </>
            )}
            <button class="attach-item" role="menuitem" data-action="attach-file" disabled={fileItem.disabled} onClick={() => { onSetAttach(true); closeMenu() }}>
              <span class="attach-item-icon" aria-hidden="true">📎</span>
              <span class="attach-item-text">
                <span class="attach-item-label">{fileItem.label}</span>
                <span class="attach-item-about">{fileItem.about}</span>
              </span>
            </button>
            <button class="attach-item" role="menuitem" data-action="pick-files" onClick={() => { closeMenu(); onPickFiles() }}>
              <span class="attach-item-icon" aria-hidden="true">📄</span>
              <span class="attach-item-text">
                <span class="attach-item-label">{t('attach.addFiles')}</span>
                <span class="attach-item-about">{t('attach.filesAbout')}</span>
              </span>
            </button>
            <button class="attach-item" role="menuitem" data-action="attach-image" data-available={imagePrompts ? 'true' : 'false'} onClick={() => { closeMenu(); fileInput.current?.click() }}>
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
              data-menu="attach"
              data-badge={hiddenCount > 0 ? String(hiddenCount) : undefined}
              title={t('attach.menuTitle')}
              aria-label={t('attach.menuTitle')}
              aria-haspopup="menu"
              aria-expanded={menuOpen ? 'true' : 'false'}
              disabled={disabled}
              onClick={() => setMenu((m) => (m === 'attach' ? null : 'attach'))}
            >
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none" />
              </svg>
              {hiddenCount > 0 && <span class="add-badge" aria-hidden="true">{hiddenCount}</span>}
            </button>
            {pickers.waiting ? (
              <span class="model-pill" data-state="waiting" aria-disabled="true" title={t('config.model')}>
                <span class="skeleton-bar" aria-hidden="true" />
              </span>
            ) : pickers.model ? (
              <ModelMenu
                model={{ list: pickers.model.list, value: pickers.model.value }}
                effort={pickers.effort ? { list: pickers.effort.list, value: pickers.effort.value } : null}
                state={pillStatus}
                onPick={(configId, value) => {
                  pick(configId, value)
                  if (configId === 'model') closeMenu() // the choice is done; effort picks keep the menu open for cycling
                }}
                open={menu === 'model'}
                onToggle={(open) => setMenu(open ? 'model' : null)}
                openNonce={pickerRequest ? pickerRequest.nonce : 0}
                focusSection={pickerRequest?.configId === 'reasoning_effort' ? 'effort' : 'model'}
              />
            ) : null}
            {showDivider && <span class="bar-divider" aria-hidden="true" />}
            {attachments.length > 0 && (
              <div class="chips-viewport" ref={viewport} data-visible={shown.length} data-hidden={hiddenCount}>
                {shown.map(renderChip)}
                {showPlus && (
                  <button class="chip chip-attach chip-plus" data-chip-key="__plus" data-action="attach-menu" title={t('attach.moreTip', { n: hiddenCount })} onClick={() => setMenu('attach')}>
                    +{hiddenCount}
                  </button>
                )}
              </div>
            )}
          </div>
          <div class="composer-bar-right">
            {settings && <PermissionMenu value={settings.permissionMode} onChange={onSetPermissionMode} open={menu === 'mode'} onToggle={(open) => setMenu(open ? 'mode' : null)} />}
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

function basename(p) {
  if (!p) return ''
  const parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}
