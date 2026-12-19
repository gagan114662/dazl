// #1672: what is kept of a browser's Content-Security-Policy violation report (app/api/csp-report). A report is written by
// the browser about a page, so it can hold the page's full address, a sample of the script and the whole policy. Only three
// facts are kept, each reduced to a closed form: which directive, what kind of thing or which origin was refused, and the page's
// route TEMPLATE (lib/ops/routes.ts: never the path as typed, so no id, no query string, nothing of a tenant's).
import { routeTemplate } from './request-log.ts'

export const MAX_CSP_REPORT_BYTES = 8192

export type CspReportLine = { level: 'warn'; type: 'csp_report'; directive: string; blocked: string; path: string; disposition: 'enforce' | 'report' }

const str = (v: unknown): string => typeof v === 'string' ? v : ''
// 'inline', 'eval', 'self', 'data', ... as browsers write them, or an http(s) origin; anything else is 'other'.
function blockedKind(v: string): string {
  if (/^[a-z][a-z-]{0,23}$/.test(v)) return v
  try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : u.protocol.replace(/:$/, '').slice(0, 24) || 'other' } catch { return 'other' }
}
function pagePath(v: string): string {
  try { return routeTemplate(new URL(v, 'http://x').pathname) } catch { return '/[unknown]' }
}

// One line per report, or null when the body is not a violation report. Accepts both shapes browsers send: the report-uri one
// ({ "csp-report": { "effective-directive", "blocked-uri", "document-uri", "disposition" } }) and the Reporting API one
// ([{ type: "csp-violation", body: { effectiveDirective, blockedURL, documentURL, disposition } }], first entry only).
export function cspReportLine(body: unknown): CspReportLine | null {
  let r: Record<string, unknown> | null = null
  if (Array.isArray(body)) {
    const first = body.find(e => e && typeof e === 'object' && (e as { type?: unknown }).type === 'csp-violation') as { body?: unknown } | undefined
    if (first && first.body && typeof first.body === 'object') r = first.body as Record<string, unknown>
  } else if (body && typeof body === 'object') {
    const inner = (body as Record<string, unknown>)['csp-report']
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) r = inner as Record<string, unknown>
  }
  if (!r) return null
  const directive = (str(r['effective-directive']) || str(r.effectiveDirective) || str(r['violated-directive'])).trim().split(/\s+/)[0]
  if (!/^[a-z][a-z-]{2,29}$/.test(directive)) return null
  return {
    level: 'warn', type: 'csp_report', directive,
    blocked: blockedKind(str(r['blocked-uri']) || str(r.blockedURL)),
    path: pagePath(str(r['document-uri']) || str(r.documentURL)),
    disposition: str(r.disposition) === 'enforce' ? 'enforce' : 'report',
  }
}
