import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { hasDraftPlaceholder } from '@/lib/outreach/draft-feedback'
import { approve, changeReviewedDraft, editDraft, undoDraftApproval, markAskedToStop, markSentManually, OutreachError, resolveUncertain, sendCapToday, sendMessage, skip } from '@/lib/outreach/service'
import { markFollowupSentManually } from '@/lib/outreach/copy-out'
import { sendDayStart } from '@/lib/outreach/send-budget'
import { readAccountZone } from '@/lib/account-zone'
import { getDb } from '@/lib/db/client'
import { sendTestToSelf } from '@/lib/outreach/test-send'
import { sameOriginJson } from '@/lib/same-origin'
import { rateLimit } from '@/lib/rate-limit'
import { audit } from '@/lib/audit-route'
import { denied } from '@/lib/workspace-access'
import type { Action } from '@/lib/workspaces'
import { track } from '@/lib/analytics/track'

const STATUS: Record<string, number> = { placeholder: 422, not_sales_contact: 422, lead_currentness_unconfirmed: 409, lead_ungraded: 409, lead_excluded: 422, lead_existing_customer: 422, lead_evidence_withdrawn: 409, lead_research_only: 409, lead_needs_review: 409, lead_shared_inbox: 409, recipient_provenance_missing: 409, domain_unconfirmed: 409, review_unreadable: 409, not_found: 404, already_sending: 409, already_uncertain: 409, not_approved: 409, not_a_draft: 409, not_editable: 409, not_skippable: 409, not_uncertain: 409, suppressed: 409, recipient_cooldown: 409, recipient_contacted_since_approval: 409, account_cooldown: 409, account_contacted_since_approval: 409, draft_changed: 409, daily_cap: 429, gmail_rate_limited: 429, smtp_sign_in_failed: 409, smtp_rejected: 422, smtp_unavailable: 503, changed_since_approval: 409, copy_out_sequence: 409, paused: 409, reply_sync_stale: 409, converted: 409, followup_not_due: 409, not_sent_manually: 409, phone_not_published: 422, phone_opted_out: 409, fixture_recipient: 422, sent_on_whatsapp: 409 }

async function guard(req: NextRequest, id: string, action: Action) {
  const user = await requireUser()
  if (!user) return { res: NextResponse.json({ error: 'Not signed in' }, { status: 401 }) }
  const no = denied(user, action)
  if (no) return { res: no }
  if (!sameOriginJson(req)) return { res: NextResponse.json({ error: 'Bad request' }, { status: 400 }) }
  if (!/^[a-f0-9]{24}$/.test(id)) return { res: NextResponse.json({ error: 'Not found' }, { status: 404 }) }
  return { user }
}
// #1618: a refusal at the daily cap carries the cap, so the page can say how many were sent today.
// #1805: it also carries when sending resumes — the manual cap restarts at the next midnight in the
// account's own zone (#2054, send-budget.ts) — so the page can give the reset time in the user's own
// timezone, never a raw code.
const fail = async (e: unknown, tenantId?: string) => {
  if (e instanceof OutreachError) {
    // #2054: the zone is read on the Db layer (lib/account-zone.ts), never a synchronous read of the raw store
    const zone = e.code === 'daily_cap' && tenantId ? await readAccountZone(await getDb(), tenantId) : null
    return NextResponse.json({ error: e.code, ...(e.code === 'daily_cap' && tenantId ? { cap: sendCapToday(getScanDb(), tenantId, undefined, zone).cap, resets_at: sendDayStart(Math.floor(Date.now() / 1000), zone) + 86400 } : {}) }, { status: STATUS[e.code] ?? 400 })
  }
  throw e
}

// Edit subject and body. Any edit removes the approval.
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const g = await guard(req, id, 'operate')
  if (!g.user) return g.res
  const body = await req.json().catch(() => null)
  if (body?.action === 'undo_approval') {
    if (!Number.isSafeInteger(body.words_rev) || body.words_rev < 0) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
    if (!undoDraftApproval(getScanDb(), g.user.tenantId, id, body.words_rev)) {
      return NextResponse.json({ error: 'approval_changed' }, { status: 409 })
    }
    await audit(g.user, req, { action: 'outreach.undo_approval', resource: 'message', id, summary: { actor_role: g.user.role } })
    return NextResponse.json({ ok: true, status: 'draft' })
  }
  if (typeof body?.subject !== 'string' || typeof body?.body !== 'string') return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  if (hasDraftPlaceholder(body.subject, body.body)) return NextResponse.json({ error: 'placeholder' }, { status: 422 })
  try {
    const db = getScanDb()
    const tenantId = g.user.tenantId
    changeReviewedDraft(db, tenantId, id, body.words_rev, body.reviewed_status ?? 'draft', () =>
      editDraft(db, tenantId, id, { subject: body.subject, body: body.body }))
    return NextResponse.json({ ok: true })
  } catch (e) { return await fail(e) }
}

