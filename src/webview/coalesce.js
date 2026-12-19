/**
 * PatchCoalescer — many SessionStore updates within one tick collapse into ONE `patch` per tab.
 *
 * Long turns arrive as bursts of `session/update` notifications; without coalescing each update
 * serialized and posted the whole tab (O(items) per update → O(n²) over a long session). With it,
 * a burst costs one postMessage per tab per tick, and the last state wins because the flush reads
 * the current tab at flush time.
 *
 * Pure: `post(tabId)` and `schedule(fn)` are injected (default schedule = setImmediate).
 */
export function createPatchCoalescer({ post, schedule = (fn) => setImmediate(fn) }) {
  const dirty = new Set()
  let scheduled = false

  const flush = () => {
    scheduled = false
    const ids = [...dirty]
    dirty.clear()
    for (const id of ids) post(id)
  }

  return {
    /** Mark a tab changed; the first mark in a tick schedules a flush. */
    touch(tabId) {
      dirty.add(tabId)
      if (!scheduled) { scheduled = true; schedule(flush) }
    },
    /** Post every pending tab now (shutdown, tests, or before a full snapshot). */
    flush,
    get pending() { return dirty.size },
    get scheduled() { return scheduled },
  }
}
