import Markdown from './Markdown.jsx'

/**
 * `user` → right-aligned bubble (plain text); `assistant` → left, markdown-ish
 * (Markdown.jsx). Unknown item kinds are not routed here (App ignores them for
 * forward-compat).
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
      <Markdown text={item.text} onOpenFile={onOpenFile} />
      {item.partial && <span class="stream-cursor" aria-hidden="true" />}
    </div>
  )
}
