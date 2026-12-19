import { useState } from 'preact/hooks'
import Markdown, { InlineMarkdown } from './Markdown.jsx'
import { useT } from '../i18n/index.js'
import { QUESTION_STATUS } from '../../../src/shared/protocol.js'

/** Details longer than this start collapsed (a tap expands them). */
const LONG_DETAIL = 280

/**
 * One `ask_user_question` request (docs/webview-protocol.md `question`). Rendered
 * inline at its tool card and — while the inline one is clipped — sticky above
 * the composer (App decides; `sticky` only switches the data attribute/accent).
 *
 * Open cards: a generic list (radio / checkbox options + "Other…" free text) or,
 * for `intent.kind` approval / plan-review, the intent's own buttons. Answered and
 * expired cards collapse to muted one-liners without controls.
 *
 * `onAnswer(answers)` posts `answerQuestion`; answers are `[{ id, selected, custom? }]`.
 * UI copy comes from the i18n tables; question/option/intent text comes from the host.
 */
export default function QuestionCard({ question, sticky = false, onAnswer, onOpenFile }) {
  const t = useT()
  const where = sticky ? 'sticky' : 'inline'
  const intent = question.intent

  if (question.status === QUESTION_STATUS.EXPIRED) {
    return (
      <div class="question-done" data-question={where} data-status={QUESTION_STATUS.EXPIRED} data-request={question.requestId}>
        {t('question.expired')}
      </div>
    )
  }
  if (question.status === QUESTION_STATUS.ANSWERED) {
    return (
      <div class="question-done" data-question={where} data-status={QUESTION_STATUS.ANSWERED} data-request={question.requestId}>
        {t('question.answered', { summary: summaryOf(question) })}
      </div>
    )
  }
  if (intent && (intent.kind === 'approval' || intent.kind === 'plan-review')) {
    return <IntentQuestion question={question} intent={intent} where={where} onAnswer={onAnswer} onOpenFile={onOpenFile} />
  }
  return <ListQuestion question={question} where={where} onAnswer={onAnswer} onOpenFile={onOpenFile} />
}

/** "Option B / custom text" per answer, joined with "; ". */
function summaryOf(question) {
  const answers = Array.isArray(question.answer) ? question.answer : []
  if (answers.length === 0) return ''
  return answers
    .map((a) => [...(a.selected ?? []), ...(a.custom ? [a.custom] : [])].join(' / '))
    .filter((s) => s !== '')
    .join('; ')
}

function Head({ title, kind }) {
  return (
    <div class="question-head" data-kind={kind ?? 'question'}>
      <span class="question-badge" aria-hidden="true">
        ?
      </span>
      <span class="question-title">{title}</span>
    </div>
  )
}

