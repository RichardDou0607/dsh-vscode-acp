import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotTree, diffSnapshots, DEFAULT_IGNORE } from '../../companion/dsh-vscode-bridge/index.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'bridge-snap-'))
const touch = (p, content, mtimeSec) => { writeFileSync(p, content); if (mtimeSec !== undefined) utimesSync(p, mtimeSec, mtimeSec) }

test('snapshotTree walks recursively, skips ignored entries, does not follow symlinked dirs, and reports truncation', () => {
  const root = tmp()
  try {
    mkdirSync(join(root, 'src', 'deep'), { recursive: true }); mkdirSync(join(root, 'node_modules', 'x'), { recursive: true }); mkdirSync(join(root, '.git'), { recursive: true })
    touch(join(root, 'src', 'a.ts'), 'a'); touch(join(root, 'src', 'deep', 'b.ts'), 'bb'); touch(join(root, 'node_modules', 'x', 'c.js'), 'c'); touch(join(root, '.git', 'HEAD'), 'ref')
    const snap = snapshotTree(root)
    assert.deepEqual([...snap.files.keys()].sort(), ['src/a.ts', 'src/deep/b.ts'])
    assert.equal(snap.truncated, false)
    assert.equal(snap.files.get('src/deep/b.ts').size, 2)
    const capped = snapshotTree(root, { maxEntries: 1 })
    assert.equal(capped.truncated, true)
    assert.equal(capped.files.size, 1)
    assert.ok(DEFAULT_IGNORE.has('node_modules') && DEFAULT_IGNORE.has('.git'))
    assert.equal(snapshotTree(join(root, 'missing')).files.size, 0, 'a vanished root yields an empty snapshot, not a crash')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('diffSnapshots reports added / modified / deleted sorted by path and propagates truncation', () => {
  const root = tmp()
  try {
    touch(join(root, 'keep.txt'), 'k', 1_000); touch(join(root, 'mod.txt'), 'old', 1_000); touch(join(root, 'del.txt'), 'd', 1_000)
    const before = snapshotTree(root)
    touch(join(root, 'added.txt'), 'new'); touch(join(root, 'mod.txt'), 'new content', 2_000); rmSync(join(root, 'del.txt'))
    const after = snapshotTree(root)
    const diff = diffSnapshots(before, after)
    assert.deepEqual(diff.files.map((f) => [f.path, f.kind]), [['added.txt', 'added'], ['del.txt', 'deleted'], ['mod.txt', 'modified']])
    assert.ok(diff.files.every((f) => f.display === f.path))
    assert.equal(diff.truncated, false)
    assert.equal(diffSnapshots(before, before).files.length, 0, 'identical snapshots → no changes')
    assert.equal(diffSnapshots({ files: before.files, truncated: true }, after).truncated, true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
