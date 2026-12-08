import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { getDb } from '@/lib/db/client'
import { listPlanInterest } from '@/lib/plan-interest'

// GetFoolish/dazl-qa#2 operator read: how many accounts pressed "Tell me when plans open" and the address, reason and
// time of each, newest first (lib/plan-interest.ts), so the owner can mail them when plans open. No account or
// workspace id. Operator only: the same shared secret as /api/internal/tick and /api/internal/spend-caps. Without it
// configured, or with a wrong one, the route does not exist (404).
export async function GET(req: NextRequest) {
  const secret = process.env.AUTOPILOT_TICK_SECRET
  const got = req.headers.get('authorization') ?? ''
  const want = `Bearer ${secret}`
  // compare BYTES: a non-ASCII header can match the string length but not the byte length (timingSafeEqual would throw)
  const a = Buffer.from(got), b = Buffer.from(want)
  if (!secret || a.length !== b.length || !timingSafeEqual(a, b)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json(await listPlanInterest(await getDb()), { headers: { 'Cache-Control': 'no-store' } })
}
