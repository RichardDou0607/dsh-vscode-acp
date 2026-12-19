/**
 * DiffReviewManager — the `openDiff` half of PLAN D-12. A proposal is a virtual document on the
 * `dsh-diff` scheme shown in a native diff tab against the file on disk; `open()` blocks until the
 * user decides:
 *
 *   Accept (command)          → write the (possibly user-edited) text to disk → FILE_SAVED + path, tab closes
 *   Reject (command)          → DIFF_REJECTED + tab name, nothing written, tab closes
 *   tab closed by the user    → DIFF_REJECTED + tab name, nothing written
 *   timeout                   → DIFF_TIMEOUT + tab name, nothing written, tab closes
 *
 *   no decision within ~55 s  → DIFF_PENDING + tab name (the tab stays open; the tool call must return
 *                                before DSH's 60 s MCP timeout). The agent then waits with `getDiffResult`.
 *   timeout (30 min)          → DIFF_TIMEOUT + tab name, nothing written, tab closes
 *
 * Only one live review per target path: opening a new proposal for the same path rejects the old one.
 */
import * as vscode from 'vscode'

export const DIFF_SCHEME = 'dsh-diff'
const EMPTY_QUERY = 'empty'
export const DIFF_TIMEOUT_MS = 30 * 60_000
/** DSH's MCP client gives up after 60 s (REQUEST_TIMEOUT); hand control back just before that. */
export const DIFF_PENDING_AFTER_MS = 55_000
export const DIFF_RESULT_WAIT_MS = 55_000

export class DiffReviewManager {
  /** @param {{ log: object, timeoutMs?: number, pendingAfterMs?: number, resultWaitMs?: number, onAccepted?: (absPath: string, text: string) => void }} options */
  constructor({ log, timeoutMs = DIFF_TIMEOUT_MS, pendingAfterMs = DIFF_PENDING_AFTER_MS, resultWaitMs = DIFF_RESULT_WAIT_MS, onAccepted = () => {} }) {
    this.log = log
    this.timeoutMs = timeoutMs
    this.pendingAfterMs = pendingAfterMs
    this.resultWaitMs = resultWaitMs
    this.onAccepted = onAccepted
    /** @type {Map<string, any>} modified Uri.toString() → live review */
    this.reviews = new Map()
    /** @type {Map<string, any>} tabName → live review */
    this.byName = new Map()
    /** Content of settled reviews whose tab may still be rendering. */
    this.ghost = new Map()
    /** Final decision of recently settled reviews by tab name (getDiffResult after the fact). */
    this.decided = new Map()
    this.seq = 0
    this.disposables = [
      vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, {
        provideTextDocumentContent: (uri) => this.#contentFor(uri),
      }),
      vscode.window.tabGroups.onDidChangeTabs((e) => this.#onTabsChanged(e)),
    ]
  }

