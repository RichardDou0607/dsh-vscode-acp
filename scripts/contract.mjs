#!/usr/bin/env node
/**
 * ACP contract regression — run after EVERY DSH upgrade.
 *
 * Re-runs the three Phase 0 probes against the local `dsh` and asserts the invariants the
 * extension relies on (PLAN.md §3.3 D-3…D-17). A failed invariant means the runtime's ACP
 * surface drifted and src/ must be revisited before the new version is trusted.
 *
 *   npm run contract                      # probes + invariants; exit 1 on any failure
 *   DSH_BIN=/path/to/dsh npm run contract # pick a specific runtime
 *   npm run contract -- --fixtures-only   # re-check invariants against existing fixtures
 *
 * Fixtures are written to spike/fixtures/acp-probe-<suite>-<version>.json by the probes;
 * when a fixture from another version exists, the shape differences are printed as info
 * (never a failure) so an upgrade review can see exactly what moved.
 */
import { execFileSync } from 'node:child_process'
import { dshVersion, resolveDshBin } from '../spike/lib/probe-kit.mjs'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
// On Windows a bare `dsh` resolves to the `.cmd` on PATH here, so the probes and `--version` can exec it.
const DSH = resolveDshBin(process.env.DSH_BIN ?? 'dsh')
const fixturesDir = join(root, 'spike', 'fixtures')
const KNOWN_UPDATE_KINDS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'usage_update'])

const SUITES = [
  { script: 'spike/acp-probe.mjs', suite: 'full' },
  { script: 'spike/acp-probe-edge.mjs', suite: 'edge' },
  { script: 'spike/acp-probe-patch-mcp.mjs', suite: 'patch-mcp' },
  { script: 'spike/acp-probe-resume-mcp.mjs', suite: 'resume-mcp' },
  { script: 'spike/acp-probe-companion.mjs', suite: 'companion' },
]

