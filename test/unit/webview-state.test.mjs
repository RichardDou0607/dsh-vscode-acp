import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState, reducer, UI, imagesOf, draftOf } from '../../webview/src/state.js'
import { FROM_HOST } from '../../src/shared/protocol.js'

const img = (id) => ({ id, name: `${id}.png`, mimeType: 'image/png', data: 'AAAA', size: 3 })
const tab = (tabId) => ({ tabId, sessionId: `s-${tabId}`, title: tabId, cwd: '/w', status: 'idle', items: [], permissions: [], questions: [], changedFiles: [], usage: { used: 0, size: 0 }, config: { options: [], model: '', effort: '' } })

test('composer images (UI-local, per tab): add dedupes by id, remove/clear are no-ops when absent, draft unaffected', () => {
  let s = initialState()
  s = reducer(s, { type: UI.ADD_IMAGES, tabId: 'a', images: [img('1'), img('2')] })
  s = reducer(s, { type: UI.ADD_IMAGES, tabId: 'a', images: [img('2'), img('3')] })
  assert.deepEqual(imagesOf(s, 'a').map((i) => i.id), ['1', '2', '3'], 'an already-present id is not added twice')
  assert.equal(reducer(s, { type: UI.ADD_IMAGES, tabId: 'a', images: [img('2')] }), s, 'nothing new → same state object')
  assert.equal(reducer(s, { type: UI.ADD_IMAGES, tabId: 'a', images: 'junk' }), s, 'non-array payload ignored')
  s = reducer(s, { type: UI.SET_DRAFT, tabId: 'a', text: 'hello' })
  s = reducer(s, { type: UI.REMOVE_IMAGE, tabId: 'a', id: '2' })
  assert.deepEqual(imagesOf(s, 'a').map((i) => i.id), ['1', '3'])
  assert.equal(draftOf(s, 'a'), 'hello', 'removing an image never touches the draft')
  assert.equal(reducer(s, { type: UI.REMOVE_IMAGE, tabId: 'a', id: 'nope' }), s, 'unknown id → same state')
  const cleared = reducer(s, { type: UI.CLEAR_IMAGES, tabId: 'a' })
  assert.deepEqual(imagesOf(cleared, 'a'), [])
  assert.equal(cleared.ui.images.a.length, 0, 'the key stays (empty list) so the chip row does not flicker on the next add')
  assert.equal(reducer(cleared, { type: UI.CLEAR_IMAGES, tabId: 'a' }), cleared)
  assert.deepEqual(imagesOf(s, 'zzz'), [], 'unknown tab → no images')
})

test('composer images survive a snapshot for live tabs and are dropped with a closed tab', () => {
  let s = initialState()
  s = reducer(s, { type: UI.ADD_IMAGES, tabId: 'a', images: [img('1')] })
  s = reducer(s, { type: UI.ADD_IMAGES, tabId: 'b', images: [img('9')] })
  s = reducer(s, { type: FROM_HOST.SNAPSHOT, runtime: null, tabs: [tab('a'), tab('b')], activeTabId: 'a', sessions: [], settings: {} })
  assert.deepEqual(imagesOf(s, 'a').map((i) => i.id), ['1'])
  assert.deepEqual(imagesOf(s, 'b').map((i) => i.id), ['9'])
  s = reducer(s, { type: FROM_HOST.SNAPSHOT, runtime: null, tabs: [tab('a')], activeTabId: 'a', sessions: [], settings: {} })
  assert.deepEqual(imagesOf(s, 'b'), [], 'a tab gone from the snapshot loses its unsent images')
  s = reducer(s, { type: FROM_HOST.CLOSED, tabId: 'a' })
  assert.deepEqual(imagesOf(s, 'a'), [])
  assert.equal('a' in s.ui.images, false)
})
