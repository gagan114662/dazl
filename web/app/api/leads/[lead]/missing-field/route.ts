import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { sameOriginJson } from '@/lib/same-origin'
import { rateLimit } from '@/lib/rate-limit'
import { denied } from '@/lib/workspace-access'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { isRerunField } from '@/lib/discover/missing-field'
import { rerunFieldOffers, rerunLeadField } from '@/lib/discover/rerun-field'

// #1402: one missing field of a saved lead, looked up again without a new search (lib/discover/rerun-field.ts).
// GET: which fields are missing and what looking each one up costs, before anything runs. POST { field }: looks up that one
// field by reading the company's own website again. Free: no model call, no paid search, nothing reserved or charged.
const LEAD_ID = /^[a-f0-9]{24}$/

export async function GET(_req: NextRequest, { params }: { params: Promise<{ lead: string }> }) {
  const { lead } = await params
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  if (!LEAD_ID.test(lead)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const offers = await rerunFieldOffers(getScanDb(), user.tenantId, lead)
  if (!offers) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json(offers)
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ lead: string }> }) {
  const { lead } = await params
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad origin' }, { status: 403 })
  if (!LEAD_ID.test(lead)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  let body: unknown
  try { body = await req.json() } catch { body = null }
  const field = body && typeof body === 'object' && !Array.isArray(body) ? (body as { field?: unknown }).field : undefined
  if (!isRerunField(field)) return NextResponse.json({ error: 'Pick one missing field to look up' }, { status: 400 })
  // The workspace's own limit and the lead's. One lookup of a lead runs at a time: while one is reading, the next is told so (409).
  if (!(await rateLimit(`missing-field:${user.tenantId}`, 10, 60_000)).ok || !(await rateLimit(`missing-field:${user.tenantId}:${lead}`, 2, 60_000)).ok)
    return NextResponse.json({ error: 'Too many lookups. Try again in a minute.' }, { status: 429 })
  let r: Awaited<ReturnType<typeof rerunLeadField>>
  try { r = await rerunLeadField(getScanDb(), user.tenantId, lead, field, { signal: AbortSignal.timeout(60_000), leases: await getDb() }) }
  catch (e) {
    captureError(e, { source: 'route', where: '/api/leads/[lead]/missing-field', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) })
    return NextResponse.json({ error: 'The lookup could not run; try again.' }, { status: 500 })
  }
  if (r.status === 'not_found') return NextResponse.json({ error: 'Lead not found' }, { status: 404 })
  if (r.status === 'disabled') return NextResponse.json({ error: 'Reading company websites is turned off' }, { status: 503 })
  if (r.status === 'search_running' || r.status === 'already_running') return NextResponse.json({ error: r.says }, { status: 409 })
  if (r.status === 'not_offered') return NextResponse.json({ error: r.says }, { status: 422 })
  return NextResponse.json(r)
}
