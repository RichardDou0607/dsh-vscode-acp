/**
 * Environment for the `dsh` child process.
 *
 * D-13: drop `ELECTRON_RUN_AS_NODE` and every `VSCODE_*` variable — the extension host is an
 * Electron process and leaking those makes the runtime's own `npx`/Node children misbehave.
 *
 * D-10 (revised 2026-12-19): credential-shaped variables are passed through, not stripped. The
 * rc.4 contract run showed the runtime resolves credentials from `~/.dsh` *and* its environment;
 * stripping them would silently break users whose runtime depends on them. Logs record names only.
 */
export function childEnv(extra = {}, base = process.env) {
  const env = { ...base, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(env)) if (key.startsWith('VSCODE_')) delete env[key]
  return env
}

const SENSITIVE_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i

/** Names of credential-shaped variables present in `env` — never their values. */
export function sensitiveNames(env = process.env) {
  return Object.keys(env).filter((k) => SENSITIVE_NAME.test(k)).sort()
}
