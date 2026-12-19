import { useState } from 'preact/hooks'
import { matchCommands, parseSlash } from '../slash.js'
import UsageBar from './UsageBar.jsx'
import Picker from './Picker.jsx'

/**
 * Composer: usage bar, changed-files chip, model/effort pickers, textarea (Enter sends,
 * Shift+Enter is a newline), slash autocomplete, the bridge hint and the Send/Stop
 * button. Everything except the slash menu's highlight lives in App / the store.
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
  onOpenSessions,
  onOpenChanged,
}) {
  const [slashIndex, setSlashIndex] = useState(0)
  const [dismissedFor, setDismissedFor] = useState(null)

  const commands = disabled || dismissedFor === draft ? [] : matchCommands(draft)
  const index = Math.min(slashIndex, Math.max(0, commands.length - 1))
  const exact = commands.some((c) => c.name === draft.trim())
  const config = tab?.config
  const model = config?.options?.find((o) => o.id === 'model')
  const effort = config?.options?.find((o) => o.id === 'reasoning_effort')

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
    ? 'Start a session to chat'
    : busy
      ? 'The agent is working… you can keep typing'
      : 'Ask something… (type / for commands)'
  // Companion plugin reachability: only the two degraded states are worth a word.
  const bridgeHint = bridge === 'disconnected' ? 'questions unavailable' : bridge === 'unavailable' ? 'companion plugin not installed' : null
  const files = changedFiles ?? []

  return (
    <div class="composer" data-composer>
      <div class="composer-toolbar">
        {tab?.usage ? <UsageBar usage={tab.usage} /> : <span class="spacer" />}
        {files.length > 0 && (
          <button
            class="chip chip-changed"
            data-changed-files={files.length}
            title={files.map((f) => f.display ?? f.path).join('\n')}
            onClick={onOpenChanged}
          >
            {files.length} file{files.length === 1 ? '' : 's'} changed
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
        {disabled ? (
          <button class="btn btn-primary btn-sm" onClick={onNewSession}>
            New session
          </button>
        ) : (
          <button class="btn btn-secondary btn-sm" onClick={onOpenSessions} title="Resume a previous session (/resume)">
            Resume
          </button>
        )}
      </div>
      <div class="composer-input-wrap">
        {commands.length > 0 && (
          <div class="slash-menu" role="listbox" aria-label="Slash commands">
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
          aria-label="Message"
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
          <span class="bridge-hint" data-bridge={bridge} title="Companion plugin (questions and changed files)">
            {bridgeHint}
          </span>
        )}
        <span class="composer-hint">Enter to send · Shift+Enter for newline</span>
        {busy ? (
          <button class="btn btn-stop" onClick={onCancel} title="Stop the current turn (/cancel)">
            <span class="stop-glyph" aria-hidden="true" />
            Stop
          </button>
        ) : (
          <button class="btn btn-primary btn-send" disabled={disabled || !draft.trim()} onClick={() => onSubmit(draft)}>
            Send
            <span class="send-glyph" aria-hidden="true">
              ↵
            </span>
          </button>
        )}
      </div>
    </div>
  )
}
