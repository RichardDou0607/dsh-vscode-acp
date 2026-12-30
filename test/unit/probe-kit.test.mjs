import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { sanitize, linkCredential, resolveDshBin } from '../../spike/lib/probe-kit.mjs'

test('sanitize replaces the home directory in values, including its JSON-escaped spelling (Windows backslashes)', () => {
  const home = homedir()
  const doubled = home.replace(/\\/g, '\\\\') // what an agent reply quoting a Windows path often contains
  const value = { raw: `x ${home}\\Desktop\\f.txt`, doubled: `y ${doubled}\\z`, list: [home, 'plain'], n: 1 }
  const out = sanitize(value)
  assert.equal(out.raw, 'x ~\\Desktop\\f.txt')
  assert.equal(out.doubled, 'y ~\\z')
  assert.deepEqual(out.list, ['~', 'plain'])
  assert.equal(out.n, 1)
  assert.equal(JSON.stringify(out).includes(home.split(/[\\/]/).pop()), false, 'no home path survives in any spelling')
})

test('linkCredential exposes a credential file / directory inside an isolated home without touching the source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-linkcred-'))
  try {
    const src = join(dir, 'real'); const home = join(dir, 'isolated')
    for (const d of [src, join(src, 'llm'), home]) mkdirSync(d, { recursive: true })
    writeFileSync(join(src, '.credentials.yaml'), 'secret: 1\n')
    writeFileSync(join(src, 'llm', 'state.json'), '{}\n')
    const how = linkCredential(join(src, '.credentials.yaml'), join(home, '.credentials.yaml'))
    assert.ok(['symlink', 'hardlink', 'copy'].includes(how), `unexpected link kind ${how}`)
    assert.equal(readFileSync(join(home, '.credentials.yaml'), 'utf8'), 'secret: 1\n')
    const howDir = linkCredential(join(src, 'llm'), join(home, 'llm'))
    assert.ok(['symlink', 'junction', 'copy'].includes(howDir), `unexpected link kind ${howDir}`)
    assert.equal(readFileSync(join(home, 'llm', 'state.json'), 'utf8'), '{}\n')
    // Removing the isolated home never follows a link into the real credentials.
    rmSync(home, { recursive: true, force: true })
    assert.equal(readFileSync(join(src, '.credentials.yaml'), 'utf8'), 'secret: 1\n')
    assert.equal(lstatSync(join(src, 'llm', 'state.json')).isFile(), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveDshBin leaves a .cmd path and non-Windows platforms alone', () => {
  assert.equal(resolveDshBin('D:\\Apps\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'), 'D:\\Apps\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd')
  if (process.platform !== 'win32') assert.equal(resolveDshBin('/usr/local/bin/dsh'), '/usr/local/bin/dsh')
})
