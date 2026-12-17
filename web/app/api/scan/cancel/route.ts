import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { cancelJob } from '@/lib/scan/store-db'
import { sameOriginJson } from '@/lib/same-origin'
import { denied } from '@/lib/workspace-access'

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const body = await req.json().catch(() => null)
  if (typeof body?.job_id !== 'string' || !/^[a-f0-9]{24}$/.test(body.job_id)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const r = await cancelJob(await getDb(), user.tenantId, body.job_id)
  if (!r.ok) return NextResponse.json({ error: r.reason }, { status: r.reason === 'not_found' ? 404 : 409 })
  // A search stopped after it saved leads is finished, with what it found so far.
  if (r.kept_leads) return NextResponse.json({ cancelled: true, kept_leads: r.kept_leads, provider_work_stopped: false, note: `Stopped. The ${r.kept_leads === 1 ? 'lead' : `${r.kept_leads} leads`} found so far ${r.kept_leads === 1 ? 'is' : 'are'} kept. No new steps will start.` })
  return NextResponse.json({ cancelled: true, provider_work_stopped: false, note: r.was_running ? 'Stop requested. No new steps will start and results are discarded, but the step already running (it can include several provider and page calls) may continue for a while and still be billed. This scan holds its slot for a few minutes.' : 'Cancelled before it started.' })
}
