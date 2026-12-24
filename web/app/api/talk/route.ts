import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb, type Db } from '@/lib/db/client'
import { readSellerProfile } from '@/lib/auth-db'
import { sameOriginJson } from '@/lib/same-origin'
import { rateLimit } from '@/lib/rate-limit'
import { denied } from '@/lib/workspace-access'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { interpretTurn, talkInput, type TalkError } from '@/lib/talk/turn'
import { talkEnabled } from '@/lib/talk/enabled'

const STATUS: Record<TalkError, number> = { no_model: 503, spend_limit: 429, accounting_pending: 503, spend_refused: 503, unavailable: 502, unreadable: 502 }

// #2552: one message of Home's conversation, read into one action (lib/talk/turn.ts). It reads the account's saved offer
// and makes one bounded model call on the account's spend pool, and a second to confirm a send (lib/talk/send-gate.ts);
// it starts, writes and sends nothing itself. Off unless
// DAZL_TALK_ENABLED=1 (lib/talk/enabled.ts): then, past the sign-in and role checks every session route makes, it
// answers 404 and reads nothing more.
export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!talkEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const raw = await req.text()
  if (raw.length > 8000) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  let body: unknown
  try { body = JSON.parse(raw) } catch { return NextResponse.json({ error: 'Bad request' }, { status: 400 }) }
  const input = talkInput(body)
  if (!input) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  // Each message is a paid call: a looping page is stopped here, before the spend pool.
  const rl = await rateLimit(`talk:${user.tenantId}`, 60, 60 * 60 * 1000)
  if (rl.unavailable) return NextResponse.json({ error: 'unavailable' }, { status: 503, headers: { 'Retry-After': String(rl.retryAfterS) } })
  if (!rl.ok) return NextResponse.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': String(rl.retryAfterS) } })
  let db: Db
  let sells: string
  try { db = await getDb(); sells = (await readSellerProfile(db, user.tenantId)).sells }
  catch (e) {
    captureError(e, { source: 'route', where: '/api/talk', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) })
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }
  const out = await interpretTurn(db, user.tenantId, input.message, { ...input.ctx, sells })
  if ('error' in out) return NextResponse.json({ error: out.error }, { status: STATUS[out.error] })
  return NextResponse.json({ turn: out.turn })
}
