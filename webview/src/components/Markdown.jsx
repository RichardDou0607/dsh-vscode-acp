import { splitBlocks, tokenizeInline } from '../markdown.js'
import { useT } from '../i18n/index.js'

/** Map inline tokens to vnodes; `bold` recurses so `**see `x.ts`**` keeps its inner styling. */
export function Inline({ segments, onOpenFile, t }) {
  return segments.map((s, i) => {
    switch (s.type) {
      case 'code':
        return <code key={i}>{s.text}</code>
      case 'bold':
        return (
          <strong key={i}>
            <Inline segments={s.children} onOpenFile={onOpenFile} t={t} />
          </strong>
        )
      case 'link':
        return (
          <a key={i} href={s.href} target="_blank" rel="noopener noreferrer">
            {s.text}
          </a>
        )
      case 'path':
        return (
          <button key={i} class="path-link" title={t('message.openPath', { path: s.line ? `${s.path}:${s.line}` : s.path })} onClick={() => onOpenFile(s)}>
            {s.raw}
          </button>
        )
      default:
        return s.text ?? ''
    }
  })
}

/** Inline-only rendering (for option descriptions, labels…). Returns a fragment array. */
export function InlineMarkdown({ text, onOpenFile }) {
  const t = useT()
  return <Inline segments={tokenizeInline(text)} onOpenFile={onOpenFile} t={t} />
}

/**
 * Block-level "markdown-ish" rendering of an agent/authored text: fenced code
 * blocks (an unterminated one is still streaming) and text blocks with inline
 * tokens. Used for assistant messages, question text, details and plans.
 */
export default function Markdown({ text, onOpenFile }) {
  const t = useT()
  return splitBlocks(text).map((block, i) =>
    block.type === 'code' ? (
      <div class="codeblock" key={i}>
        <div class="codeblock-head">
          <span>{block.lang || t('markdown.langText')}</span>
          {block.open && <span class="codeblock-streaming">{t('markdown.receiving')}</span>}
        </div>
        <pre>
          <code>{block.code}</code>
        </pre>
      </div>
    ) : (
      <div class="md-text" key={i}>
        <Inline segments={tokenizeInline(block.text)} onOpenFile={onOpenFile} t={t} />
      </div>
    ),
  )
}
