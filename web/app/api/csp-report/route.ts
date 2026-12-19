import { NextRequest, NextResponse } from 'next/server'
import { clientIp, rateLimit } from '@/lib/rate-limit'
import { MAX_CSP_REPORT_BYTES, cspReportLine } from '@/lib/ops/csp-report'

// #1672: where a browser reports what the /app nonce policy (lib/csp.ts, report-only for now) would refuse. Browsers send these
// on their own, signed in or not, so it is bounded instead of authenticated: never cross-origin, 60 reports per IP per 10
// minutes, at most MAX_CSP_REPORT_BYTES (a larger Content-Length is refused before the body is read, and reading stops as soon
// as the limit is passed). It reads no cookie. One log line per report with the directive, the blocked origin and the page's
// route template (lib/ops/csp-report.ts); nothing is stored. Always answers without a body.
export async function POST(req: NextRequest) {
  if (crossOrigin(req)) return new NextResponse(null, { status: 403 })
  if (!(await rateLimit(`csp-report:${clientIp(req)}`, 60, 10 * 60 * 1000)).ok) return new NextResponse(null, { status: 429 })
  if (Number(req.headers.get('content-length') ?? 0) > MAX_CSP_REPORT_BYTES) return new NextResponse(null, { status: 413 })
  const text = await readCapped(req, MAX_CSP_REPORT_BYTES)
  if (text === null) return new NextResponse(null, { status: 413 })
  let body: unknown
  try { body = JSON.parse(text) } catch { return new NextResponse(null, { status: 400 }) }
  const line = cspReportLine(body)
  if (!line) return new NextResponse(null, { status: 400 })
  try { console.log(JSON.stringify(line)) } catch { /* logging never breaks a request */ }
  return new NextResponse(null, { status: 204 })
}

// A browser's own report says where it comes from in at least one of these; a request that names another site is refused.
// A report with neither header (an older browser) is taken: it can only add a bounded log line.
function crossOrigin(req: NextRequest): boolean {
  const site = req.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin') return true
  const origin = req.headers.get('origin'), host = req.headers.get('host')
  if (!origin) return false
  try { return !host || new URL(origin).host !== host } catch { return true }
}

// The body as text, or null once it passes `max` bytes (the rest is never read).
async function readCapped(req: NextRequest, max: number): Promise<string | null> {
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.byteLength
    if (n > max) { await reader.cancel().catch(() => {}); return null }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}
