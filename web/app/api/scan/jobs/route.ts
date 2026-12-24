import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { historyPage, historyTotals } from '@/lib/scan/history-jobs'

// The leads page history list: the signed-in tenant's own past scans so a returning
// user can explicitly pick one. Read-only; same tenant scoping as every other scan read.
// ?before=<search id>: the page of searches older than that one; more says whether older ones remain.
export async function GET(req?: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const before = req?.nextUrl?.searchParams.get('before') ?? null
  if (before !== null && !/^[a-f0-9]{24}$/.test(before)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const db = await getDb()
  const page = await historyPage(db, user.tenantId, before ?? undefined)
  // totals: complete counts over all of the tenant's own searches (the jobs list is one page of 20).
  return NextResponse.json({ jobs: page.jobs, more: page.more, totals: await historyTotals(db, user.tenantId) })
}
