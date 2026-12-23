import type Database from 'better-sqlite3'
import { contactPurposeRestricted } from './contact-purpose-db.ts'
import { currentnessHeld } from './currentness.ts'
import { conversionBlockedNow } from './lifecycle.ts'
import { readyMailbox } from './mailbox.ts'
import { anyUncertainSend, manualSendCap, tableExists } from './send-budget.ts'
import { GAPS_S, sequenceStepText } from './sequences.ts'
import { replySafetyStale } from './store.ts'
import { composeBody, copyOutBlockReason, crossPlayCooldown, leadPhones, phoneOptedOut, copyOutEmail, domainHoldCode, domainReviewHeld, getSettings, isSuppressed, leadEvidenceEligible, leadHeld, leadHoldCode, OutreachError, dispatchMailboxHold, recipientAllowed, recipientRefusalCode, sendBlockReason, sentToday, testFixtureSend, unsubToken, type Deps } from './service.ts'
import { readAccountZone } from '../account-zone.ts'
import { asDb } from '../db/client.ts'
import { getMasterKey } from '../secrets.ts'
import type { CopyOutView, ManualFollowupView, WhatsAppView } from './copy-out-text.ts'
import { whatsappHref } from './phone.ts'
import { readAccountMarket } from '../settings/search-market-store.ts'

// Copy-out after the first email (Refs #2198). An email the person sent themselves has no thread dazl can read: reply sync
// reads only what a connected mailbox sent, so no automatic follow-up is ever built on it (warm follow-ups need a read
// thread, a sequence needs its first step sent by dazl). Instead the one follow-up a sequence would send (its step-2 nudge,
// GAPS_S[1] after the first email) is shown as another email to copy out, and only while every guard allows it. The first
// of those is reply freshness (store.ts replySafetyStale): with no mailbox reading replies, dazl cannot know they did not
// answer or unsubscribe, so the follow-up stays held with that reason. dazl sends nothing here either.

interface ManualRow { id: string; lead_id: string; to_email: string; subject: string; status: string; test: number; words_rev: number; sent_manually_at: number | null; followup_sent_manually_at: number | null; whatsapp_to: string | null }
const manualRow = (db: Database.Database, tenantId: string, id: string) =>
  db.prepare('SELECT id, lead_id, to_email, subject, status, test, words_rev, sent_manually_at, followup_sent_manually_at, whatsapp_to FROM outreach_messages WHERE id = ? AND tenant_id = ?').get(id, tenantId) as ManualRow | undefined

const paused = (db: Database.Database, tenantId: string) =>
  tableExists(db, 'autopilot_settings') && !!(db.prepare('SELECT paused FROM autopilot_settings WHERE tenant_id = ?').get(tenantId) as { paused: number } | undefined)?.paused

// Why the follow-up to this email is held right now (a code), or null. The same holds a Send runs for the recipient and the
// lead, then reply freshness, the sender details (the footer goes into the copied text) and the day's limit.
function followupHold(db: Database.Database, tenantId: string, m: ManualRow, now: number, zone?: string | null): string | null {
  const fixture = testFixtureSend(db, tenantId, m)
  if (isSuppressed(db, tenantId, m.to_email)) return 'suppressed'
  // sent on WhatsApp: their answer is in the person's own chat, which dazl can't read, so no email follow-up is lined up
  if (m.whatsapp_to) return 'sent_on_whatsapp'
  if (contactPurposeRestricted(db, tenantId, m.lead_id, m.to_email)) return 'not_sales_contact'
  const hold = dispatchMailboxHold(db, tenantId, m.lead_id, m.to_email)
  if (hold) return hold
  if (!recipientAllowed(db, tenantId, m.to_email)) return recipientRefusalCode(tenantId, m.to_email)
  if (leadHeld(db, tenantId, m.lead_id)) return leadHoldCode(db, tenantId, m.lead_id)
  if (!fixture && currentnessHeld(db, tenantId, m.lead_id)) return 'lead_currentness_unconfirmed'
  if (!fixture && !leadEvidenceEligible(db, tenantId, m.lead_id)) return 'lead_evidence_withdrawn'
  if (!fixture && domainReviewHeld(db, tenantId, m.lead_id, m.to_email)) return domainHoldCode(db, tenantId, m.lead_id, m.to_email)
  if (!fixture && conversionBlockedNow(db, tenantId, m.to_email)) return 'converted'
  if (anyUncertainSend(db, tenantId)) return 'already_uncertain'
  if (paused(db, tenantId)) return 'paused'
  if (!fixture && replySafetyStale(db, tenantId, m.to_email, now)) return 'reply_sync_stale'
  if (!getSettings(db, tenantId)) return 'sender_identity_missing'
  if (sentToday(db, tenantId, now, zone) + 1 > manualSendCap(db, tenantId, now)) return 'daily_cap'
  return null
}

