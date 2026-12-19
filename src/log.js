/**
 * Tiny leveled logger with redaction. The extension host passes an OutputChannel sink;
 * tests pass an array collector. Nothing here touches `vscode`.
 */
const SENSITIVE_KEY = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i
const SENSITIVE_VALUE = /^(Bearer\s+\S+|sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/

/** Returns a copy of `value` with sensitive keys/values replaced by `[REDACTED]`. Cycles are cut. */
export function redact(value, seen = new WeakSet()) {
  if (typeof value === 'string') return SENSITIVE_VALUE.test(value.trim()) ? '[REDACTED]' : value
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.map((v) => redact(v, seen))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && SENSITIVE_KEY.test(k)) out[k] = '[REDACTED]'
    else if (v && typeof v === 'object' && 'rendered' in Object(v)) out[k] = '[Error]'
    else out[k] = redact(v, seen)
  }
  return out
}

export function format(line) {
  if (typeof line === 'string') return line
  try { return JSON.stringify(redact(line)) } catch { return String(line) }
}

/**
 * @param {{ sink?: (line: string, level: string) => void, trace?: boolean, prefix?: string }} options
 */
export function createLogger({ sink = ((l) => process.stderr.write(l + '\n')), trace = false, prefix = 'dsh-acp' } = {}) {
  const taps = new Set()
  let tracing = trace
  const write = (level, args) => {
    const stamp = new Date().toISOString().slice(11, 23)
    const line = `${stamp} [${level}] ${prefix}: ${args.map(format).join(' ')}`
    sink(line, level)
    for (const tap of taps) { try { tap(line, level) } catch { /* a tap must never break logging */ } }
  }
  return {
    info: (...a) => write('INFO', a),
    warn: (...a) => write('WARN', a),
    error: (...a) => write('ERROR', a),
    debug: (...a) => { if (tracing) write('DEBUG', a) },
    /** Protocol trace: only when enabled; payloads are redacted by `format`. */
    trace: (...a) => { if (tracing) write('TRACE', a) },
    get tracing() { return tracing },
    /** Toggle tracing at runtime (wired to the dshAcp.traceProtocol setting). */
    setTracing(value) { tracing = Boolean(value) },
    /** Observe every line (tests, "copy logs" commands). Returns an unsubscribe function. */
    tap(fn) { taps.add(fn); return () => taps.delete(fn) },
  }
}

/** Human-readable one-liner for any thrown value, with JSON-RPC details preserved. */
export function describeError(error) {
  if (!error) return 'unknown error'
  if (typeof error === 'string') return error
  const parts = [error.message ?? String(error)]
  const code = error.code ?? error.data?.code
  if (code !== undefined) parts.push(`(code ${code})`)
  const details = error.data?.details
  if (details && !parts[0].includes(String(details))) parts.push(String(details))
  return parts.join(' ')
}
