import katex from 'katex'
import { renderMarkdown, tokenizeInline } from '../markdown.js'
import { useT } from '../i18n/index.js'

/**
 * KaTeX → MathML. Chromium renders MathML natively, so no KaTeX stylesheet, fonts or inline styles
 * are needed (the webview CSP stays as strict as it is). A formula KaTeX cannot parse falls back to
 * its source in a code span instead of an error.
 */
export function mathHtml(tex, display) {
  try {
    return katex.renderToString(String(tex ?? ''), { output: 'mathml', displayMode: Boolean(display), throwOnError: true, trust: false, strict: 'ignore' })
  } catch {
    return null
  }
}

/** Map inline tokens to vnodes; `bold`/`em`/`del` recurse so `**see `x.ts`**` keeps its inner styling. */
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
      case 'em':
        return (
          <em key={i}>
            <Inline segments={s.children} onOpenFile={onOpenFile} t={t} />
          </em>
        )
      case 'del':
        return (
          <del key={i}>
            <Inline segments={s.children} onOpenFile={onOpenFile} t={t} />
          </del>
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
      case 'br':
        return <br key={i} />
      case 'math':
        return <MathNode key={i} tex={s.tex} display={s.display} />
      default:
        return s.text ?? ''
    }
  })
}

function MathNode({ tex, display }) {
  const html = mathHtml(tex, display)
  if (html === null) return <code class="math-fallback">{tex}</code>
  // KaTeX output is generated from the formula with `trust: false`; only MathML comes back.
  return <span class={display ? 'math math-display' : 'math'} data-display={display ? 'true' : 'false'} dangerouslySetInnerHTML={{ __html: html }} />
}

/** Inline-only rendering (for option descriptions, labels…). Returns a fragment array. */
export function InlineMarkdown({ text, onOpenFile }) {
  const t = useT()
  return <Inline segments={tokenizeInline(text)} onOpenFile={onOpenFile} t={t} />
}

/** Block-level rendering of a message: blocks from `renderMarkdown` mapped to vnodes. */
function Block({ node, onOpenFile, t }) {
  switch (node.type) {
    case 'code':
      return (
        <div class="codeblock">
          <div class="codeblock-head">
            <span>{node.lang || t('markdown.langText')}</span>
            {node.open && <span class="codeblock-streaming">{t('markdown.receiving')}</span>}
          </div>
          <pre>
            <code>{node.code}</code>
          </pre>
        </div>
      )
    case 'heading': {
      const Tag = `h${node.depth}`
      return (
        <Tag class={`md-h md-h${node.depth}`}>
          <Inline segments={node.inline} onOpenFile={onOpenFile} t={t} />
        </Tag>
      )
    }
    case 'paragraph':
      return node.inline.length ? (
        <div class="md-text">
          <Inline segments={node.inline} onOpenFile={onOpenFile} t={t} />
        </div>
      ) : null
    case 'list': {
      const Tag = node.ordered ? 'ol' : 'ul'
      return (
        <Tag class="md-list" start={node.ordered && Number.isInteger(node.start) ? node.start : undefined}>
          {node.items.map((item, i) => (
            <li class="md-item" data-task={item.checked === null ? undefined : 'true'} key={i}>
              {item.checked !== null && <input type="checkbox" class="md-checkbox" checked={item.checked} disabled readOnly aria-label={item.checked ? t('markdown.taskDone') : t('markdown.taskTodo')} />}
              <Blocks nodes={item.blocks} onOpenFile={onOpenFile} t={t} />
            </li>
          ))}
        </Tag>
      )
    }
    case 'table':
      return (
        <div class="md-table-wrap">
          <table class="md-table">
            <thead>
              <tr>
                {node.header.map((cell, i) => (
                  <th key={i} data-align={node.align[i] ?? undefined} scope="col">
                    <Inline segments={cell} onOpenFile={onOpenFile} t={t} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {node.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c} data-align={node.align[c] ?? undefined}>
                      <Inline segments={cell} onOpenFile={onOpenFile} t={t} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    case 'blockquote':
      return (
        <blockquote class="md-blockquote">
          <Blocks nodes={node.blocks} onOpenFile={onOpenFile} t={t} />
        </blockquote>
      )
    case 'hr':
      return <hr class="md-hr" />
    case 'math':
      return <MathNode tex={node.tex} display />
    default:
      return null
  }
}

function Blocks({ nodes, onOpenFile, t }) {
  return nodes.map((node, i) => <Block node={node} onOpenFile={onOpenFile} t={t} key={i} />)
}

/**
 * Block-level markdown of an agent/authored text: fenced code blocks (an unterminated one is still
 * streaming), headings, lists and task lists, tables, blockquotes, horizontal rules, inline math and
 * display math. Used for assistant messages, question text, details and plans.
 */
export default function Markdown({ text, onOpenFile }) {
  const t = useT()
  return <Blocks nodes={renderMarkdown(text)} onOpenFile={onOpenFile} t={t} />
}
