/** Pure HTML shell substitution for webview/index.html (kept vscode-free for unit tests). */
export function renderShell(template, { cspSource, nonce, jsUri, cssUri }) {
  return template
    .replaceAll('{{CSP_SOURCE}}', cspSource)
    .replaceAll('{{Nonce}}', nonce)
    .replaceAll('{{JS_URI}}', jsUri)
    .replaceAll('{{CSS_URI}}', cssUri)
}
