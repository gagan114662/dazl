// #1672: the nonce Content-Security-Policy for a signed-in /app page, sent by proxy.ts as Content-Security-Policy-Report-Only
// for now. The enforced policy on every page is still the static one in next.config.ts, so this one cannot break a page: what it
// would refuse is reported to /api/csp-report (lib/ops/csp-report.ts) and logged. Once production reports are clean, enforcing
// it is one line in proxy.ts (the header name). It is sent only for the /app page routes; any other path under /app is the
// prerendered not-found document and keeps the static policy alone.
//
// An /app page is rendered per request, so its scripts can carry a nonce: proxy.ts makes one per request and puts this policy on
// the request it forwards (Next reads the nonce from there and writes it on every inline script it renders for that request)
// and on the response. No 'unsafe-inline' and no 'unsafe-eval' for scripts.
//
// Next's guide says a nonce policy and a prerendered shell do not go together, and /app pages do start with a shell prerendered
// at build time (cacheComponents), with no request and so no nonce. What makes it work here:
// - the shell's script FILES are the app's own, allowed by 'self' (so no 'strict-dynamic', which would switch 'self' off);
// - the shell's inline scripts are exactly three fixed texts, allowed by sha256: the chunk-load recovery script and the stall
//   watch (lib/inline-scripts.ts: the same string the layouts emit), and React's one-line shell-time script;
// - everything after the shell is rendered for the request, with the nonce.
// test/smoke/csp.smoke.mjs holds the pages a production build really serves to this: an inline script with neither the nonce
// nor one of these hashes, or any report from a browser, fails it.
import { createHash, randomBytes } from 'node:crypto'
import { CHUNK_RECOVERY_INLINE, STALL_WATCH_INLINE } from './inline-scripts.ts'

// What React writes into a prerendered shell that has more to stream (react-dom-server shellTimeRuntimeScript).
const REACT_SHELL_TIME_SCRIPT = 'requestAnimationFrame(function(){$RT=performance.now()});'

export const CSP_REPORT_PATH = '/api/csp-report'

const SHELL_SCRIPT_HASHES = [CHUNK_RECOVERY_INLINE, STALL_WATCH_INLINE, REACT_SHELL_TIME_SCRIPT]
  .map(text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`).join(' ')

// 128 random bits, base64: new for every request.
export const newCspNonce = (): string => randomBytes(16).toString('base64')

// Style attributes stay allowed (the app and its two recovery notices set them); an inline <style> element needs the nonce.
// Everything but the script, style and report lines is the same as the static policy in next.config.ts (test/csp-1672.test.ts).
export function appContentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' ${SHELL_SCRIPT_HASHES}`,
    "style-src 'self' 'unsafe-inline'",
    `style-src-elem 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join('; ')
}
