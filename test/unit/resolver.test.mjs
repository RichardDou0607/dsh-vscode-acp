import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveRuntime, parseVersion, compareVersions, which, desktopCliPath, splitCommandLine, splitSettingCommand, DEFAULT_PIN } from '../../src/runtime/resolver.js'
import { childEnv, sensitiveNames } from '../../src/runtime/env.js'
import { redact, describeError, createLogger } from '../../src/log.js'

const ok = async () => true
const no = async () => false
const versionOf = (table) => async (cmd) => {
  if (!(cmd in table)) throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
  return table[cmd]
}

test('parseVersion picks the semver token and keeps prerelease', () => {
  assert.deepEqual(parseVersion('dsh 0.3.0-rc.4\n'), { raw: '0.3.0-rc.4', major: 0, minor: 3, patch: 0, prerelease: 'rc.4' })
  assert.deepEqual(parseVersion('v1.2.3'), { raw: '1.2.3', major: 1, minor: 2, patch: 3, prerelease: null })
  assert.equal(parseVersion('nothing here'), null)
})

test('compareVersions orders release above prerelease and by major/minor/patch', () => {
  const v = (s) => parseVersion(s)
  assert.ok(compareVersions(v('0.3.0'), v('0.3.0-rc.4')) > 0)
  assert.ok(compareVersions(v('0.3.0-rc.3'), v('0.3.0-rc.4')) < 0)
  assert.ok(compareVersions(v('0.4.0'), v('0.3.9')) > 0)
  assert.equal(compareVersions(v('1.2.3'), v('1.2.3')), 0)
})

