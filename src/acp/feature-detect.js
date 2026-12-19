/**
 * Feature detection from the `initialize` response (PLAN D-3). DSH extends ACP v1 with
 * `session/list|resume|close` and HTTP MCP; a stock v1 agent lacks them. Nothing here
 * throws — missing capabilities become `false` and the controller degrades gracefully.
 */
export const KNOWN_PROTOCOL_VERSION = 1

const has = (obj, key) => Boolean(obj && typeof obj === 'object' && key in obj)

/**
 * @param {{ protocolVersion?: number, agentInfo?: { name?: string, version?: string },
 *           agentCapabilities?: { sessionCapabilities?: object, mcpCapabilities?: object, promptCapabilities?: object },
 *           authMethods?: unknown[] }} response
 */
export function detectFeatures(response = {}) {
  const caps = response.agentCapabilities ?? {}
  const session = caps.sessionCapabilities ?? {}
  const mcp = caps.mcpCapabilities ?? {}
  const prompt = caps.promptCapabilities ?? {}
  const warnings = []
  if (response.protocolVersion !== KNOWN_PROTOCOL_VERSION) {
    warnings.push(response.protocolVersion === undefined
      ? 'Runtime did not report a protocol version.'
      : `Runtime speaks ACP protocol ${response.protocolVersion}; this extension was built against ${KNOWN_PROTOCOL_VERSION}.`)
  }
  if (!has(session, 'resume')) warnings.push('Runtime cannot resume sessions; reload recovery is disabled.')
  if (!has(mcp, 'http')) warnings.push('Runtime cannot mount HTTP MCP servers; IDE tools (diagnostics, diff review) are disabled.')
  return {
    protocolVersion: response.protocolVersion ?? null,
    agentInfo: { name: response.agentInfo?.name ?? null, version: response.agentInfo?.version ?? null },
    session: { close: has(session, 'close'), list: has(session, 'list'), resume: has(session, 'resume') },
    mcp: { http: has(mcp, 'http') },
    prompt: { image: has(prompt, 'image') && prompt.image !== false, audio: has(prompt, 'audio') && prompt.audio !== false, embeddedContext: has(prompt, 'embeddedContext') && prompt.embeddedContext !== false },
    needsAuth: Array.isArray(response.authMethods) && response.authMethods.length > 0,
    warnings,
  }
}
