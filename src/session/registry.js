/**
 * SessionRegistry — which tabs exist, which runtime session each one holds, and whether a
 * turn is in flight (PLAN D-7). Serialized into `workspaceState` so a reload can
 * `session/resume` every tab and offer to continue an interrupted step.
 */
export class SessionRegistry {
  constructor() {
    /** @type {Map<string, { tabId: string, sessionId: string|null, cwd: string, title: string, inFlight: boolean }>} */
    this.tabs = new Map()
    this.activeTabId = null
  }

  get active() { return this.tabs.get(this.activeTabId) ?? null }

  list() { return [...this.tabs.values()] }

  bySession(sessionId) { return this.list().find((t) => t.sessionId === sessionId) ?? null }

  open({ tabId, cwd, title = 'New session' }) {
    if (this.tabs.has(tabId)) return this.tabs.get(tabId)
    const entry = { tabId, sessionId: null, cwd, title, inFlight: false }
    this.tabs.set(tabId, entry)
    this.activeTabId = tabId
    return entry
  }

  close(tabId) {
    const existed = this.tabs.delete(tabId)
    if (this.activeTabId === tabId) this.activeTabId = this.tabs.keys().next().value ?? null
    return existed
  }

  setActive(tabId) {
    if (this.tabs.has(tabId)) { this.activeTabId = tabId; return true }
    return false
  }

  bind(tabId, sessionId) { const t = this.tabs.get(tabId); if (t) t.sessionId = sessionId; return t ?? null }

  setInFlight(tabId, inFlight) { const t = this.tabs.get(tabId); if (t) t.inFlight = Boolean(inFlight); return t ?? null }

  setTitle(tabId, title) { const t = this.tabs.get(tabId); if (t && title) t.title = title; return t ?? null }

  /** Plain JSON for workspaceState (Maps do not serialize). */
  serialize() {
    return { version: 1, activeTabId: this.activeTabId, tabs: this.list().map((t) => ({ ...t })) }
  }

  /** Replace state from workspaceState; tolerant of junk. Returns number of restored tabs. */
  restore(json) {
    this.tabs.clear()
    this.activeTabId = null
    if (!json || !Array.isArray(json.tabs)) return 0
    for (const t of json.tabs) {
      if (!t || typeof t.tabId !== 'string') continue
      this.tabs.set(t.tabId, { tabId: t.tabId, sessionId: typeof t.sessionId === 'string' ? t.sessionId : null, cwd: typeof t.cwd === 'string' ? t.cwd : '', title: typeof t.title === 'string' && t.title ? t.title : 'New session', inFlight: Boolean(t.inFlight) })
    }
    this.activeTabId = typeof json.activeTabId === 'string' && this.tabs.has(json.activeTabId) ? json.activeTabId : (this.tabs.keys().next().value ?? null)
    return this.tabs.size
  }
}
