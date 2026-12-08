import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { getDb } from '@/lib/db/client'
import { listPlanInterest, markPlanInterestNotified, PLAN_INTEREST_LIST_MAX } from '@/lib/plan-interest'

// GetFoolish/dazl-qa#2 operator door for "Tell me when plans open" (lib/plan-interest.ts), so the owner can mail each
// account once when plans open. Operator only: the same shared secret as /api/internal/tick and
// /api/internal/spend-caps. Without it configured, or with a wrong one, the routes do not exist (404).
//   GET                  { count, rows: [{ user_id, email, email_shown, reason, created_at, notified_at }] }, newest
//                        first. email is the account's CURRENT address (the one to mail); email_shown is what the box
//                        named at the press.
//   GET ?unnotified=1    only the accounts not yet recorded as mailed: what a mailing exports.
//   POST { user_ids }    records that the one email was sent to that batch; answers { marked } (how many were newly
//                        marked). A marked account never comes back from ?unnotified=1, so a second export cannot
//                        mail anyone twice.
// Nothing here sends an email.
function operator(req: NextRequest): boolean {
  const secret = process.env.AUTOPILOT_TICK_SECRET
  const got = req.headers.get('authorization') ?? ''
  const want = `Bearer ${secret}`
  // compare BYTES: a non-ASCII header can match the string length but not the byte length (timingSafeEqual would throw)
  const a = Buffer.from(got), b = Buffer.from(want)
  return !!secret && a.length === b.length && timingSafeEqual(a, b)
}
const NOT_FOUND = () => NextResponse.json({ error: 'Not found' }, { status: 404 })
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest) {
  if (!operator(req)) return NOT_FOUND()
  return NextResponse.json(await listPlanInterest(await getDb(), { unnotified: req.nextUrl.searchParams.get('unnotified') === '1' }), { headers: NO_STORE })
}

export async function POST(req: NextRequest) {
  if (!operator(req)) return NOT_FOUND()
  const body = await req.json().catch(() => null) as { user_ids?: unknown } | null
  const ids = body?.user_ids
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > PLAN_INTEREST_LIST_MAX || !ids.every(x => typeof x === 'string' && x.length > 0 && x.length <= 200)) {
    return NextResponse.json({ error: 'invalid_user_ids' }, { status: 400, headers: NO_STORE })
  }
  return NextResponse.json({ marked: await markPlanInterestNotified(await getDb(), ids as string[]) }, { headers: NO_STORE })
}
