import Markdown from './Markdown.jsx'
import { useT } from '../i18n/index.js'

/**
 * `user` → right-aligned bubble (plain text) with attachment markers under it
 * (Claude Code style: "📎 path" / "⧉ Selected N lines · path" / "🖼 name", tooltip = full path);
 * an image-only message renders its markers without an empty bubble;
 * `assistant` → left, markdown-ish (Markdown.jsx). Unknown item kinds are not routed
 * here (App ignores them for forward-compat).
 */
export default function Message({ item, onOpenFile }) {
  const t = useT()
  if (item.kind === 'user') {
    const attachments = Array.isArray(item.attachments) ? item.attachments : []
    return (
      <div class="msg msg-user" data-id={item.id} data-attachments={attachments.length}>
        {item.text ? <div class="bubble">{item.text}</div> : null}
        {attachments.length > 0 && (
          <div class="msg-attachments">
            {attachments.map((a, i) => (
              <span class="attachment" key={`${a.path}-${i}`} data-kind={a.kind} title={a.path}>
                {a.kind === 'selection'
                  ? t('attach.selectedMarker', { n: a.lines ?? 0, path: a.path })
                  : a.kind === 'image'
                    ? t('attach.imageMarker', { name: a.path })
                    : t('attach.fileMarker', { path: a.path })}
              </span>
            ))}
          </div>
        )}
      </div>
    )
  }
  return (
    <div class="msg msg-assistant" data-id={item.id} data-partial={item.partial ? 'true' : 'false'}>
      <Markdown text={item.text} onOpenFile={onOpenFile} />
      {item.partial && <span class="stream-cursor" aria-hidden="true" />}
    </div>
  )
}
