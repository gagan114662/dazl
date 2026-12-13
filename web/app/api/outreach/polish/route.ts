import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { polishDraft } from '@/lib/outreach/draft-llm'
import { sameOriginJson } from '@/lib/same-origin'
import { rateLimit } from '@/lib/rate-limit'
import { denied } from '@/lib/workspace-access'

// Explicit, per-draft AI rewrite. This is the ONLY user-facing path that runs the
// polish: it needs its own click every
// time - nothing here implies standing permission, and draft creation never calls it.
export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  if (!(await rateLimit(`polish:${user.tenantId}`, 30, 60 * 60 * 1000)).ok) return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
  const body = await req.json().catch(() => null)
  if (typeof body?.message_id !== 'string' || !/^[a-f0-9]{24}$/.test(body.message_id)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  // #830: a draft that is not this workspace's own is not found (never a 200)
  if (!getScanDb().prepare('SELECT 1 FROM outreach_messages WHERE id = ? AND tenant_id = ?').get(body.message_id, user.tenantId)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const r = await polishDraft(getScanDb(), user.tenantId, body.message_id, user.business_name)
  if (!r.rewritten) {
    const note = {
      no_key: 'AI rewrite is unavailable right now. Your original draft is unchanged.',
      spend_limit: 'Your workspace AI spend limit for today or this month is reached, so the draft was not rewritten (nothing was charged). The template draft is unchanged.',
      no_profile: 'Add what you sell (positioning) in Settings first - without it the rewrite would have to invent an offer.',
      offer_unreadable: 'What this play sells could not be read just now, so the draft was not rewritten. Try again in a moment.',
      offer_conflict: 'This play\'s request names a different offer than the one it was created with. Choose what this play sells on its campaign page first.',
      no_evidence: 'This lead has no quote that dazl checked on its page, so a rewrite would have nothing of theirs to cite. Nothing was charged and the original draft is unchanged.',
      ungrounded: 'The rewrite did not stick to what was found about this lead and what you offer (it left out the evidence or your offer, or added a figure, link or blank of its own), so it was discarded - the original draft is unchanged.',
      unusable: 'The rewrite came back unusable - the original draft is unchanged.',
      blocked_claim: 'The rewrite asserted an unverified claim, so it was discarded - the original draft is unchanged.',
      error: 'The rewrite failed - the original draft is unchanged.',
    }[r.reason]
    return NextResponse.json({ rewritten: false, reason: r.reason, note, usage: r.usage })
  }
  return NextResponse.json({ rewritten: true, vendor: r.vendor, usage: r.usage })
}