/** Generic card: one fieldset per question; submit enabled once every question has a selection or custom text. */
function ListQuestion({ question, where, onAnswer, onOpenFile }) {
  const t = useT()
  const questions = Array.isArray(question.questions) ? question.questions : []
  const [selected, setSelected] = useState({}) // question id → selected labels
  const [custom, setCustom] = useState({}) // question id → "Other…" text

  const toggle = (q, label) =>
    setSelected((s) => {
      const current = s[q.id] ?? []
      const next = q.multiSelect ? (current.includes(label) ? current.filter((l) => l !== label) : [...current, label]) : [label]
      return { ...s, [q.id]: next }
    })

  const ready = questions.every((q) => (selected[q.id]?.length ?? 0) > 0 || (custom[q.id] ?? '').trim() !== '')

  const submit = (e) => {
    e.preventDefault()
    if (!ready) return
    onAnswer(
      questions.map((q) => {
        const text = (custom[q.id] ?? '').trim()
        return { id: q.id, selected: selected[q.id] ?? [], ...(text ? { custom: text } : {}) }
      }),
    )
  }

  return (
    <form class="question-card" data-question={where} data-status={QUESTION_STATUS.OPEN} data-request={question.requestId} onSubmit={submit}>
      <Head title={question.intent?.display?.title ?? t('question.title')} />
      {questions.map((q, i) => (
        <fieldset class="question-item" key={q.id} data-index={i}>
          {q.header && <legend class="question-header">{q.header}</legend>}
          <div class="question-text">
            <Markdown text={q.question ?? ''} onOpenFile={onOpenFile} />
          </div>
          {q.detail && <Detail text={q.detail} onOpenFile={onOpenFile} />}
          <div class="question-options" role={q.multiSelect ? 'group' : 'radiogroup'} aria-label={q.header ?? q.question ?? t('question.optionsLabel')}>
            {(q.options ?? []).map((o) => (
              <label class="question-option" key={o.label}>
                <input
                  type={q.multiSelect ? 'checkbox' : 'radio'}
                  name={`${question.requestId}:${q.id}`}
                  checked={(selected[q.id] ?? []).includes(o.label)}
                  onChange={() => toggle(q, o.label)}
                />
                <span class="question-option-body">
                  <span class="question-option-label">
                    <InlineMarkdown text={o.label} onOpenFile={onOpenFile} />
                  </span>
                  {o.description && (
                    <span class="question-option-desc">
                      <InlineMarkdown text={o.description} onOpenFile={onOpenFile} />
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
          <input
            class="question-input"
            type="text"
            aria-label={t('question.otherLabel')}
            placeholder={t('question.other')}
            value={custom[q.id] ?? ''}
            onInput={(e) => setCustom((c) => ({ ...c, [q.id]: e.currentTarget.value }))}
          />
        </fieldset>
      ))}
      <div class="question-actions">
        <button class="btn btn-primary" type="submit" disabled={!ready}>
          {t('question.answer')}
        </button>
      </div>
    </form>
  )
}

/**
 * `approval` / `plan-review` intents: the intent's own approve (and reject) buttons
 * replace the generic list. The first question's `detail` is the plan for plan-review.
 * "Remember" follows DSH's own encoding: `intent.remember.approve` / `.reject` are option
 * labels, and the service validates them like any other selection — so ticking the box selects
 * the remember variant of the chosen action instead of the plain one (no extra wire field).
 */
function IntentQuestion({ question, intent, where, onAnswer, onOpenFile }) {
  const t = useT()
  const [remember, setRemember] = useState(false)
  const q = question.questions?.[0] ?? null
  const submit = (label) => {
    const remembered = remember && intent.remember ? (label === intent.approve ? intent.remember.approve : label === intent.reject ? intent.remember.reject : null) : null
    onAnswer([{ id: q?.id ?? '', selected: [remembered ?? label] }])
  }
  const title = intent.display?.title ?? (intent.kind === 'plan-review' ? t('question.reviewPlan') : t('question.approvalRequired'))
  const rememberLabel = intent.remember?.label ?? t('question.remember')

  return (
    <form
      class="question-card question-intent"
      data-question={where}
      data-status={QUESTION_STATUS.OPEN}
      data-kind={intent.kind}
      data-request={question.requestId}
      onSubmit={(e) => {
        e.preventDefault()
        submit(intent.approve)
      }}
    >
      <Head title={title} kind={intent.kind} />
      {q?.question && (
        <div class="question-text">
          <Markdown text={q.question} onOpenFile={onOpenFile} />
        </div>
      )}
      {q?.detail && intent.kind === 'plan-review' && (
        <div class="question-plan" data-plan="true">
          <Markdown text={q.detail} onOpenFile={onOpenFile} />
        </div>
      )}
      {q?.detail && intent.kind !== 'plan-review' && <Detail text={q.detail} onOpenFile={onOpenFile} />}
      <div class="question-actions">
        <button type="button" class="btn btn-primary" onClick={() => submit(intent.approve)}>
          {intent.approve}
        </button>
        {intent.reject && (
          <button type="button" class="btn btn-secondary" onClick={() => submit(intent.reject)}>
            {intent.reject}
          </button>
        )}
      </div>
      {intent.remember && (
        <label class="perm-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.currentTarget.checked)} />
          {rememberLabel}
        </label>
      )}
    </form>
  )
}

/** Context text; long or multi-line details start collapsed behind a toggle. */
function Detail({ text, onOpenFile }) {
  const t = useT()
  const long = text.length > LONG_DETAIL || text.includes('\n')
  const [open, setOpen] = useState(!long)
  if (!long) {
    return (
      <div class="question-detail">
        <Markdown text={text} onOpenFile={onOpenFile} />
      </div>
    )
  }
  return (
    <div class="question-detail" data-open={open ? 'true' : 'false'}>
      <button type="button" class="question-detail-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? t('question.hideDetails') : t('question.showDetails')}
      </button>
      {open && <Markdown text={text} onOpenFile={onOpenFile} />}
    </div>
  )
}