test('desktopCliPath knows the macOS launcher location', () => {
  assert.equal(desktopCliPath('darwin'), '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
  assert.equal(desktopCliPath('freebsd'), null)
})

test('childEnv drops ELECTRON_RUN_AS_NODE and VSCODE_* but keeps credentials (D-13, revised D-10)', () => {
  const env = childEnv({ DSH_EXTRA: '1' }, { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', VSCODE_IPC_HOOK_CLI: '/tmp/x', VSCODE_CWD: '/x', DEEPSEEK_API_KEY: 'sk-secret', HOME: '/h' })
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(env.VSCODE_IPC_HOOK_CLI, undefined)
  assert.equal(env.VSCODE_CWD, undefined)
  assert.equal(env.DEEPSEEK_API_KEY, 'sk-secret')
  assert.equal(env.DSH_EXTRA, '1')
  assert.deepEqual(sensitiveNames(env), ['DEEPSEEK_API_KEY'])
})

test('redact masks sensitive keys, bearer tokens and api keys, cuts cycles', () => {
  const cyc = { a: 1 }; cyc.self = cyc
  const out = redact({ Authorization: 'Bearer abc.def', DEEPSEEK_API_KEY: 'sk-abcdefghijklmnopqrstuvwxyz', note: 'fine', nested: { token: 'x', keep: 1 }, cyc })
  assert.equal(out.Authorization, '[REDACTED]')
  assert.equal(out.DEEPSEEK_API_KEY, '[REDACTED]')
  assert.equal(out.note, 'fine')
  assert.equal(out.nested.token, '[REDACTED]')
  assert.equal(out.nested.keep, 1)
  assert.equal(out.cyc.self, '[Circular]')
  assert.equal(redact('Bearer eyJabc'), '[REDACTED]')
})

test('createLogger emits leveled lines through the sink and gates trace', () => {
  const lines = []
  const log = createLogger({ sink: (l) => lines.push(l), trace: false })
  log.info('hello', { token: 'x' })
  log.trace('secret', { k: 1 })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /\[INFO\].*hello.*token":"\[REDACTED\]"/)
  const traced = createLogger({ sink: (l) => lines.push(l), trace: true })
  traced.trace('wire', { method: 'x' })
  assert.equal(lines.length, 2)
  assert.match(lines[1], /\[TRACE\]/)
})

test('describeError keeps code and data.details', () => {
  assert.equal(describeError(Object.assign(new Error('Internal error'), { code: -32603, data: { details: 'session "x" is already owned by an active write handle' } })),
    'Internal error (code -32603) session "x" is already owned by an active write handle')
  assert.equal(describeError('plain'), 'plain')
})

test('resolveRuntime: explicit setting wins and its version is read', async () => {
  const r = await resolveRuntime({ command: '/custom/dsh' }, {
    exists: async (p) => p === '/custom/dsh',
    which: async () => '/usr/local/bin/dsh',
    runVersion: versionOf({ '/custom/dsh': '0.9.0\n', '/usr/local/bin/dsh': '0.1.0\n' }),
  })
  assert.equal(r.source, 'setting')
  assert.equal(r.command.path, '/custom/dsh')
  assert.equal(r.version, '0.9.0')
})

test('splitCommandLine / splitSettingCommand: a command line setting is split quote-aware; an unquoted path with spaces stays whole', async () => {
  assert.deepEqual(splitCommandLine('npx --yes @deepseek-ai/dsh@0.3.0-rc.4'), ['npx', '--yes', '@deepseek-ai/dsh@0.3.0-rc.4'])
  assert.deepEqual(splitCommandLine('"/opt/DeepSeek Harness/bin/dsh" --profile acp'), ['/opt/DeepSeek Harness/bin/dsh', '--profile', 'acp'])
  assert.deepEqual(splitCommandLine('"C:\\Program Files\\dsh.cmd" --profile acp'), ['C:\\Program Files\\dsh.cmd', '--profile', 'acp'], 'backslash escapes inside double quotes')
  assert.deepEqual(splitCommandLine("'/x/y/z'    --a   'b c'"), ['/x/y/z', '--a', 'b c'])
  assert.deepEqual(splitCommandLine('  '), [])
  assert.deepEqual(splitCommandLine('/plain/dsh'), ['/plain/dsh'])
  // "npx" is not a file → the first token is the executable (what the banner's npx action writes).
  assert.deepEqual(await splitSettingCommand('npx --yes @deepseek-ai/dsh@0.3.0-rc.4', async (p) => p === '/whole'), { path: 'npx', args: ['--yes', '@deepseek-ai/dsh@0.3.0-rc.4'] })
  // An unquoted macOS/Linux desktop path with a space: the first token is not a file but the whole string is.
  assert.deepEqual(await splitSettingCommand('/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh', async (p) => p === '/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh'), { path: '/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh', args: [] })
  assert.deepEqual(await splitSettingCommand('/single', no), { path: '/single', args: [] })
  assert.deepEqual(await splitSettingCommand('', no), { path: '', args: [] })
})

test('resolveRuntime: a setting given as a command line ("npx --yes pkg@ver", the banner action) resolves with its args', async () => {
  const seen = []
  const r = await resolveRuntime({ command: 'npx --yes @deepseek-ai/dsh@0.3.0-rc.4' }, {
    exists: no,
    which: async () => null,
    runVersion: async (cmd, args) => { seen.push([cmd, args]); return '0.3.0-rc.4\n' },
  })
  assert.equal(r.source, 'setting')
  assert.equal(r.command.path, 'npx')
  assert.deepEqual(r.command.args, ['--yes', '@deepseek-ai/dsh@0.3.0-rc.4'])
  assert.deepEqual(seen, [['npx', ['--yes', '@deepseek-ai/dsh@0.3.0-rc.4']]], 'the injected runVersion sees the args; the real one appends --version itself')
  assert.equal(r.version, '0.3.0-rc.4')
})

test('resolveRuntime: a missing setting falls through to PATH and stops at the first working candidate', async () => {
  const r = await resolveRuntime({ command: '/missing/dsh', pinVersion: '1.2.3', platform: 'darwin' }, {
    exists: async (p) => p === '/usr/local/bin/dsh',
    which: async () => '/usr/local/bin/dsh',
    runVersion: versionOf({ '/usr/local/bin/dsh': 'dsh 0.3.0-rc.4' }),
  })
  assert.equal(r.source, 'path')
  assert.equal(r.version, '0.3.0-rc.4')
  assert.equal(r.command.kind, 'file')
  assert.deepEqual(r.attempts.map((a) => [a.source, a.ok, a.reason]), [['setting', false, 'not found']])
})

test('resolveRuntime: desktop CLI is used when PATH has no dsh', async () => {
  const desktop = desktopCliPath('darwin')
  const r = await resolveRuntime({ platform: 'darwin' }, {
    exists: async (p) => p === desktop,
    which: async () => null,
    runVersion: versionOf({ [desktop]: '0.3.0-rc.4' }),
  })
  assert.equal(r.source, 'desktop')
  assert.equal(r.command.path, desktop)
})

test('resolveRuntime: npx fallback is last and pinned; command carries npx args', async () => {
  const r = await resolveRuntime({ pinVersion: '0.3.0-rc.4', platform: 'darwin' }, {
    exists: no,
    which: async () => null,
    runVersion: versionOf({ npx: '0.3.0-rc.4' }),
  })
  assert.equal(r.source, 'npx')
  assert.equal(r.command.kind, 'npx')
  assert.deepEqual(r.command.args, ['--yes', '@deepseek-ai/dsh@0.3.0-rc.4'])
})

test('resolveRuntime: npx probes (fallback and an npx command line) get the long download timeout; file probes stay at 15 s', async () => {
  const timeouts = []
  const runVersion = async (cmd, args, env, timeoutMs) => { timeouts.push([cmd, timeoutMs]); throw Object.assign(new Error('killed'), { killed: true }) }
  await resolveRuntime({ command: 'npx --yes @deepseek-ai/dsh@0.3.0-rc.4', pinVersion: '0.3.0-rc.4', platform: 'win32' }, { exists: no, which: async () => null, runVersion })
  assert.deepEqual(timeouts, [['npx', 120_000], ['npx.cmd', 120_000]])
  timeouts.length = 0
  await resolveRuntime({ command: '/custom/dsh', pinVersion: '0.3.0-rc.4', platform: 'darwin' }, { exists: ok, which: async () => '/usr/local/bin/dsh', runVersion })
  assert.deepEqual(timeouts.map(([cmd, ms]) => [cmd, ms]), [['/custom/dsh', 15_000], ['/usr/local/bin/dsh', 15_000], ['/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh', 15_000], ['npx', 120_000]])
})

test('resolveRuntime: nothing works → command null, every attempt recorded, no throw', async () => {
  const r = await resolveRuntime({ platform: 'darwin' }, { exists: no, which: async () => null, runVersion: versionOf({}) })
  assert.equal(r.command, null)
  assert.equal(r.version, null)
  assert.deepEqual(r.attempts.map((a) => a.source).sort(), ['desktop', 'npx', 'path'])
})

test('resolveRuntime: a candidate whose --version is unparseable is skipped with a reason', async () => {
  const r = await resolveRuntime({ command: '/weird/dsh', platform: 'darwin' }, {
    exists: async (p) => p === '/weird/dsh',
    which: async () => null,
    runVersion: versionOf({ '/weird/dsh': 'not a version', npx: '0.3.0-rc.4' }),
  })
  assert.equal(r.source, 'npx')
  assert.match(r.attempts.find((a) => a.source === 'setting').reason, /unparseable/)
  assert.deepEqual(r.attempts.map((a) => a.source), ['setting', 'path', 'desktop']) // npx succeeded, so it is not an attempt
})

test('which returns the first executable `dsh` on PATH and null when none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-which-'))
  try {
    const a = join(dir, 'a'); const b = join(dir, 'b'); const c = join(dir, 'c')
    for (const d of [a, b, c]) mkdirSync(d)
    for (const d of [a, b]) { writeFileSync(join(d, 'dsh'), '#!/bin/sh\n'); chmodSync(join(d, 'dsh'), 0o755) }
    writeFileSync(join(c, 'dsh'), '#!/bin/sh\n') // readable but not executable → ignored
    const first = await which('dsh', { platform: 'linux', env: { PATH: `${join(dir, 'missing')}:${c}:${a}:${b}` } })
    assert.equal(first, join(a, 'dsh'))
    assert.equal(await which('dsh', { platform: 'linux', env: { PATH: c } }), null)
    assert.equal(await which('dsh', { platform: 'linux', env: {} }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
