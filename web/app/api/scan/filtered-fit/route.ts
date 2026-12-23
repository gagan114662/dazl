import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { tenantReadDenied } from '@/lib/tenant/read-denial'
import { readRunReport } from '@/lib/scan/run-report'
import { filteredFitReport } from '@/lib/scan/filtered-fit'

export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const jobId = req.nextUrl.searchParams.get('job_id') ?? ''
  if (!/^[a-f0-9]{24}$/.test(jobId)) return tenantReadDenied('Not found')
  const db = await getDb()
  const own = await db.get('SELECT id FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, user.tenantId])
  if (!own) return tenantReadDenied('Not found')
  const reports = await readRunReport(db, user.tenantId, jobId)
  const result = filteredFitReport(reports?.at(-1))
  return NextResponse.json(result ? { available: true, ...result } : { available: false, filtered: [], partial: false }, { headers: { 'Cache-Control': 'no-store' } })
}
