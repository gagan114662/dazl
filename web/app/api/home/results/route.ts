import { NextRequest, NextResponse } from 'next/server'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { homeResults, RESULTS_WINDOW_DAYS } from '@/lib/outreach/home-results'
import { repliesObserved } from '@/lib/outreach/reply-reading'

// #1040: Home's last-30-days results for the signed-in workspace (counts and the 5 latest leads and replies). Read-only,
// tenant-scoped; a store that cannot be read answers 503 so Home says so instead of showing zeros.
export async function GET(req?: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  try {
    const db = await getDb()
    const now = Math.floor(Date.now() / 1000)
    // a mailbox that sent in this window is not read: Replied and Interested are unknown (null), never a 0 nobody observed
    return NextResponse.json(await homeResults(db, user.tenantId, now, await repliesObserved(db, user.tenantId, now - RESULTS_WINDOW_DAYS * 86400)), { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    captureError(e, { source: 'route', where: '/api/home/results', method: 'GET', tenantId: user.tenantId, requestId: req ? requestIdOf(req) : undefined })
    return NextResponse.json({ error: 'Could not read your results right now' }, { status: 503 })
  }
}
