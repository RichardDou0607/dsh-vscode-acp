/**
 * Slash commands are parsed inside the webview; the host never sees slash text
 * (docs/webview-protocol.md). Pure helpers — App maps the result onto messages.
 */
import { SLASH_COMMANDS } from '../../src/shared/protocol.js'

/**
 * Parse a composer value into a known command, or `null` when it must be sent as
 * plain text (unknown `/x`, or not a slash command at all).
 * @returns {null | { name: '/new', arg: string }}
 */
export function parseSlash(text) {
  const m = /^\/([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec((text ?? '').trim())
  if (!m) return null
  const name = '/' + m[1].toLowerCase()
  return SLASH_COMMANDS.some((c) => c.name === name) ? { name, arg: (m[2] ?? '').trim() } : null
}

/**
 * Commands matching the slash word being typed (`/mo` → `/model`). Returns `[]`
 * once a space follows the command, i.e. while the user types an argument.
 */
export function matchCommands(text) {
  const m = /^\/([A-Za-z]*)$/.exec(text ?? '')
  if (!m) return []
  const q = m[1].toLowerCase()
  return SLASH_COMMANDS.filter((c) => c.name.slice(1).startsWith(q))
}
