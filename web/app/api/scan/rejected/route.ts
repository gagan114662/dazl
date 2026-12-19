import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { can } from '@/lib/workspaces'
import { tenantReadDenied } from '@/lib/tenant/read-denial'
import { readRejectedLeftOut } from '@/lib/scan/rejected-left-out-read'

// Refs #754: the companies one search left out because this account rejected them, each with its reason in plain words
// and the lead to undo from (DELETE /api/leads/<lead_id>/quarantine, the lead card's own Undo). Read only. Scoped to
// the account: another account's search answers exactly like one that does not exist. can_undo says whether this
// member's role may use that Undo, so the page offers it only to someone it will work for.
export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const jobId = req.nextUrl.searchParams.get('job_id') ?? ''
  const list = /^[a-f0-9]{24}$/.test(jobId) ? await readRejectedLeftOut(await getDb(), user.tenantId, jobId) : null
  return list ? NextResponse.json({ ...list, can_undo: can(user.role, 'operate') }) : tenantReadDenied('Not found')
}
