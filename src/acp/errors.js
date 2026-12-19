/**
 * Error taxonomy for the ACP layer. Every failure surfaced to the controller carries a
 * `kind` so the UI can say the right thing (PLAN D-17 for the single-writer case).
 *
 * Codes follow the SDK's `RequestError` constructors:
 *   -32601 method not found · -32800 request cancelled · -32002 resource/session not found
 *   -32022 unsupported protocol · -32000 auth required · -32603 internal error (DSH wraps
 *   domain errors here and puts the reason in `data.details`).
 */
export const ERROR_KIND = Object.freeze({
  DISCONNECTED: 'disconnected',
  SINGLE_WRITER: 'single-writer',
  METHOD_NOT_FOUND: 'method-not-found',
  NOT_FOUND: 'not-found',
  CANCELLED: 'cancelled',
  TIMEOUT: 'timeout',
  AUTH: 'auth',
  PROTOCOL: 'protocol',
  RUNTIME: 'runtime',
})

const SINGLE_WRITER = /already owned by an active write handle/i

export class AcpError extends Error {
  /**
   * @param {string} kind  one of ERROR_KIND
   * @param {string} message
   * @param {{ code?: number|null, details?: string|null, cause?: unknown }} [extra]
   */
  constructor(kind, message, extra = {}) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined)
    this.name = 'AcpError'
    this.kind = kind
    this.code = extra.code ?? null
    this.details = extra.details ?? null
  }
}

/** Human message for the UI (English; the controller localizes where needed). */
export function userMessage(error) {
  switch (error.kind) {
    case ERROR_KIND.SINGLE_WRITER: return 'This session is open in the desktop app or another window. Close it there, then resume it here.'
    case ERROR_KIND.DISCONNECTED: return 'Runtime disconnected. Reconnecting…'
    case ERROR_KIND.TIMEOUT: return 'The runtime did not answer in time.'
    case ERROR_KIND.METHOD_NOT_FOUND: return `The runtime does not support this operation (${error.details ?? 'unknown method'}).`
    case ERROR_KIND.NOT_FOUND: return 'That session no longer exists on the runtime.'
    case ERROR_KIND.AUTH: return 'The runtime requires authentication.'
    case ERROR_KIND.PROTOCOL: return `Protocol mismatch: ${error.message}`
    case ERROR_KIND.CANCELLED: return 'Cancelled.'
    default: return error.details ? `${error.message} — ${error.details}` : error.message
  }
}

/** Normalize any thrown value into an AcpError. */
export function classifyError(error) {
  if (error instanceof AcpError) return error
  const code = error?.code ?? error?.data?.code ?? null
  const message = error?.message ?? String(error)
  const details = typeof error?.data?.details === 'string' ? error.data.details
    : typeof error?.data === 'string' ? error.data
    : typeof error?.details === 'string' ? error.details : null
  const text = `${message} ${details ?? ''}`

  if (SINGLE_WRITER.test(text)) return new AcpError(ERROR_KIND.SINGLE_WRITER, message, { code, details, cause: error })
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return new AcpError(ERROR_KIND.TIMEOUT, message, { code, details, cause: error })
  if (code === -32601) return new AcpError(ERROR_KIND.METHOD_NOT_FOUND, message, { code, details: details ?? error?.data?.method ?? null, cause: error })
  if (code === -32800) return new AcpError(ERROR_KIND.CANCELLED, message, { code, details, cause: error })
  if (code === -32002) return new AcpError(ERROR_KIND.NOT_FOUND, message, { code, details, cause: error })
  if (code === -32022) return new AcpError(ERROR_KIND.PROTOCOL, message, { code, details, cause: error })
  if (code === -32000) return new AcpError(ERROR_KIND.AUTH, message, { code, details, cause: error })
  if (/closed|disconnect|EPIPE|ENOENT|stdin|stream/i.test(message)) return new AcpError(ERROR_KIND.DISCONNECTED, message, { code, details, cause: error })
  return new AcpError(ERROR_KIND.RUNTIME, message, { code, details, cause: error })
}