type FollowupState = { state: 'sent'; at: number } | { state: 'held'; reason: string } | { state: 'scheduled'; due_at: number } | { state: 'ready'; due_at: number }

function followupState(db: Database.Database, tenantId: string, m: ManualRow, now: number, zone?: string | null, recording = false): FollowupState | null {
  if (m.status !== 'sent' || m.sent_manually_at == null) return null
  if (m.followup_sent_manually_at != null) return { state: 'sent', at: Number(m.followup_sent_manually_at) }
  const hold = followupHold(db, tenantId, m, now, zone)
  if (hold) return { state: 'held', reason: hold }
  const due = Number(m.sent_manually_at) + GAPS_S[1]
  if (now < due) return { state: 'scheduled', due_at: due }
  const cooldown = recording || testFixtureSend(db, tenantId, m) ? null : crossPlayCooldown(db, tenantId, m.to_email, m.lead_id, now)
  return cooldown ? { state: 'held', reason: cooldown } : { state: 'ready', due_at: due }
}

// The follow-up email to copy: a reply on the same subject, the sequence's step-2 words for this lead, then the sender's
// name, mailing address and the message's own unsubscribe link. null when the lead is gone (tenant-scoped read).
function followupEmail(db: Database.Database, tenantId: string, m: ManualRow, d: Deps) {
  const lead = db.prepare('SELECT l.company, l.name, l.signal, l.source_url FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(m.lead_id, tenantId) as { company: string; name: string | null; signal: string; source_url: string } | undefined
  const s = getSettings(db, tenantId)
  if (!lead || !s) return null
  const unsubUrl = `${(d.baseUrl ?? process.env.PUBLIC_BASE_URL ?? 'https://dazl.ai').replace(/\/$/, '')}/api/unsubscribe?t=${unsubToken(m.id, d.master ?? getMasterKey())}`
  const text = sequenceStepText(2, { ...lead, name: lead.name ?? '' }, '', s.booking_url)
  return { to: m.to_email, subject: m.subject.startsWith('Re:') ? m.subject : `Re: ${m.subject}`, body: composeBody(text, s, unsubUrl) }
}

// Read-only: the follow-up view for one message the person sent themselves, or null for any other message.
export function manualFollowup(db: Database.Database, tenantId: string, id: string, o: Deps & { zone?: string | null } = {}): ManualFollowupView | null {
  const m = manualRow(db, tenantId, id)
  if (!m) return null
  const now = o.now ?? Math.floor(Date.now() / 1000)
  const st = followupState(db, tenantId, m, now, o.zone)
  if (st?.state !== 'ready') return st
  const email = followupEmail(db, tenantId, m, o)
  return email ? { state: 'ready', due_at: st.due_at, email } : { state: 'held', reason: 'lead_missing' }
}

// "I sent it" on that follow-up. Idempotent (a repeat answers already_sent and records nothing), tenant-scoped, and only
// for a follow-up that is ready now: held or not yet due refuses with the hold's code (or followup_not_due). The checks and
// the write are one write transaction.
export async function markFollowupSentManually(db: Database.Database, tenantId: string, id: string, o: { now?: number } = {}): Promise<'recorded' | 'already_sent'> {
  if (!manualRow(db, tenantId, id)) throw new OutreachError('not_found')
  const now = o.now ?? Math.floor(Date.now() / 1000)
  const zone = await readAccountZone(asDb(db), tenantId)
  return db.transaction((): 'recorded' | 'already_sent' => {
    const m = manualRow(db, tenantId, id)
    if (!m) throw new OutreachError('not_found')
    const st = followupState(db, tenantId, m, now, zone, true)
    if (!st) throw new OutreachError('not_sent_manually')
    if (st.state === 'sent') return 'already_sent'
    if (st.state === 'held') throw new OutreachError(st.reason)
    if (st.state === 'scheduled') throw new OutreachError('followup_not_due')
    const r = db.prepare("UPDATE outreach_messages SET followup_sent_manually_at = ? WHERE id = ? AND tenant_id = ? AND status = 'sent' AND sent_manually_at IS NOT NULL AND followup_sent_manually_at IS NULL").run(now, id, tenantId)
    if (r.changes !== 1) throw new OutreachError('not_sent_manually')
    return 'recorded'
  }).immediate()
}

// The Outreach list with what copy-out needs: for an approved email while no mailbox can send, the email to copy (or why it
// is held); for an email the person sent themselves, its follow-up. For any approved email that passes every copy-out check
// and whose company publishes a number on its own website, the WhatsApp click-to-chat links (contact depth): the same
// approved words with the sender's footer and unsubscribe link, one link per number that has not opted out. Only the
// tenant's own rows are read.
export async function withCopyOut<T extends { id: string; status: string; draft_revision?: number }>(db: Database.Database, tenantId: string, rows: T[], d: Deps = {}): Promise<{ mailbox_ready: boolean; messages: (T & { send_hold?: string; words_rev: number; sent_manually_at: number | null; whatsapp_to: string | null; copy_out?: CopyOutView; manual_followup?: ManualFollowupView; whatsapp?: WhatsAppView })[] }> {
  const mailboxReady = readyMailbox(db, tenantId) !== null
  const zone = await readAccountZone(asDb(db), tenantId)
  const country = (await readAccountMarket(asDb(db), tenantId))?.country ?? null
  const now = d.now ?? Math.floor(Date.now() / 1000)
  const messages = rows.map(r => {
    const m = manualRow(db, tenantId, r.id)
    const out = { ...r, words_rev: Number(m?.words_rev ?? 0), sent_manually_at: m?.sent_manually_at ?? null, whatsapp_to: m?.whatsapp_to ?? null }
    if (r.status === 'approved') {
      // The approval may have changed while we awaited account settings.
      // Never pair a saved preview with another revision's email or phone link.
      if (r.draft_revision !== undefined && (m?.status !== 'approved' || m.words_rev !== r.draft_revision)) {
        return { ...out, send_hold: 'draft_changed' }
      }
      const held = copyOutBlockReason(db, tenantId, r.id, { now, zone })
      const email = held ? null : copyOutEmail(db, tenantId, r.id, d)
      const whatsapp = email && m ? whatsappView(db, tenantId, m, email, country) : null
      const withWa = whatsapp ? { ...out, whatsapp } : out
      // An approved email may have lost eligibility since approval. Keep
      // the reason visible even when a connected mailbox hides copy-out.
      // A sequence only prevents manual copy-out, not a first-step send.
      if (mailboxReady) {
        const sendHold = held === 'copy_out_sequence' ? sendBlockReason(db, tenantId, r.id, { now, zone }) : held
        return sendHold ? { ...withWa, send_hold: sendHold } : withWa
      }
      const copy_out: CopyOutView = email ? { email: { to: email.to, subject: email.subject, body: email.body }, words_rev: email.words_rev } : { held: held ?? 'sender_identity_missing' }
      return { ...withWa, copy_out }
    }
    const manual_followup = m?.sent_manually_at != null ? manualFollowup(db, tenantId, r.id, { ...d, now, zone }) : null
    return manual_followup ? { ...out, manual_followup } : out
  })
  return { mailbox_ready: mailboxReady, messages }
}

// The click-to-chat links for one approved email: none for a test message or an address that opted out, and none for a
// number that opted out or can't be read in full international form. The text is the email body as it would be sent.
function whatsappView(db: Database.Database, tenantId: string, m: ManualRow, email: { body: string; words_rev: number }, country: string | null): WhatsAppView | null {
  if (Number(m.test) === 1 || isSuppressed(db, tenantId, m.to_email)) return null
  const numbers = leadPhones(db, tenantId, m.lead_id, country).filter(p => !phoneOptedOut(db, tenantId, p.e164)).flatMap(p => {
    const href = whatsappHref(p.e164, email.body)
    return href ? [{ e164: p.e164, printed: p.printed, source_url: p.source_url, href }] : []
  })
  return numbers.length ? { numbers: numbers.slice(0, 3), words_rev: email.words_rev } : null
}
