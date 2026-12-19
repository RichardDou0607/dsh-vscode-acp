/**
 * PermissionPolicy — turns `session/request_permission` into UI cards (PLAN D-6).
 *
 *  - The agent only ever offers `allow_once` / `reject_once`; "allow for this session" is
 *    implemented here by remembering the tool *title* per session (kind is always `other`).
 *  - Answers are idempotent by `requestId`: a second answer for the same request is ignored
 *    and a second `decide()` for the same id returns the same promise.
 *  - `cancelAll()` resolves pending requests with `cancelled` when a turn is cancelled or
 *    the runtime goes away, so the SDK handler never leaks.
 */
import { PERMISSION_MODE } from '../shared/protocol.js'

const isAllow = (o) => o.kind === 'allow_once' || o.kind === 'allow_always'

export class PermissionPolicy {
  constructor({ mode = PERMISSION_MODE.ASK } = {}) {
    this.mode = mode
    /** @type {Map<string, { sessionId, title, options, promise, resolve, settled }>} requestId → pending */
    this.pending = new Map()
    /** @type {Map<string, Set<string>>} sessionId → allowed tool titles */
    this.allowed = new Map()
  }

  setMode(mode) { this.mode = mode }

  allowedTitles(sessionId) { return this.allowed.get(sessionId) ?? new Set() }

  /**
   * Decide (or park) a permission request. Resolves with `{ outcome, optionId }`.
   * @param {{ requestId: string, sessionId: string, title: string, options: {optionId:string, kind:string}[] }} request
   */
  decide(request) {
    const key = String(request.requestId)
    const existing = this.pending.get(key)
    if (existing) return existing.promise

    const allow = request.options.find(isAllow)
    // `auto` mode (explicitly enabled by the user, surfaced as a banner) skips the card entirely.
    if (allow && this.mode === PERMISSION_MODE.AUTO) {
      this.#remember(request.sessionId, request.title)
      return Promise.resolve({ outcome: 'selected', optionId: allow.optionId })
    }
    // Auto-allow only when this session already learned the title; the mode decides whether
    // an *answer* is remembered (see answer()), never whether to skip asking in the first place.
    if (allow && this.allowedTitles(request.sessionId).has(request.title)) {
      return Promise.resolve({ outcome: 'selected', optionId: allow.optionId })
    }
    if (!allow) {
      // Only rejection is on the table; nothing to ask the user.
      const reject = request.options.find((o) => o.kind === 'reject_once') ?? request.options[0]
      return Promise.resolve(reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' })
    }

    let resolve
    const promise = new Promise((r) => { resolve = r })
    this.pending.set(key, { sessionId: request.sessionId, title: request.title, options: request.options, promise, resolve, settled: false })
    return promise
  }

  /**
   * Answer a parked request. `rememberKind` (or the allowSameKind mode) records the title.
   * @returns {boolean} true when a pending request was answered
   */
  answer({ requestId, optionId, rememberKind = false }) {
    const key = String(requestId)
    const p = this.pending.get(key)
    if (!p || p.settled) return false
    p.settled = true
    this.pending.delete(key)
    const chosen = p.options.find((o) => String(o.optionId) === String(optionId))
    if (chosen && isAllow(chosen) && (rememberKind || this.mode !== PERMISSION_MODE.ASK)) this.#remember(p.sessionId, p.title)
    p.resolve(chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' })
    return true
  }

  #remember(sessionId, title) {
    if (!this.allowed.has(sessionId)) this.allowed.set(sessionId, new Set())
    this.allowed.get(sessionId).add(title)
  }

  /** Resolve every pending request (optionally one session) as cancelled. Returns how many. */
  cancelAll(sessionId = null) {
    let n = 0
    for (const [key, p] of [...this.pending]) {
      if (sessionId && p.sessionId !== sessionId) continue
      p.settled = true
      this.pending.delete(key)
      p.resolve({ outcome: 'cancelled' })
      n += 1
    }
    return n
  }

  forgetSession(sessionId) {
    this.allowed.delete(sessionId)
    return this.cancelAll(sessionId)
  }
}
