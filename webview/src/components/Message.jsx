import { splitBlocks, tokenizeInline } from '../markdown.js'

/** Map inline tokens to vnodes; `bold` recurses so `**see `x.ts`**` keeps its inner styling. */
function Inline({ segments, onOpenFile }) {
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

/**
 * `user` → right-aligned bubble (plain text); `assistant` → left, markdown-ish.
 * Unknown item kinds are not routed here (App ignores them for forward-compat).
 */
export default function Message({ item, onOpenFile }) {
  if (item.kind === 'user') {
    return (
      <div class="msg msg-user" data-id={item.id}>
        <div class="bubble">{item.text}</div>
      </div>
    )
  }
  return (
    <div class="msg msg-assistant" data-id={item.id} data-partial={item.partial ? 'true' : 'false'}>
      {splitBlocks(item.text).map((block, i) =>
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
      )}
      {item.partial && <span class="stream-cursor" aria-hidden="true" />}
    </div>
  )
}
