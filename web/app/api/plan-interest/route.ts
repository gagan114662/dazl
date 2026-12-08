import { NextRequest, NextResponse } from 'next/server'
import { getDb } from '@/lib/db/client'
import { requireUser } from '@/lib/scan/service'
import { sameOriginJson } from '@/lib/same-origin'
import { rateLimit } from '@/lib/rate-limit'
import { billingAvailable } from '@/lib/beta'
import { savePlanInterest } from '@/lib/plan-interest'
import { planInterestReason } from '@/lib/plan-interest-copy'

// GetFoolish/dazl-qa#2, owner decision 2026-12-08: "Tell me when plans open" (app/app/plan-interest-box.tsx). Saves the
// signed-in account's own address, once; a repeat answers the same and saves nothing more. Who, where and which
// address come only from the session: the body may name the refusal that led here ({ reason }, kept only when it is
// one of a fixed list) and nothing else in it is read. Every member may ask for themselves, so there is no role check.
// No email is sent. Once a plan can be bought the box is not shown and this answers 409.
export async function POST(req: NextRequest) {
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  if (billingAvailable()) return NextResponse.json({ error: 'plans_open' }, { status: 409 })
  if (!(await rateLimit(`plan-interest:${user.actorId}`, 10, 60 * 60 * 1000)).ok) return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
  const body = await req.json().catch(() => null) as { reason?: unknown } | null
  const saved = await savePlanInterest(await getDb(), { userId: user.actorId, workspaceId: user.tenantId, email: user.email, reason: planInterestReason(body?.reason) })
  return NextResponse.json({ plan_interest: true, email: saved.email })
}
