import { NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { searchesThisMonth } from '@/lib/billing/searches-this-month'

// #2340: Settings > Plan's "What used your searches": the signed-in workspace's own searches this UTC month and what each used.
// Read-only; the tenant comes only from the session.
export async function GET() {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  return NextResponse.json(await searchesThisMonth(await getDb(), user.tenantId))
}
