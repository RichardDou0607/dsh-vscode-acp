import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawnOptions, ProcessManager } from '../../src/runtime/process.js'
import { createLogger } from '../../src/log.js'

const quiet = () => createLogger({ sink: () => {}, trace: false })
const base = { cwd: '/w', env: { PATH: '/bin' } }

test('spawnOptions: Windows runs .cmd/.bat shims (npx.cmd, dsh.cmd) through the shell; everything else spawns directly', () => {
  assert.equal(spawnOptions('npx.cmd', base, 'win32').shell, true)
  assert.equal(spawnOptions('C:\\Users\\x\\AppData\\Local\\Programs\\deepseek-harness\\resources\\runtime\\cli\\bin\\dsh.cmd', base, 'win32').shell, true)
  assert.equal(spawnOptions('C:\\tools\\dsh.BAT', base, 'win32').shell, true, 'case-insensitive extension match')
  assert.equal('shell' in spawnOptions('dsh.exe', base, 'win32'), false, 'a real executable needs no shell')
  assert.equal('shell' in spawnOptions('npx.cmd', base, 'darwin'), false, 'a file literally named npx.cmd elsewhere is just a file')
  assert.equal('shell' in spawnOptions('npx', base, 'linux'), false)
  for (const platform of ['win32', 'darwin', 'linux']) {
    const o = spawnOptions('dsh', base, platform)
    assert.equal(o.cwd, '/w')
    assert.equal(o.windowsHide, true)
    assert.deepEqual(o.stdio, ['pipe', 'pipe', 'pipe'])
    assert.equal(o.env.PATH, '/bin')
  }
})

/** A child that behaves enough like a spawned process for ProcessManager.start(). */
function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.pid = 4242
  child.kill = () => true
  return child
}

test('ProcessManager passes shell:true only for a Windows .cmd command (platform injectable, no Windows machine needed)', () => {
  const calls = []
  const spawnImpl = (path, args, options) => { calls.push({ path, args, options }); return fakeChild() }
  const make = (path, platform) => new ProcessManager({ command: { path, args: ['--yes', '@deepseek-ai/dsh@0.3.0-rc.4'] }, cwd: '/w', log: quiet(), env: { PATH: '/bin' }, spawnImpl, platform, eofGraceMs: 50 })
  const win = make('npx.cmd', 'win32')
  win.on('stream', () => win.stop())
  win.start()
  assert.equal(calls.at(-1).options.shell, true)
  const mac = make('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh', 'darwin')
  mac.on('stream', () => mac.stop())
  mac.start()
  assert.equal('shell' in calls.at(-1).options, false)
  const winExe = make('C:\\tools\\dsh.exe', 'win32')
  winExe.on('stream', () => winExe.stop())
  winExe.start()
  assert.equal('shell' in calls.at(-1).options, false)
})