  #contentFor(uri) {
    if (uri.query === EMPTY_QUERY) return ''
    const live = this.reviews.get(uri.toString())
    if (live) return live.newFileContents
    return this.ghost.get(uri.toString()) ?? ''
  }

  /** @returns {Promise<{ status: 'FILE_SAVED'|'DIFF_REJECTED'|'DIFF_TIMEOUT', detail: string }>} */
  async open({ oldAbs, newAbs, newFileContents, tabName }) {
    for (const [key, r] of this.reviews) {
      if (r.newAbs === newAbs) this.#settle(r, 'DIFF_REJECTED', r.tabName, 'superseded by a newer proposal')
    }
    const modified = vscode.Uri.from({ scheme: DIFF_SCHEME, path: newAbs, query: `${tabName}#${++this.seq}` })
    const review = { key: modified.toString(), tabName, newAbs, newFileContents, modified, settled: false, resolve: null, timer: null, pendingTimer: null, openedAt: Date.now(), final: null }
    review.promise = new Promise((res) => { review.resolve = res })
    review.decided = new Promise((res) => { review.resolveDecided = res })
    this.reviews.set(review.key, review)
    this.byName.set(tabName, review)
    this.decided.delete(tabName)

    const left = await this.#leftUri(oldAbs)
    try {
      await vscode.commands.executeCommand('vscode.diff', left, modified, `${tabName} (DSH proposal)`, { preview: false })
    } catch (error) {
      this.#settle(review, 'DIFF_REJECTED', tabName, `could not open diff: ${error.message}`)
      return { status: 'DIFF_REJECTED', detail: tabName }
    }
    review.timer = setTimeout(() => {
      if (review.settled) return
      this.#settle(review, 'DIFF_TIMEOUT', tabName)
      this.#closeTab(review)
    }, this.timeoutMs)
    review.timer.unref?.()
    // Hand control back to the agent before DSH's 60 s MCP timeout; the review itself stays live.
    review.pendingTimer = setTimeout(() => {
      if (review.settled) return
      this.log.info(`diff review still pending after ${this.pendingAfterMs}ms: ${tabName} (agent waits with getDiffResult)`)
      review.resolve({ status: 'DIFF_PENDING', detail: tabName })
    }, this.pendingAfterMs)
    review.pendingTimer.unref?.()
    this.log.info(`diff review opened: ${tabName} → ${newAbs}`)
    return review.promise
  }

  /**
   * `getDiffResult(tab_name)`: wait up to `resultWaitMs` for the user's decision on a live review.
   * Returns that decision, the recorded decision of an already-settled review, or DIFF_PENDING.
   */
  async resultByName(tabName) {
    const live = this.byName.get(tabName)
    if (!live) return this.decided.get(tabName) ?? { status: 'TAB_NOT_FOUND', detail: tabName }
    let timer
    const outcome = await Promise.race([
      live.decided.then((final) => ({ done: true, final })),
      new Promise((r) => { timer = setTimeout(() => r({ done: false }), this.resultWaitMs) }),
    ]).finally(() => clearTimeout(timer))
    return outcome.done ? outcome.final : { status: 'DIFF_PENDING', detail: tabName }
  }

  async #leftUri(oldAbs) {
    try { await vscode.workspace.fs.stat(vscode.Uri.file(oldAbs)); return vscode.Uri.file(oldAbs) }
    catch { return vscode.Uri.from({ scheme: DIFF_SCHEME, path: '/dev/null', query: EMPTY_QUERY }) }
  }

  /** Accept the review whose modified document is `uri` (defaults to the active editor). */
  async accept(uri = vscode.window.activeTextEditor?.document.uri) {
    const review = uri ? this.reviews.get(uri.toString()) : undefined
    if (!review || review.settled) return false
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === review.key)
    const text = doc && doc.isDirty ? doc.getText() : review.newFileContents
    await vscode.workspace.fs.writeFile(vscode.Uri.file(review.newAbs), new TextEncoder().encode(text))
    try { this.onAccepted(review.newAbs, text) } catch (error) { this.log.warn(`onAccepted hook failed: ${error.message}`) }
    this.#settle(review, 'FILE_SAVED', review.newAbs)
    await this.#closeTab(review)
    return true
  }

  async reject(uri = vscode.window.activeTextEditor?.document.uri) {
    const review = uri ? this.reviews.get(uri.toString()) : undefined
    if (!review || review.settled) return false
    this.#settle(review, 'DIFF_REJECTED', review.tabName)
    await this.#closeTab(review)
    return true
  }

  /** `close_tab(tab_name)` — returns the (possibly edited) text; closing counts as rejecting. */
  async closeByName(tabName) {
    const review = this.byName.get(tabName)
    if (!review || review.settled) return { status: 'TAB_NOT_FOUND' }
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === review.key)
    const text = doc && doc.isDirty ? doc.getText() : review.newFileContents
    this.#settle(review, 'DIFF_REJECTED', review.tabName, 'closed by close_tab')
    await this.#closeTab(review)
    return { status: 'TAB_CLOSED', text }
  }

  /** `closeAllDiffTabs()` — rejects every live proposal. Returns how many. */
  async closeAll() {
    const open = [...this.reviews.values()]
    for (const r of open) { this.#settle(r, 'DIFF_REJECTED', r.tabName, 'closeAllDiffTabs'); await this.#closeTab(r) }
    return open.length
  }

  list() {
    return [...this.reviews.values()].map((r) => ({ tabName: r.tabName, newAbs: r.newAbs, modified: r.modified.toString(), openedAt: r.openedAt }))
  }

  async #closeTab(review) {
    const tab = vscode.window.tabGroups.all.flatMap((g) => [...g.tabs]).find((t) => t.input?.modified?.toString() === review.key)
    if (!tab) return
    try { await vscode.window.tabGroups.close(tab) } catch (error) { this.log.debug(`close diff tab failed: ${error.message}`) }
  }

  #onTabsChanged(e) {
    for (const tab of e.closed) {
      const modified = tab.input?.modified
      if (!modified) continue
      const key = modified.toString()
      const review = this.reviews.get(key)
      if (review) this.#settle(review, 'DIFF_REJECTED', review.tabName, 'tab closed by the user')
      this.ghost.delete(key)
    }
  }

  #settle(review, status, detail, reason = null) {
    if (review.settled) return
    review.settled = true
    clearTimeout(review.timer)
    clearTimeout(review.pendingTimer)
    review.final = { status, detail }
    this.decided.set(review.tabName, review.final)
    this.ghost.set(review.key, review.newFileContents)
    this.reviews.delete(review.key)
    if (this.byName.get(review.tabName) === review) this.byName.delete(review.tabName)
    this.log.info(`diff review ${status}: ${review.tabName}${reason ? ` (${reason})` : ''}`)
    review.resolve(review.final)
    review.resolveDecided(review.final)
  }

  dispose() { for (const r of this.reviews.values()) this.#settle(r, 'DIFF_REJECTED', r.tabName, 'extension deactivating'); for (const d of this.disposables) d.dispose() }
}
