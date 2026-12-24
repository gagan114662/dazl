import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { campaignsLimit, historyCampaignsDb, listCampaignsNow } from '@/lib/outreach/campaigns'
import { getDb } from '@/lib/db/client'
import { historyJobs } from '@/lib/scan/history-jobs'
import { campaignStatus } from '@/lib/run-status'

// The campaign view: one row per recent search with its funnel and next action. Read-only, the user's own data only.
// ?limit=N (1-20, default 10): the Leads history (#1136) asks for 20, the size of its own list (lib/scan/history-jobs.ts),
// so every past scan it shows has its current status.
export async function GET(req?: NextRequest) {
  const limit = campaignsLimit(req?.nextUrl?.searchParams.get('limit') ?? null)
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  // Each row's run status is the same recorded outcome the Leads history and the campaign page show (one record per
  // scan from historyJobs, which carries the extraction diagnostic); a row not in that read keeps its own next action.
  const adb = await getDb()
  const history = req?.nextUrl?.searchParams.get('view') === 'history'
  // &before=<search id>: the history page of searches older than that one (GET /api/scan/jobs?before=), for its cards.
  const before = history ? req?.nextUrl?.searchParams.get('before') ?? null : null
  if (before !== null && !/^[a-f0-9]{24}$/.test(before)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const jobs = new Map((await historyJobs(adb, user.tenantId, { before: before ?? undefined })).map(j => [j.id, j]))
  // ?view=history (#1136, HIST-BATCH): the Leads history's cards - only the current split of the very scans that history lists (same ids, so
  // no LIMIT tie can drop one), in a bounded number of queries; never the full campaign pipeline on the Leads page's request path.
  if (history)
    return NextResponse.json({ campaigns: (await historyCampaignsDb(adb, user.tenantId, [...jobs.keys()])).map(c => campaignStatus(c, (jobs.get(c.id) as never) ?? null)) })
  return NextResponse.json({ campaigns: (await listCampaignsNow(getScanDb(), user.tenantId, limit)).map(c => campaignStatus(c, (jobs.get(c.id) as never) ?? null)) })
}
