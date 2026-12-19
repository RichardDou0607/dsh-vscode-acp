import { useT } from '../i18n/index.js'

/**
 * Context usage as a native <progress>: it needs no inline style (the webview CSP
 * has no 'unsafe-inline' for style-src), is accessible, and is recolored per level
 * through --vscode-charts-* variables.
 */
export default function UsageBar({ usage }) {
  const t = useT()
  const used = Number(usage?.used)
  const size = Number(usage?.size)
  if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return null
  const pct = Math.min(100, Math.max(0, (used / size) * 100))
  const level = pct >= 90 ? 'critical' : pct >= 70 ? 'warn' : 'ok'
  const percent = `${pct.toFixed(0)}%`
  return (
    <div class="usage" data-level={level} title={t('usage.title', { percent, used: used.toLocaleString(), size: size.toLocaleString() })}>
      <progress class="usage-bar" max={100} value={pct} aria-label={t('usage.label')} />
      <span class="usage-text">
        {percent} · {compact(used)}/{compact(size)}
      </span>
    </div>
  )
}

/** 84_000 → '84k', 1_250_000 → '1.3M'. */
function compact(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '')}k`
  return String(n)
}
