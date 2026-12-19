#!/usr/bin/env node
/**
 * Build the two bundles the extension ships:
 *   dist/extension.js  — extension host entry (ESM, Node platform, everything but `vscode` inlined)
 *   dist/webview.js    — Preact UI for the chat view (IIFE, runs inside the webview iframe)
 *
 *   node scripts/build.mjs            # both, production
 *   node scripts/build.mjs --ext      # extension only
 *   node scripts/build.mjs --webview  # webview only
 *   node scripts/build.mjs --watch    # both in watch mode (used by the F5 launch task)
 */
import * as esbuild from 'esbuild'
import { mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const watch = args.has('--watch')
const wantExt = !args.has('--webview') || args.has('--ext')
const wantWebview = !args.has('--ext') || args.has('--webview')

mkdirSync(join(root, 'dist'), { recursive: true })

const extOptions = {
  entryPoints: [join(root, 'src/extension.js')],
  outfile: join(root, 'dist/extension.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: watch ? 'inline' : false,
  minify: !watch,
  external: ['vscode'],
  logLevel: 'info',
  // ESM bundles cannot use require() directly; some deps still call it for Node builtins.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
}

const webviewOptions = {
  entryPoints: [join(root, 'webview/src/main.jsx')],
  outfile: join(root, 'dist/webview.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  sourcemap: watch ? 'inline' : false,
  minify: !watch,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  define: { 'process.env.NODE_ENV': watch ? '"development"' : '"production"' },
  logLevel: 'info',
}

if (watch) {
  const contexts = []
  for (const options of [wantExt && extOptions, wantWebview && webviewOptions].filter(Boolean)) {
    const ctx = await esbuild.context(options)
    await ctx.watch()
    contexts.push(ctx)
  }
  console.log('[build] watching…')
} else {
  if (wantExt) await esbuild.build(extOptions)
  if (wantWebview) await esbuild.build(webviewOptions)
  console.log('[build] done')
}
