import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'preact/hooks'
import { FROM_HOST, FROM_WEBVIEW, QUESTION_STATUS, RUNTIME_STATE, TAB_STATUS, THEME } from '../../src/shared/protocol.js'
import { UI, activeTab as selectActiveTab, draftOf, imagesOf, filesOf, initialState, isThoughtCollapsed, isToolExpanded, reducer } from './state.js'
import { parseSlash } from './slash.js'
import { resolvePickers } from './pickers.js'
import { I18nContext, normalizeLocale, setLocale, translate } from './i18n/index.js'
import Banner from './components/Banner.jsx'
import Header from './components/Header.jsx'
import Message from './components/Message.jsx'
import Thought from './components/Thought.jsx'
import ToolCard from './components/ToolCard.jsx'
import PermissionCard from './components/PermissionCard.jsx'
import QuestionCard from './components/QuestionCard.jsx'
import Composer from './components/Composer.jsx'
import SessionPicker from './components/SessionPicker.jsx'

/** Keep following new content while the user is within this many px of the bottom. */
const NEAR_BOTTOM_PX = 80
const TOAST_MS = 4000

/** i18n keys for the composer's runtime chip. */
const RUNTIME_LABEL_KEY = {
  [RUNTIME_STATE.UNRESOLVED]: 'runtime.unresolved',
  [RUNTIME_STATE.STARTING]: 'runtime.starting',
  [RUNTIME_STATE.RECONNECTING]: 'runtime.reconnecting',
  [RUNTIME_STATE.STOPPED]: 'runtime.stopped',
  [RUNTIME_STATE.FAILED]: 'runtime.failed',
}

/** Non-default stop reasons, shown once the turn is over (`end_turn` is the silent default). */
const STOP_NOTE_KEY = {
  max_tokens: 'app.stopMaxTokens',
  refusal: 'app.stopRefusal',
  cancelled: 'app.stopCancelled',
}

/**
 * Layout: [header: wordmark · title ▾ · new/history] [runtime banner] [scrolling message stream]
 * [sticky permission card] [sticky question cards] [toasts] [composer]. The pending
 * permission and open questions render inline at their tool items and, while the
 * inline card is clipped, sticky above the composer (same handlers for both).
 */
