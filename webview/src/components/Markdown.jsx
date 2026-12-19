import { splitBlocks, tokenizeInline } from '../markdown.js'

/** Map inline tokens to vnodes; `bold` recurses so `**see `x.ts`**` keeps its inner styling. */
export function Inline({ segments, onOpenFile }) {
  return segments.map((s, i) => {
    switch (s.type) {
      case 'code':
        return <code key={i}>{s.text}</code>
      case 'bold':
        return (
          <strong key={i}>
            <Inline segments={s.children} onOpenFile={onOpenFile} />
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
          <button
            key={i}
            class="path-link"
            title={`Open ${s.path}${s.line ? `:${s.line}` : ''}`}
            onClick={() => onOpenFile(s)}
          >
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
  return <Inline segments={tokenizeInline(text)} onOpenFile={onOpenFile} />
}

/**
 * Block-level "markdown-ish" rendering of an agent/authored text: fenced code
 * blocks (an unterminated one is still streaming) and text blocks with inline
 * tokens. Used for assistant messages, question text, details and plans.
 */
export default function Markdown({ text, onOpenFile }) {
  return splitBlocks(text).map((block, i) =>
    block.type === 'code' ? (
      <div class="codeblock" key={i}>
        <div class="codeblock-head">
          <span>{block.lang || 'text'}</span>
          {block.open && <span class="codeblock-streaming">receiving…</span>}
        </div>
        <pre>
          <code>{block.code}</code>
        </pre>
      </div>
    ) : (
      <div class="md-text" key={i}>
        <Inline segments={tokenizeInline(block.text)} onOpenFile={onOpenFile} />
      </div>
    ),
  )
}
