import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { sameOriginJson } from '@/lib/same-origin'
import { rateLimit } from '@/lib/rate-limit'
import { normalizeIcp } from '@/lib/scan/icp'
import { createWatch, listWatches, watchAction } from '@/lib/watch'
import { normalizeScanBudget } from '@/lib/scan/run-budget'
import { denied } from '@/lib/workspace-access'
import { systemMailAvailable } from '@/lib/system-mail'
import { competitorTargets } from '@/lib/linkedin-tasks/competitor-targets'
import { hasExtension } from '@/lib/linkedin-tasks/buyers'
import { watchIntervalS } from '@/lib/play-cadence'

export async function GET() {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  // emails: whether this host can send the new-leads email after a run (#1042, lib/play-mail.ts), so the Plays page
  // never promises an email the host cannot send. saved_play_interval_s: how often a play saved now repeats (#2591), for
  // the Leads button's words
  const db = await getDb()
  return NextResponse.json({ watches: await listWatches(db, user.tenantId), emails: systemMailAvailable(), linkedin_connected: await hasExtension(db, user.tenantId), saved_play_interval_s: watchIntervalS(false) })
}

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  if (!(await rateLimit(`watch:${user.tenantId}`, 30, 60_000)).ok) return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
  const body = await req.json().catch(() => null)
  const reviewed = body?.next_run_at
  if (reviewed !== undefined && (!Number.isSafeInteger(reviewed) || (body.action && body.action !== 'resume'))) {
    return NextResponse.json({ error: 'Invalid next run time' }, { status: 400 })
  }
  const db = await getDb()
  if (body?.action) {
    const id = typeof body.id === 'string' ? body.id : ''
    if (!['pause', 'resume', 'delete'].includes(body.action) || !/^[a-f0-9]{24}$/.test(id)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
    const done = await watchAction(db, user.tenantId, id, body.action, undefined, reviewed)
    if (done === false) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    if (done !== true) return NextResponse.json({ error: done.error, code: done.code }, { status: 409 })
    return NextResponse.json({ ok: true })
  }
  const query = typeof body?.query === 'string' ? body.query.trim() : ''
  const icp = normalizeIcp(body?.icp)
  if (query.length < 3 || query.length > 600 || !icp) return NextResponse.json({ error: 'A search and its profile are needed' }, { status: 400 })
  // Optional per-run budget, validated like POST /api/scan; each run is bounded separately (not the watch in total).
  const budgetSupplied = body !== null && typeof body === 'object' && 'budget' in body
  const nb = normalizeScanBudget(budgetSupplied ? body.budget : undefined, budgetSupplied)
  if (!nb.ok) return NextResponse.json({ error: 'invalid_budget', detail: nb.error }, { status: 400 })
  const targets = body?.competitor_targets === undefined ? { targets: [] } : competitorTargets(body.competitor_targets)
  if ('error' in targets) return NextResponse.json({ error: targets.error }, { status: 400 })
  if (targets.targets.length && body?.competitor_targets_confirmed !== true) return NextResponse.json({ error: 'confirm_competitor_targets' }, { status: 400 })
  const storedIcp = targets.targets.length ? { ...icp, competitor_targets: targets.targets } : icp
  const { watch, error, code } = await createWatch(db, user.tenantId, query, JSON.stringify(storedIcp), nb.value, undefined, reviewed)
  if (error) return NextResponse.json({ error, code }, { status: code ? 409 : 400 })
  return NextResponse.json({ watch })
}
