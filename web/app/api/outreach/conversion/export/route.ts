import { NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { conversionCsv, conversionReport } from '@/lib/outreach/conversion'
import { getDb } from '@/lib/db/client'
import { repliesObserved } from '@/lib/outreach/reply-reading'
import { denied } from '@/lib/workspace-access'

// The Inbox "by signal" report as a CSV (#1591): the same read as GET /api/outreach/conversion, so the file and the
// page always carry the same numbers. Counts only: no company, person, address or message text.
export async function GET() {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'export'); if (no) return no
  const db = await getDb()
  const report = await conversionReport(db, user.tenantId, await repliesObserved(db, user.tenantId))
  return new NextResponse(conversionCsv(report), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="dazl-signal-conversion.csv"', 'cache-control': 'no-store' },
  })
}