/** [label, fn(report) → { ok, detail }] — evaluated against the fixture the probe just wrote. */
const INVARIANTS = {
  full: [
    ['initialize.protocolVersion === 1', (r) => ({ ok: r.initialize?.protocolVersion === 1, detail: r.initialize?.protocolVersion })],
    ['sessionCapabilities advertises close/list/resume (D-3 feature detect)', (r) => {
      const c = r.initialize?.agentCapabilities?.sessionCapabilities ?? {}
      return { ok: ['close', 'list', 'resume'].every((k) => k in c), detail: Object.keys(c).sort() }
    }],
    ['no filesystem / terminal capabilities (MCP is the only IDE channel)', (r) => {
      const c = r.initialize?.agentCapabilities ?? {}
      return { ok: !c.fs && !c.terminal, detail: Object.keys(c).sort() }
    }],
    ['stdout has zero non-JSON lines in every process (D-9)', (r) => ({
      ok: [r.eof, r.eof2, r.eof3].filter(Boolean).every((e) => e.nonJsonLines === 0),
      detail: [r.eof, r.eof2, r.eof3].filter(Boolean).map((e) => e.nonJsonLines),
    })],
    ['stdin EOF → runtime exits 0 without a kill', (r) => ({ ok: r.eof?.exit?.code === 0, detail: r.eof?.exit })],
    ['session/new returns model + reasoning_effort config options (D-5)', (r) => {
      const ids = (r.session?.configOptions ?? []).map((o) => o.id)
      return { ok: ids.includes('model') && ids.includes('reasoning_effort'), detail: ids }
    }],
    ['closed session is listed with {sessionId, cwd} only (D-16)', (r) => ({
      ok: r.listAfterClose?.listed === true && JSON.stringify(r.listAfterClose?.entryKeys) === JSON.stringify(['cwd', 'sessionId']),
      detail: r.listAfterClose?.entryKeys,
    })],
    ['session persists across a runtime restart', (r) => ({ ok: r.listAfterRestart?.persisted === true, detail: r.listAfterRestart })],
    ['active session is NOT listed (D-16: list = local tabs ∪ server list)', (r) => ({ ok: r.listWhileActive?.activeSessionListed === false, detail: r.listWhileActive })],
    ['resume of a held session is refused with "already owned by an active write handle" (D-17)', (r) => {
      const details = r.singleWriter?.error?.data?.details ?? ''
      return { ok: r.singleWriter?.refused === true && /already owned by an active write handle/.test(details), detail: details }
    }],
    ['every session/update kind is known to the SessionStore reducer', (r) => {
      const seen = new Set(Object.values(r.updates ?? {}).flat().map((u) => u.kind))
      const unknown = [...seen].filter((k) => !KNOWN_UPDATE_KINDS.has(k))
      return { ok: seen.size > 0 && unknown.length === 0, detail: { seen: [...seen].sort(), unknown } }
    }],
    ['tool_call updates carry title + kind:"other" (cards map by title)', (r) => {
      const calls = Object.values(r.updates ?? {}).flat().filter((u) => u.kind === 'tool_call')
      return { ok: calls.length > 0 && calls.every((c) => c.title && c.toolKind === 'other'), detail: calls.map((c) => c.title) }
    }],
  ],
  edge: [
    ['permission request carries toolCallId and offers only allow_once / reject_once (D-6)', (r) => {
      const ps = r.permissions ?? []
      const kindsOf = (p) => (p.optionNames ?? p.options ?? []).map((o) => String(o.kind ?? o).split(':')[0])
      const ok = ps.length > 0 && ps.every((p) => p.toolCallId && kindsOf(p).length > 0 && kindsOf(p).every((k) => k === 'allow_once' || k === 'reject_once'))
      return { ok, detail: ps.map(kindsOf) }
    }],
    ['cancelling a multi-step turn → stopReason "cancelled" (D-15)', (r) => {
      const g = r.steps.find((s) => s.name.startsWith('G:'))
      return { ok: g?.detail?.stopReason === 'cancelled', detail: g?.detail?.stopReason }
    }],
    ['cancelled tool call is reported as status:"failed" (D-15)', (r) => {
      const updates = Object.values(r.updates ?? {}).flat()
      const g = r.steps.find((s) => s.name.startsWith('G:'))
      return { ok: Boolean(g?.ok) && updates.some((u) => u.kind === 'tool_call_update' && u.status === 'failed'), detail: updates.filter((u) => u.kind === 'tool_call_update').map((u) => u.status) }
    }],
  ],
  'patch-mcp': [
    ['--patch changes composition but NOT the runtime default model (D-5)', (r) => ({
      ok: r.patch?.rowFound === true && r.patch?.overrideTookEffect === false,
      detail: { rowFound: r.patch?.rowFound, overrideTookEffect: r.patch?.overrideTookEffect, currentValue: r.patch?.sessionNewCurrentValue },
    })],
    ['bad MCP url and bad bearer token both roll session/new back (D-14)', (r) => ({
      ok: r.mcp?.badUrl?.rejected === true && r.mcp?.badToken?.rejected === true,
      detail: { badUrl: r.mcp?.badUrl?.rejected, badToken: r.mcp?.badToken?.rejected },
    })],
    ['agent calls a tool on a @modelcontextprotocol/server ≥ 2.5 loopback server (D-14)', (r) => ({
      ok: r.mcp?.toolCall?.sawPong === true,
      detail: { title: r.mcp?.toolCall?.toolCallTitle, hits: r.mcp?.good?.serverHitsAfterNew },
    })],
    ['session/set_title is unsupported → titles stay client-side (D-16)', (r) => ({ ok: r.setTitle?.supported === false, detail: r.setTitle?.error?.code })],
  ],
  companion: [
    ['derived profile composes tool-ask-user + dsh-vscode-bridge (isolated DSH_HOME)', (r) => {
      const derive = r.steps.find((s) => /derive profile/.test(s.name))
      return { ok: Boolean(derive?.ok), detail: derive?.detail ?? derive?.error }
    }],
    ['companion dials back and authenticates (hello → welcome)', (r) => ({ ok: (r.bridge?.received?.connections ?? 0) >= 1, detail: r.bridge?.received })],
    ['files written during a turn (bash and file tool) are forwarded as changes at turn/end', (r) => {
      const ch = r.steps.find((s) => /files written during a turn/.test(s.name))
      return { ok: ch?.ok === true && (ch.detail?.files ?? []).some((f) => /bash-made\.txt/.test(f)) && (ch.detail?.files ?? []).some((f) => /tool-made\.txt/.test(f)), detail: ch?.detail ?? ch?.error }
    }],
    ['ask_user_question is forwarded with its options and the answer lets the agent continue', (r) => {
      const ask = r.steps.find((s) => /ask_user_question/.test(s.name))
      return { ok: ask?.ok === true && ask.detail?.askToolCalls >= 1 && ask.detail?.replyMentionsAnswer === true && ask.detail?.stopReason === 'end_turn', detail: ask?.detail ?? ask?.error }
    }],
  ],
  'resume-mcp': [
    ['session/resume accepts mcpServers and re-mounts them (IDE tools survive reconnects, D-8)', (r) => {
      const resume = r.steps.find((s) => /session\/resume with mcpServers/.test(s.name))
      const reconnected = (r.mcp?.hitsDuringResume ?? []).length > 0
      return { ok: Boolean(resume?.ok) && reconnected, detail: { resumeOk: resume?.ok, hitsDuringResume: r.mcp?.hitsDuringResume } }
    }],
    ['the MCP tool is callable immediately after resume and after a pause', (r) => {
      const a = r.steps.find((s) => /prompt A/.test(s.name))
      const b = r.steps.find((s) => /prompt B/.test(s.name))
      return { ok: a?.detail?.sawPong === true && b?.detail?.sawPong === true && (a?.detail?.unknownTool ?? 1) === 0 && (b?.detail?.unknownTool ?? 1) === 0, detail: { a: a?.detail && [a.detail.sawPong, a.detail.unknownTool], b: b?.detail && [b.detail.sawPong, b.detail.unknownTool] } }
    }],
  ],
}

