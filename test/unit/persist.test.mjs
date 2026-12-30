import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { encodeCwd, sessionDir, deletePersistedSession } from '../../src/session/persist.js'

test('encodeCwd reproduces the directory names DSH uses (verified against real dirs on macOS and on Windows / DSH 0.4.0-rc.2)', () => {
  assert.equal(encodeCwd('/Users/richard_dou/Desktop/插件工厂/dsh-vscode-acp'), '--Users-richard_dou-Desktop-~63D2~4EF6~5DE5~5382-dsh-vscode-acp--')
  assert.equal(encodeCwd('/Users/richard_dou/Desktop/插件工厂/dsh-vscode-acp/spike/workspace'), '--Users-richard_dou-Desktop-~63D2~4EF6~5DE5~5382-dsh-vscode-acp-spike-workspace--')
  assert.equal(encodeCwd('/Users/richard_dou'), '--Users-richard_dou--')
  // ASCII punctuation has no real sample on this machine; the rule (4-digit UTF-16 hex) is our consistent choice.
  assert.equal(encodeCwd('/a~b'), '--a~007Eb--', '~ itself is escaped so it cannot be confused with an escape')
  assert.equal(encodeCwd(''), '--root--', 'DSH names an all-separator path "root"; empty input never reaches it in practice')
  // Windows: `:` is a separator like `\`, a run of separators collapses (DSH projectKey), and the runtime's
  // process.cwd() carries an upper-case drive letter while VS Code's fsPath spells it lower-case.
  // First line verified against the real directory `~/.dsh/sessions/--D-~63D2~4EF6~5DE5~5382-dsh-vscode-acp-spike-workspace--`.
  assert.equal(encodeCwd('d:\\插件工厂\\dsh-vscode-acp\\spike\\workspace'), '--D-~63D2~4EF6~5DE5~5382-dsh-vscode-acp-spike-workspace--')
  assert.equal(encodeCwd('D:\\插件工厂'), '--D-~63D2~4EF6~5DE5~5382--')
  assert.equal(encodeCwd('C:\\Users\\26753\\Documents\\deepseek-harness\\default-workspace'), '--C-Users-26753-Documents-deepseek-harness-default-workspace--')
  assert.equal(encodeCwd('C:\\a\\\\b'), '--C-a-b--', 'duplicated separators collapse like POSIX //')
  assert.equal(encodeCwd('C:\\a\\b'), encodeCwd('C:/a/b'), 'both spellings map to one directory name')
  assert.equal(encodeCwd('c:\\a'), encodeCwd('C:\\a'), 'drive-letter case is folded (fsPath vs process.cwd())')
})

test('sessionDir points at <home>/sessions/<encoded cwd>/<sessionId>; deletePersistedSession removes only that session', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-persist-'))
  try {
    const cwd = '/w/项目'
    const a = sessionDir(cwd, 'sess-a', home)
    const b = sessionDir(cwd, 'sess-b', home)
    assert.equal(a, join(home, 'sessions', encodeCwd(cwd), 'sess-a'))
    assert.equal(existsSync(a), false)
    assert.equal(deletePersistedSession({ cwd, sessionId: 'sess-a', home }), false, 'nothing to delete → false')
    mkdirSync(a, { recursive: true }); writeFileSync(join(a, 'log.jsonl'), '{}')
    mkdirSync(b, { recursive: true }); writeFileSync(join(b, 'log.jsonl'), '{}')
    assert.equal(deletePersistedSession({ cwd, sessionId: 'sess-a', home }), true)
    assert.equal(existsSync(a), false)
    assert.equal(existsSync(b), true, 'sibling sessions untouched')
    assert.equal(deletePersistedSession({ cwd: undefined, sessionId: 'x', home }), false, 'guards against bad input')
  } finally { rmSync(home, { recursive: true, force: true }) }
})