export default function App({ vscode, subscribe }) {
  const [state, dispatch] = useReducer(reducer, undefined, () => restoreDrafts(initialState(), vscode))
  const post = useCallback((msg) => vscode?.postMessage(msg), [vscode])
  const toast = useCallback((level, text) => dispatch({ type: FROM_HOST.TOAST, level, text }), [])
  // UI language follows `settings.locale` from every snapshot; children read it via I18nContext.
  const locale = normalizeLocale(state.settings?.locale)
  setLocale(locale) // module-level copy for callers outside the tree (main.jsx, tests)
  const t = (key, params) => translate(locale, key, params)

  // Effective theme: the persisted setting when explicit, otherwise VS Code's theme kind
  // (observed live). Written as data-dsh-theme on the wrapper (declaratively) and on <html>
  // (before paint) so body/scrollbars follow; the token blocks key off that attribute.
  const vscodeKind = useVscodeThemeKind()
  const themeSetting = state.settings?.theme ?? THEME.AUTO
  const effectiveTheme = themeSetting === THEME.DARK || themeSetting === THEME.LIGHT ? themeSetting : vscodeKind
  useLayoutEffect(() => {
    document.documentElement.dataset.dshTheme = effectiveTheme
  }, [effectiveTheme])

  useEffect(() => subscribe((msg) => dispatch({ type: UI.HOST_MESSAGE, msg })), [subscribe])

  // Drafts survive a webview dispose/restore (hide + show the view) through VS Code's
  // state API — UI-local persistence, not part of the wire protocol.
  useEffect(() => {
    vscode?.setState?.({ drafts: state.ui.drafts })
  }, [vscode, state.ui.drafts])

  // Toasts are transient: dismiss the oldest one after TOAST_MS.
  useEffect(() => {
    if (state.toasts.length === 0) return
    const id = state.toasts[0].id
    const timer = setTimeout(() => dispatch({ type: UI.TOAST_DISMISS, id }), TOAST_MS)
    return () => clearTimeout(timer)
  }, [state.toasts])

  const tab = selectActiveTab(state)
  const tabId = tab?.tabId ?? null
  // Images picked/pasted in this tab, not yet sent (UI-local like the draft; cleared on submit).
  const images = tabId ? imagesOf(state, tabId) : []
  // Files picked through "添加文件…", not yet sent (workspace-relative paths; the host reads them at send time).
  const files = tabId ? filesOf(state, tabId) : []
  const imagePrompts = state.settings?.imagePrompts === true
  const permission = tab?.permissions?.[0] ?? null
  const questions = Array.isArray(tab?.questions) ? tab.questions : []
  const openQuestions = questions.filter((q) => q.status === QUESTION_STATUS.OPEN)
  const changedFiles = Array.isArray(tab?.changedFiles) ? tab.changedFiles : []
  // Latest live `activeFile` message wins; before one arrives, the snapshot's settings.activeFile.
  const activeFile = state.activeFile !== undefined ? state.activeFile : state.settings?.activeFile ?? null
  // While the pickers can only show a skeleton, the host's notice moves under the composer.
  const pickersWaiting = resolvePickers(tab, state.settings).waiting
  const busy = tab?.status === TAB_STATUS.STREAMING || tab?.status === TAB_STATUS.AWAITING_PERMISSION
  const runtime = state.runtime
  // Without a banner the runtime state would be invisible; a chip in the composer covers it.
  const runtimeLabelKey = runtime ? RUNTIME_LABEL_KEY[runtime.state] : null
  const runtimeLabel = runtimeLabelKey && runtime.state !== RUNTIME_STATE.READY && !runtime.banner ? t(runtimeLabelKey) : null
  const remember = permission ? Boolean(state.ui.remember[permission.requestId]) : false

  const setDraft = (text) => tabId && dispatch({ type: UI.SET_DRAFT, tabId, text })
  const setRemember = (value) => permission && dispatch({ type: UI.SET_REMEMBER, requestId: permission.requestId, value })

  /** Same closure for the inline and the sticky card. "Remember" only means auto-allow, so it is never sent with a reject. */
  const answer = useCallback(
    (option) => {
      if (!permission || !tabId) return
      post({
        type: FROM_WEBVIEW.PERMISSION,
        tabId,
        requestId: permission.requestId,
        optionId: option.optionId,
        rememberKind: option.kind === 'allow_once' && remember,
      })
    },
    [post, permission, tabId, remember],
  )

  const openFile = useCallback(
    (ref) => post({ type: FROM_WEBVIEW.OPEN_FILE, path: ref.path, ...(ref.line ? { line: ref.line } : {}) }),
    [post],
  )
  /** Answers one `ask_user_question`: `answers` is `[{ id, selected, custom? }]`, one per question. */
  const answerQuestion = useCallback(
    (question, answers) => {
      if (!tabId) return
      post({ type: FROM_WEBVIEW.ANSWER_QUESTION, tabId, requestId: question.requestId, answers })
    },
    [post, tabId],
  )

  /** `/model <value>` sets directly when the value (or name) matches; otherwise the picker opens. */
  const applyConfig = (configId, arg) => {
    const option = tab?.config?.options?.find((o) => o.id === configId)
    if (!option) {
      toast('warn', t('app.configNone', { name: t(configId === 'model' ? 'config.model' : 'config.effort') }))
      return
    }
    if (!arg) {
      dispatch({ type: UI.REQUEST_PICKER, configId })
      return
    }
    const q = arg.toLowerCase()
    const hit = option.options?.find((o) => String(o.value).toLowerCase() === q || String(o.name).toLowerCase() === q)
    if (hit) post({ type: FROM_WEBVIEW.SET_CONFIG, tabId, configId, value: hit.value })
    else {
      toast('warn', t('app.configUnknown', { name: t(configId === 'model' ? 'config.model' : 'config.effort'), value: arg }))
      dispatch({ type: UI.REQUEST_PICKER, configId })
    }
  }

  /** Slash commands never reach the host (protocol §Webview → host); everything else is a `prompt`. */
  const submit = (raw) => {
    const text = (raw ?? '').trim()
    if (!tab || (!text && !images.length && !files.length)) return
    const slash = parseSlash(text)
    if (!slash) {
      post({ type: FROM_WEBVIEW.PROMPT, tabId, text, images: images.map(({ mimeType, data, name }) => ({ mimeType, data, name })), files: files.map(({ path }) => ({ path })) })
      setDraft('')
      dispatch({ type: UI.CLEAR_IMAGES, tabId })
      dispatch({ type: UI.CLEAR_FILES, tabId })
      return
    }
    setDraft('')
    switch (slash.name) {
      case '/new':
        post({ type: FROM_WEBVIEW.NEW_SESSION })
        return
      case '/close':
        post({ type: FROM_WEBVIEW.CLOSE_SESSION, tabId })
        return
      case '/cancel':
        post({ type: FROM_WEBVIEW.CANCEL, tabId })
        return
      case '/resume':
        dispatch({ type: UI.SET_SESSION_PICKER, open: true })
        return
      case '/model':
        applyConfig('model', slash.arg)
        return
      case '/effort':
        applyConfig('reasoning_effort', slash.arg)
        return
      case '/compact':
        post({ type: FROM_WEBVIEW.COMPACT, tabId })
        return
      default:
        return
    }
  }

  const streamRef = useRef(null)
  const inlinePermissionRef = useRef(null)
  const stickyPermissionRef = useRef(null)
  const inlineQuestionRef = useRef(null)
  // The sticky card is a fallback: it renders only while the inline card is clipped by
  // the stream's scrollport (IntersectionObserver, threshold 1; no IO → always shown).
  const inlineFullyVisible = useFullyVisible(inlinePermissionRef, streamRef, 'permission-sticky', Boolean(permission), permission?.requestId)
  // Same fallback for open questions: the first open inline card is observed; when it is
  // clipped, all open questions are stacked above the composer (several at once is rare).
  const firstOpenQuestion = openQuestions[0] ?? null
  const questionInlineFullyVisible = useFullyVisible(inlineQuestionRef, streamRef, 'question-sticky', Boolean(firstOpenQuestion), firstOpenQuestion?.requestId)

  // --- auto-scroll: only while the user is already near the bottom ---
  const stick = useRef(true)
  const scrollToBottom = () => {
    const el = streamRef.current
    if (el) el.scrollTop = el.scrollHeight
  }
  const onStreamScroll = () => {
    const el = streamRef.current
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
  }
  const items = tab?.items
  useLayoutEffect(() => {
    if (stick.current) scrollToBottom()
  }, [items, permission, questions, tab?.status, inlineFullyVisible, questionInlineFullyVisible])
  // Switching tabs always lands on the latest message.
  useLayoutEffect(() => {
    stick.current = true
    scrollToBottom()
  }, [tabId])

  const renderItem = (item) => {
    switch (item.kind) {
      case 'user':
      case 'assistant':
        return <Message key={item.id} item={item} onOpenFile={openFile} />
      case 'thought':
        return (
          <Thought
            key={item.id}
            item={item}
            collapsed={isThoughtCollapsed(state, item)}
            onToggle={() => dispatch({ type: UI.SET_THOUGHT, id: item.id, collapsed: !isThoughtCollapsed(state, item) })}
          />
        )
      case 'tool':
        return (
          <ToolCard
            key={item.id}
            item={item}
            expanded={isToolExpanded(state, item)}
            onToggle={() => dispatch({ type: UI.SET_TOOL, id: item.id, expanded: !isToolExpanded(state, item) })}
          />
        )
      default:
        return null // unknown item kind → ignore (forward-compat)
    }
  }

  const permissionCard = (sticky) => (
    <PermissionCard
      key={`permission-${permission.requestId}`}
      permission={permission}
      sticky={sticky}
      remember={remember}
      onRemember={setRemember}
      onAnswer={answer}
    />
  )
  // Stable key so the observed DOM node survives patches and tab switches.
  // Only called while `permission` exists (inside streamContent), like permissionCard.
  const inlineCard = () => (
    <div class="permission-inline" key="permission-inline" ref={inlinePermissionRef}>
      {permissionCard(false)}
    </div>
  )
  /** Inline question card; the first open one is the observed node for the sticky fallback. */
  const questionCard = (q) => (
    <div class="question-inline" key={`question-${q.requestId}`} ref={q === firstOpenQuestion ? inlineQuestionRef : null}>
      <QuestionCard question={q} onAnswer={(answers) => answerQuestion(q, answers)} onOpenFile={openFile} />
    </div>
  )

  const streamContent = () => {
    if (!tab) {
      return (
        <div class="empty">
          <span>{t('app.noSession')}</span>
          <button class="btn btn-primary" onClick={() => post({ type: FROM_WEBVIEW.NEW_SESSION })}>
            {t('app.newSession')}
          </button>
        </div>
      )
    }
    const nodes = []
    let placed = !permission // the card sits right after its own tool item…
    const placedQuestions = new Set()
    for (const item of tab.items ?? []) {
      const node = renderItem(item)
      if (node) nodes.push(node)
      if (!placed && item.kind === 'tool' && item.toolCallId === permission.toolCallId) {
        placed = true
        nodes.push(inlineCard())
      }
      if (item.kind === 'tool') {
        for (const q of questions) {
          if (q.callId && q.callId === item.toolCallId && !placedQuestions.has(q.requestId)) {
            placedQuestions.add(q.requestId)
            nodes.push(questionCard(q))
          }
        }
      }
    }
    if (!placed) nodes.push(inlineCard()) // …or at the end when the item is gone
    for (const q of questions) if (!placedQuestions.has(q.requestId)) nodes.push(questionCard(q)) // no / unknown tool item → end
    const note =
      tab.status === TAB_STATUS.ERROR
        ? { level: 'error', text: tab.error || t('app.errorGeneric') }
        : tab.status === TAB_STATUS.DISCONNECTED
          ? { level: 'info', text: t('app.disconnected') }
          : tab.status === TAB_STATUS.IDLE && tab.lastStopReason && tab.lastStopReason !== 'end_turn'
            ? { level: 'info', text: STOP_NOTE_KEY[tab.lastStopReason] ? t(STOP_NOTE_KEY[tab.lastStopReason]) : t('app.stopGeneric', { reason: tab.lastStopReason }) }
            : null
    if (note) {
      nodes.push(
        <div class="notice" data-level={note.level} role={note.level === 'error' ? 'alert' : 'status'} key={`note-${note.text}`}>
          {note.text}
        </div>,
      )
    }
    // Host-side informational line ("Reconnected.", "Session resumed…") — always last
    // (unless the composer shows it under its skeleton).
    if (tab.notice && !pickersWaiting) nodes.push(<div class="notice-line" key="tab-notice">{tab.notice}</div>)
    if (nodes.length === 0) {
      nodes.push(
        <div class="empty" key="empty">
          <span>{t('app.emptyTitle')}</span>
          <span class="empty-hint">{t('app.emptyHint')}</span>
        </div>,
      )
    }
    return nodes
  }

  const closePicker = () => dispatch({ type: UI.SET_SESSION_PICKER, open: false })

  return (
    <I18nContext.Provider value={locale}>
    <div class="app" data-dsh-theme={effectiveTheme}>
      <Header
        tabs={state.tabs}
        activeTabId={tabId}
        theme={effectiveTheme}
        themeSetting={themeSetting}
        onToggleTheme={() => post({ type: FROM_WEBVIEW.SET_THEME, theme: effectiveTheme === THEME.DARK ? THEME.LIGHT : THEME.DARK })}
        onNewSession={() => post({ type: FROM_WEBVIEW.NEW_SESSION })}
        onOpenHistory={() => dispatch({ type: UI.SET_SESSION_PICKER, open: true })}
      />
      {runtime?.banner && <Banner banner={runtime.banner} onAction={(id) => post({ type: 'bannerAction', id })} />}
      <div class="stream" data-stream ref={streamRef} role="log" aria-label={t('app.streamLabel')} onScroll={onStreamScroll}>
        {streamContent()}
      </div>
      {permission && !inlineFullyVisible && (
        <div class="permission-sticky" ref={stickyPermissionRef}>
          {permissionCard(true)}
        </div>
      )}
      {firstOpenQuestion && !questionInlineFullyVisible && (
        <div class="question-sticky">
          {openQuestions.map((q) => (
            <QuestionCard key={q.requestId} question={q} sticky onAnswer={(answers) => answerQuestion(q, answers)} onOpenFile={openFile} />
          ))}
        </div>
      )}
      {state.toasts.length > 0 && (
        <div class="toasts" aria-live="polite">
          {state.toasts.map((item) => (
            <div class="toast" data-level={item.level} key={item.id} role={item.level === 'error' ? 'alert' : 'status'}>
              <span class="toast-text">{item.text}</span>
              <button class="toast-close" aria-label={t('app.toastDismiss')} onClick={() => dispatch({ type: UI.TOAST_DISMISS, id: item.id })}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <Composer
        tab={tab}
        draft={tabId ? draftOf(state, tabId) : ''}
        disabled={!tab}
        busy={busy}
        runtimeLabel={runtimeLabel}
        pickerRequest={state.ui.pickerRequest}
        settings={state.settings}
        changedFiles={changedFiles}
        activeFile={activeFile}
        onOpenChanged={() => changedFiles[0] && post({ type: FROM_WEBVIEW.OPEN_FILE, path: changedFiles[0].path })}
        bridge={runtime?.bridge ?? null}
        onDraft={setDraft}
        onSubmit={submit}
        onCancel={() => tabId && post({ type: FROM_WEBVIEW.CANCEL, tabId })}
        onConfig={(configId, value) => tabId && post({ type: FROM_WEBVIEW.SET_CONFIG, tabId, configId, value })}
        onNewSession={() => post({ type: FROM_WEBVIEW.NEW_SESSION })}
        onSetAttach={(attach) => tabId && post({ type: FROM_WEBVIEW.SET_ATTACH_ACTIVE_FILE, tabId, attach })}
        images={images}
        files={files}
        imagePrompts={imagePrompts}
        onAddImages={(added) => tabId && dispatch({ type: UI.ADD_IMAGES, tabId, images: added })}
        onRemoveImage={(id) => tabId && dispatch({ type: UI.REMOVE_IMAGE, tabId, id })}
        onPickFiles={() => tabId && post({ type: FROM_WEBVIEW.PICK_FILES, tabId })}
        onRemoveFile={(path) => tabId && dispatch({ type: UI.REMOVE_FILE, tabId, path })}
        onSetPermissionMode={(mode) => post({ type: FROM_WEBVIEW.SET_PERMISSION_MODE, mode })}
        onToast={toast}
      />
      {state.ui.sessionPickerOpen && (
        <SessionPicker
          sessions={state.sessions}
          tabs={state.tabs}
          onActivate={(id) => post({ type: FROM_WEBVIEW.SET_ACTIVE_TAB, tabId: id })}
          onResume={(sessionId) => post({ type: FROM_WEBVIEW.RESUME_SESSION, sessionId })}
          onCloseTab={(id) => post({ type: FROM_WEBVIEW.CLOSE_SESSION, tabId: id })}
          onDelete={(sessionId) => post({ type: FROM_WEBVIEW.DELETE_SESSION, sessionId })}
          onDeleteAll={() => post({ type: FROM_WEBVIEW.DELETE_ALL_SESSIONS })}
          onNew={() => post({ type: FROM_WEBVIEW.NEW_SESSION })}
          onClose={closePicker}
          onRefresh={() => post({ type: FROM_WEBVIEW.REFRESH_SESSIONS })}
        />
      )}
    </div>
    </I18nContext.Provider>
  )
}

/** VS Code's theme kind, live: re-read when VS Code switches themes while the setting is 'auto'. */
function useVscodeThemeKind() {
  const read = () => (document.body?.dataset.vscodeThemeKind === 'dark' || document.body?.classList.contains('vscode-dark') ? THEME.DARK : THEME.LIGHT)
  const [kind, setKind] = useState(read)
  useEffect(() => {
    const update = () => setKind(read())
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-vscode-theme-kind', 'class'] })
    return () => observer.disconnect()
  }, [])
  return kind
}

/** Drafts saved through `vscode.setState` before a dispose/restore come back as-is. */
function restoreDrafts(state, vscode) {
  const saved = vscode?.getState?.()
  if (saved && typeof saved === 'object' && saved.drafts && typeof saved.drafts === 'object') state.ui.drafts = { ...saved.drafts }
  return state
}

/**
 * True while `targetRef` (the inline permission card) is fully inside `rootRef`'s
 * scrollport — the sticky card renders whenever this is false.
 *
 * Measured by an IntersectionObserver on the stream (threshold 1; sub-pixel rounding
 * can report 0.99x, hence the tolerance) plus the stream's `scroll` events, because a
 * single threshold never reports scrolls that stay inside the clipped range.
 *
 * Hysteresis guard: the sticky card takes height away from the stream, so near the
 * bottom the inline card can be clipped *because* the sticky is shown and would never
 * become "fully visible" again. When the stream is at its maximum scroll and the card
 * would fit in the stream as it is with the sticky hidden (app height minus every other
 * child), we treat it as visible: hiding the sticky (plus the auto-scroll effect keeping
 * the view at the bottom) does reveal it in full. A card taller than that keeps its
 * sticky copy, which is height-bounded (styles.css) so the composer stays visible.
 *
 * Without IntersectionObserver the measurement still runs on scroll events; if the
 * target cannot be measured at all the card counts as not visible (sticky shown).
 */
function useFullyVisible(targetRef, rootRef, stickySelector, enabled, key) {
  const [fully, setFully] = useState(true)
  useEffect(() => {
    if (!enabled) {
      setFully(true)
      return
    }
    const target = targetRef.current
    const root = rootRef.current
    if (!target || !root) {
      setFully(false)
      return
    }
    const measure = () => {
      const r = root.getBoundingClientRect()
      const t = target.getBoundingClientRect()
      const clipTop = r.top - t.top // > 0: clipped by the stream's top edge
      const clipBottom = t.bottom - r.bottom // > 0: clipped by the stream's bottom edge
      let fully = clipTop <= 0.5 && clipBottom <= 0.5 && t.left >= r.left - 0.5 && t.right <= r.right + 0.5
      if (!fully && root.scrollTop + root.clientHeight >= root.scrollHeight - 1) {
        const app = root.parentElement
        let others = 0
        for (const el of app.children) {
          if (el === root || el.classList.contains(stickySelector)) continue
          if (getComputedStyle(el).position === 'absolute') continue // e.g. the session modal
          others += el.getBoundingClientRect().height
        }
        const streamIfHidden = app.clientHeight - others
        const trailing = root.scrollHeight - (t.top - r.top + root.scrollTop + t.height) // content after the card
        fully = t.height + trailing <= streamIfHidden + 0.5
      }
      setFully(fully)
    }
    measure()
    root.addEventListener('scroll', measure, { passive: true })
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(measure, { root, threshold: 1 })
    observer?.observe(target)
    return () => {
      root.removeEventListener('scroll', measure)
      observer?.disconnect()
    }
  }, [enabled, targetRef, rootRef, stickySelector, key]) // key: the observed node is re-created per request
  return fully
}