/** Shape keys compared against the previous version's fixture: [label, pick(report)]. */
const DRIFT_KEYS = [
  ['agentInfo', (r) => r.initialize?.agentInfo],
  ['protocolVersion', (r) => r.initialize?.protocolVersion],
  ['agentCapabilities', (r) => Object.keys(r.initialize?.agentCapabilities ?? {}).sort()],
  ['sessionCapabilities', (r) => Object.keys(r.initialize?.agentCapabilities?.sessionCapabilities ?? {}).sort()],
  ['promptCapabilities', (r) => r.initialize?.agentCapabilities?.promptCapabilities],
  ['mcpCapabilities', (r) => r.initialize?.agentCapabilities?.mcpCapabilities],
  ['session/new response keys', (r) => r.session?.responseKeys],
  ['configOptions ids', (r) => (r.session?.configOptions ?? []).map((o) => o.id)],
  ['reasoning_effort options', (r) => (r.session?.configOptions ?? []).find((o) => o.id === 'reasoning_effort')?.options?.map((o) => o.value)],
  ['agent_message_chunk keys', (r) => keysOf(r, 'agent_message_chunk')],
  ['tool_call keys', (r) => keysOf(r, 'tool_call')],
  ['tool_call_update keys', (r) => keysOf(r, 'tool_call_update')],
  ['permission option kinds', (r) => (r.permissions ?? []).map((p) => (p.optionNames ?? p.options ?? []).map((o) => String(o.kind ?? o).split(':')[0]).sort())],
  ['list entry keys', (r) => r.listAfterClose?.entryKeys],
]

function keysOf(report, kind) {
  const s = new Set()
  for (const arr of Object.values(report.updates ?? {})) for (const u of arr) if (u.kind === kind) Object.keys(u).forEach((k) => s.add(k))
  return [...s].sort()
}

const fixturePath = (suite, version) => join(fixturesDir, `acp-probe-${suite}-${version.replace(/[^\w.-]/g, '_')}.json`)
const load = (path) => JSON.parse(readFileSync(path, 'utf8'))

/** Print shape differences vs the newest other-version fixture (info only). */
function reportDrift(suite, version, current) {
  const mine = `acp-probe-${suite}-${version.replace(/[^\w.-]/g, '_')}.json`
  const previous = readdirSync(fixturesDir).filter((f) => f.startsWith(`acp-probe-${suite}-`) && f.endsWith('.json') && f !== mine).sort().at(-1)
  if (!previous) return
  const prevVersion = previous.slice(`acp-probe-${suite}-`.length, -'.json'.length)
  const before = load(join(fixturesDir, previous))
  const moved = DRIFT_KEYS.map(([label, pick]) => [label, pick(before), pick(current)]).filter(([, a, b]) => JSON.stringify(a) !== JSON.stringify(b))
  console.log(`  ◇ shape vs ${prevVersion}: ${moved.length ? `${moved.length} key(s) moved` : 'identical'}`)
  for (const [label, a, b] of moved) console.log(`      ${label}\n        ${prevVersion}: ${JSON.stringify(a)}\n        ${version}: ${JSON.stringify(b)}`)
}

function run() {
  const version = dshVersion()
  const fixturesOnly = process.argv.includes('--fixtures-only')
  console.log(`[contract] dsh ${version} (${DSH}) · ACP protocol 1${fixturesOnly ? ' · fixtures only' : ''}`)
  let probesFailed = 0
  let invariantsFailed = 0
  let checked = 0

  for (const { script, suite } of SUITES) {
    console.log(`\n[contract] ${fixturesOnly ? '◇' : '▶'} ${script}`)
    let code = 0
    if (!fixturesOnly) {
      try {
        execFileSync(process.execPath, [script], { cwd: root, stdio: 'inherit', env: { ...process.env, DSH_BIN: DSH } })
      } catch (error) {
        code = error.status ?? 1
      }
    }
    if (code !== 0) { probesFailed += 1; console.log(`[contract] ✗ ${script} exited ${code}`); continue }
    const path = fixturePath(suite, version)
    if (!existsSync(path)) { probesFailed += 1; console.log(`[contract] ✗ fixture not written: ${path}`); continue }
    const report = load(path)
    console.log(`[contract] invariants (${suite})`)
    for (const [label, fn] of INVARIANTS[suite] ?? []) {
      let out
      try { out = fn(report) } catch (error) { out = { ok: false, detail: error.message } }
      checked += 1
      if (!out.ok) invariantsFailed += 1
      console.log(`  ${out.ok ? '✓' : '✗'} ${label}${out.ok ? '' : ` → ${JSON.stringify(out.detail)}`}`)
    }
    reportDrift(suite, version, report)
  }

  const failed = probesFailed + invariantsFailed
  console.log(`\n[contract] dsh ${version}: ${checked - invariantsFailed}/${checked} invariants hold${probesFailed ? `, ${probesFailed} probe(s) failed` : ''}${failed ? ' — FAILED' : ' — OK'}`)
  process.exitCode = failed ? 1 : 0
}

run()