// Actions: approve, skip, send, test (to the user's own inbox), mark_sent, retry. One message per call, always a person's click.
// Copy-out (Refs #2198), for a workspace with no mailbox connected: approve_copy approves an email the person will send
// themselves (every approval check but the mailbox); sent_manually records that they sent it from their own email app
// (words_rev names the words they copied); followup_sent_manually records its one follow-up the same way. dazl sends
// nothing on these. Contact depth: sent_on_whatsapp records the same approved email sent from WhatsApp's click-to-chat to
// a number the company publishes (phone, words_rev); asked_to_stop records that the person asked not to be contacted
// again, which stops email, phone and WhatsApp together.
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const g = await guard(req, id, 'operate')
  if (!g.user) return g.res
  const body = await req.json().catch(() => null)
  const action = body?.action
  const db = getScanDb()
  try {
    if (action === 'approve' || action === 'approve_copy') {
      changeReviewedDraft(db, g.user.tenantId, id, body.words_rev, 'draft', () => {
        if (action === 'approve') approve(db, g.user.tenantId, id)
        else if (action === 'approve_copy') approve(db, g.user.tenantId, id, false, { copyOut: true })
      })
    }
    else if (action === 'skip' && body.words_rev !== undefined) {
      changeReviewedDraft(db, g.user.tenantId, id, body.words_rev, 'draft', () => skip(db, g.user.tenantId, id))
    }
    else if (action === 'skip') skip(db, g.user.tenantId, id)
    else if (action === 'mark_sent') resolveUncertain(db, g.user.tenantId, id, 'sent')
    else if (action === 'retry') resolveUncertain(db, g.user.tenantId, id, 'retry')
    else if (action === 'send') {
      const no = denied(g.user, 'send'); if (no) return no
      if (!(await rateLimit(`send:${g.user.tenantId}`, 60, 60 * 60 * 1000)).ok) return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
      // a message that was already sent is answered 'sent' again without sending: that repeat records nothing
      const already = (db.prepare('SELECT status FROM outreach_messages WHERE id = ? AND tenant_id = ?').get(id, g.user.tenantId) as { status: string } | undefined)?.status === 'sent'
      const result = await sendMessage(db, g.user.tenantId, id, { reviewedWords: body.words_rev === undefined ? 0 : body.words_rev })
      // the outcome only; the recipient, subject and body stay in the outreach store
      if (!already) await audit(g.user, req, { action: 'outreach.send', resource: 'message', id, summary: { outcome: result } })
      if (!already && result === 'sent') track('email_sent', g.user.tenantId, { message_id: id })
      return NextResponse.json({ result })
    }
    else if (action === 'sent_manually' || action === 'followup_sent_manually') {
      // recording a contact with a third party: the same role a Send needs
      const no = denied(g.user, 'send'); if (no) return no
      if (action === 'sent_manually' && !Number.isInteger(body?.words_rev)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
      const result = action === 'sent_manually' ? await markSentManually(db, g.user.tenantId, id, { wordsRev: body.words_rev }) : await markFollowupSentManually(db, g.user.tenantId, id)
      // the outcome only; the recipient, subject and body stay in the outreach store. A repeat records nothing.
      if (result === 'recorded') await audit(g.user, req, { action: `outreach.${action}`, resource: 'message', id, summary: { outcome: 'recorded' } })
      return NextResponse.json({ result })
    }
    else if (action === 'sent_on_whatsapp') {
      // contact depth: the person sent this approved email themselves from WhatsApp's click-to-chat, to one number the
      // company publishes on its own website. Recording a contact with a third party: the same role a Send needs.
      const no = denied(g.user, 'send'); if (no) return no
      if (!Number.isInteger(body?.words_rev) || typeof body?.phone !== 'string' || !/^\+[1-9]\d{7,14}$/.test(body.phone)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
      const result = await markSentManually(db, g.user.tenantId, id, { wordsRev: body.words_rev, whatsapp: body.phone })
      // the outcome only; the number and the words stay in the outreach store
      if (result === 'recorded') await audit(g.user, req, { action: 'outreach.sent_on_whatsapp', resource: 'message', id, summary: { outcome: 'recorded' } })
      return NextResponse.json({ result })
    }
    else if (action === 'asked_to_stop') {
      // they asked not to be contacted again, on any channel: email, phone and WhatsApp all stop
      markAskedToStop(db, g.user.tenantId, id)
      await audit(g.user, req, { action: 'outreach.asked_to_stop', resource: 'message', id, summary: { outcome: 'recorded' } })
      return NextResponse.json({ result: 'recorded' })
    }
    else if (action === 'test') {
      // #1709: the final email to the user's own Gmail address only (lib/outreach/test-send). The draft is untouched.
      const no = denied(g.user, 'send'); if (no) return no
      if (!(await rateLimit(`send:${g.user.tenantId}`, 60, 60 * 60 * 1000)).ok) return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
      const to = await sendTestToSelf(db, g.user.tenantId, id)
      await audit(g.user, req, { action: 'outreach.test_send', resource: 'message', id, summary: { outcome: 'sent' } })
      return NextResponse.json({ result: 'test_sent', to })
    } else return NextResponse.json({ error: 'Bad request' }, { status: 400 })
    const approved = action === 'approve' || action === 'approve_copy'
    // Keep the role used to authorize this decision. Later membership changes must not change its meaning.
    const summary = approved || action === 'skip' ? { actor_role: g.user.role } : undefined
    await audit(g.user, req, { action: `outreach.${action}`, resource: 'message', id, summary })
    if (approved) track('approve_clicked', g.user.tenantId, { message_id: id })
    return NextResponse.json({ ok: true })
  } catch (e) { return await fail(e, g.user.tenantId) }
}
