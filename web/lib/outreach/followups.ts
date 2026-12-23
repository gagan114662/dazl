import {contactPurposeRestricted} from './contact-purpose-db.ts'
import {currentnessHeld} from './currentness.ts'
import { accountSendCount, ACCOUNT_SEND_CAP, anyUncertainSend, tableExists } from './send-budget.ts'
import type Database from 'better-sqlite3'
import type { Db, Param } from '../db/client.ts'
import { isMissingSchema } from '../scan/play-offer-text.ts'
import { norm, replySafetyStale, REPLY_SAFETY_STALE_S } from './store.ts'
import { buildMime, toBase64Url } from '../gmail/mime.ts'
import { gmailReconnectNotice } from '../gmail/notice.ts'
import { GmailSendError, confirmedSendResult, getAccessTokenBound, gmailSend, isConnectionReplaced, gmailStatus, markNeedsReconnectBound, readGmailStatus, type OAuthDeps } from '../gmail/oauth.ts'
import { auditAt, autopilotAvailable, CONSENT_VERSION, DEFAULT_DAILY, getState, pause } from './autopilot.ts'
import { autopilotInBeta } from '../beta.ts'
import { hasConsent } from './ledger.ts'
import { recheckSendAuthority } from './send-authority.ts'
import { composeBody, getSettings, isSuppressed, likelyRecipient, likelyRecipientState, LIKELY_NEEDS_CLICK, domainReviewStatus, leadEvidenceEligible, leadHeld, leadHoldCode, dispatchMailboxHold, recipientAllowed, recipientRefusalCode, crossPlayCooldown, recheckPlayCooldown, testFixtureSend, unsubToken, type Deps, type DomainReviewStatus } from './service.ts'
import { composeFollowupCopy } from './draft-copy.ts'
import { llmFollowupText } from './draft-llm.ts'
import { getMasterKey } from '../secrets.ts'
import { displayStopReason } from './lifecycle.ts'
import { OPTED_OUT_SQL, optedOutParams } from './opt-out-scope.ts'
import { freshOwnReplyAddress, hasReadConsentDb } from './reply-reading.ts'
import { unreadSend } from './sent-from.ts'

// Follow-ups only for people who replied with interest (a ledger row) and only fill silence.
// At most 2, 3 and 5 days after the last activity in the thread. A newer reply from them stops the
// sequence for the user to handle. Every autopilot guardrail still applies.
export const MAX_FOLLOWUPS = 2
export const GAPS_DAYS = [3, 5]

export function setFollowups(db: Database.Database, tenantId: string, on: boolean): void {
  db.prepare('UPDATE autopilot_settings SET followups_enabled = ? WHERE tenant_id = ?').run(on ? 1 : 0, tenantId)
  auditAt(db, tenantId, on ? 'followups_on' : 'followups_off')
}
const FOLLOWUPS_ENABLED_SQL = 'SELECT followups_enabled AS f FROM autopilot_settings WHERE tenant_id = ?'
export const followupsEnabled = (db: Database.Database, tenantId: string) =>
  (db.prepare(FOLLOWUPS_ENABLED_SQL).get(tenantId) as { f: number } | undefined)?.f === 1

export function followupText(step: number, lead: { company: string; name: string; signal: string; source_url: string }, _businessName: string, bookingUrl?: string | null): string {
  return composeFollowupCopy(lead.name, true, step > 0, bookingUrl)
}

export interface FollowResult { sent: number; skipped: number; stopped?: string }

export async function runFollowups(db: Database.Database, tenantId: string, businessName: string, d: Deps & { flags?: Record<string, string | undefined> } = {}): Promise<FollowResult> {
  const out: FollowResult = { sent: 0, skipped: 0 }
  const flags = d.flags ?? process.env
  const now = d.now ?? Math.floor(Date.now() / 1000)
  const stop = (w: string): FollowResult => { out.stopped = w; return out }
  if (!autopilotAvailable(flags)) return autopilotInBeta(flags) ? stop('not_available') : stop('autopilot_off')
  const st = getState(db, tenantId)
  if (!st.enabled || st.paused || !st.consent_current) return stop('autopilot_off')
  if (!followupsEnabled(db, tenantId)) return stop('followups_off')
  const settings = getSettings(db, tenantId)
  const acct = gmailStatus(db, tenantId)
  if (anyUncertainSend(db, tenantId)) return stop('uncertain_send')
  if (!settings || acct?.status !== 'active') return stop('gmail_or_identity')
  if (db.prepare("SELECT 1 FROM outreach_messages WHERE tenant_id = ? AND status = 'uncertain'").get(tenantId) || db.prepare("SELECT 1 FROM followup_messages WHERE tenant_id = ? AND status IN ('uncertain','sending') AND created_at < ?").get(tenantId, now - 600)) { pause(db, tenantId, 'uncertain_send'); return stop('uncertain_send') }

  const threads = db.prepare('SELECT thread_id, lead_id, to_email, root_message_id, last_activity_at, last_lead_reply_at, followups_sent, last_followup_at FROM followup_threads WHERE tenant_id = ? AND stopped IS NULL AND followups_sent < ? AND last_lead_reply_at IS NOT NULL').all(tenantId, MAX_FOLLOWUPS) as { thread_id: string; lead_id: string; to_email: string; root_message_id: string; last_activity_at: number; last_lead_reply_at: number; followups_sent: number; last_followup_at: number | null }[]
  for (const t of threads) {
    const cur = getState(db, tenantId)
    if (cur.paused || !cur.enabled || !autopilotAvailable(flags) || !followupsEnabled(db, tenantId)) return stop('paused')
    if (tableExists(db, 'sequences') && db.prepare("SELECT 1 FROM sequences WHERE tenant_id = ? AND lead_id = ?").get(tenantId,t.lead_id)) continue // sequence enrollment owns this thread; never layer warm automation on it
    const skip = (why: string) => { out.skipped++; auditAt(db, tenantId, 'followup_skipped', why, t.lead_id, undefined, now) }
    // A likely email is only ever sent to by a person's own click: no automatic follow-up, even after a reply.
    if (likelyRecipientState(db,tenantId,t.lead_id,t.to_email) === 'unreadable') { skip('review_unreadable'); continue }   // a retryable fault: skip this round, no stop
    if (likelyRecipient(db,tenantId,t.lead_id,t.to_email)) { skip(LIKELY_NEEDS_CLICK); continue }
    if (leadHeld(db,tenantId,t.lead_id) || !recipientAllowed(db,tenantId,t.to_email)) { skip(leadHeld(db,tenantId,t.lead_id) ? leadHoldCode(db,tenantId,t.lead_id) : recipientRefusalCode(tenantId, t.to_email)); continue }
    // A withdrawn lead confirmation stops the thread for good before any warm follow-up
    // quotes the revoked signal; re-confirming the lead does not resurrect a stopped thread.
    if (contactPurposeRestricted(db,tenantId,t.lead_id,t.to_email)) { skip('not_sales_contact'); continue }
    const mailboxHold = dispatchMailboxHold(db, tenantId, t.lead_id, t.to_email)
    if (mailboxHold) { skip(mailboxHold); continue }
    if (currentnessHeld(db,tenantId,t.lead_id)) { skip('lead_currentness_unconfirmed'); continue }
    if (!leadEvidenceEligible(db,tenantId,t.lead_id)) { db.prepare("UPDATE followup_threads SET stopped = 'evidence_withdrawn' WHERE tenant_id = ? AND thread_id = ?").run(tenantId, t.thread_id); skip('evidence_withdrawn'); continue }
    if (t.last_followup_at && t.last_lead_reply_at > t.last_followup_at) { db.prepare("UPDATE followup_threads SET stopped = 'replied_again' WHERE tenant_id = ? AND thread_id = ?").run(tenantId, t.thread_id); skip('replied again, left for you'); continue }
    if (now - t.last_activity_at < GAPS_DAYS[t.followups_sent] * 86400) continue
    if (isSuppressed(db, tenantId, t.to_email)) { db.prepare("UPDATE followup_threads SET stopped = 'suppressed' WHERE tenant_id = ? AND thread_id = ?").run(tenantId, t.thread_id); skip('suppressed'); continue }
    if (!hasConsent(db, tenantId, t.to_email, 'email', 'followup', now)) { skip('no valid consent'); continue }
    if (accountSendCount(db,tenantId,now) >= Math.min(ACCOUNT_SEND_CAP,cur.daily_cap)) return stop('daily_cap')

    // A lead can have another message. A warm reply belongs to the sent
    // first touch in this exact workspace, thread and recipient mailbox.
    const original = () => db.prepare(`SELECT m.id, m.subject, m.test, l.name, l.company, l.signal, l.source_url
      FROM outreach_messages m JOIN leads l ON l.id = m.lead_id
      JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = m.tenant_id
      WHERE m.tenant_id = ? AND m.lead_id = ? AND m.to_email = ? AND m.thread_id = ? AND m.status = 'sent'`)
      .get(tenantId, t.lead_id, t.to_email, t.thread_id) as
      { id: string; subject: string; test: number; name: string; company: string; signal: string; source_url: string } | undefined
    const orig = original()
    if (!orig) { skip('original missing'); continue }

    // A website rejection retires the thread. A cooldown or an unreadable review only delays it.
    // The claim and both checks share the write lock with website review and other plays' claims.
    const claim = db.transaction((): { changes: number } | Exclude<DomainReviewStatus, 'ok'> | NonNullable<ReturnType<typeof crossPlayCooldown>> => {
      const st = domainReviewStatus(db, tenantId, t.lead_id, t.to_email)
      if (st !== 'ok') return st
      const cooldown = testFixtureSend(db, tenantId, { to_email: t.to_email, test: orig.test }) ? null : crossPlayCooldown(db, tenantId, t.to_email, t.lead_id, now)
      if (cooldown) return cooldown
      return db.prepare("INSERT OR IGNORE INTO followup_messages (tenant_id, thread_id, step, status, created_at) VALUES (?, ?, ?, 'sending', ?)").run(tenantId, t.thread_id, t.followups_sent, now)
    }).immediate()
    if (claim === 'recipient_provenance_missing') { skip(claim); continue }
    if (claim === 'unreadable') { skip('review_unreadable'); continue }
    // A quarantined lead stops its thread for good, like an unconfirmed website (releasing it does not restart it).
    if (claim === 'quarantined') { db.prepare("UPDATE followup_threads SET stopped = 'lead_quarantined' WHERE tenant_id = ? AND thread_id = ? AND stopped IS NULL").run(tenantId, t.thread_id); skip('lead_quarantined'); continue }
    if (claim === 'required') { db.prepare("UPDATE followup_threads SET stopped = 'domain_unconfirmed' WHERE tenant_id = ? AND thread_id = ? AND stopped IS NULL").run(tenantId, t.thread_id); skip('domain_unconfirmed'); continue }
    if (typeof claim === 'string') { skip(claim); continue }
    if (claim.changes !== 1) { skip('already claimed'); continue }
    if (accountSendCount(db,tenantId,now) > Math.min(ACCOUNT_SEND_CAP,cur.daily_cap)) { db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId,t.thread_id,t.followups_sent); return stop('daily_cap') }
    // #413: stale safety ingest holds the follow-up (claim row removed, thread untouched) until reply_sync recovers.
    if (!testFixtureSend(db, tenantId, { to_email: t.to_email, test: orig.test }) && replySafetyStale(db, tenantId, t.to_email, now)) { db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId, t.thread_id, t.followups_sent); skip('reply_sync_stale'); continue }
    const master = d.master ?? getMasterKey()
    const unsubUrl = `${(d.baseUrl ?? process.env.PUBLIC_BASE_URL ?? 'https://dazl.ai').replace(/\/$/, '')}/api/unsubscribe?t=${unsubToken(orig.id, master)}`
    let token: string
    let tokenGen: string
    try { { const b = await getAccessTokenBound(db, tenantId, d as OAuthDeps); token = b.token; tokenGen = b.refreshCt } } catch (e) { db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId, t.thread_id, t.followups_sent); if (isConnectionReplaced(e, db, tenantId)) return stop('connection_replaced'); pause(db, tenantId, 'gmail_reconnect_needed'); return stop('gmail_unavailable') }
    try {
      const raw = toBase64Url(buildMime({ fromName: settings.sender_name, fromEmail: acct.email, to: t.to_email, subject: orig.subject.startsWith('Re:') ? orig.subject : `Re: ${orig.subject}`, body: composeBody((await llmFollowupText(db, tenantId, t.followups_sent, { ...orig, lead_id: t.lead_id }, businessName, settings.booking_url, d)) ?? followupText(t.followups_sent, orig, businessName, settings.booking_url), settings, unsubUrl), messageId: `dazl.f${t.followups_sent}.${orig.id}@${acct.email.split('@')[1]}`, unsubscribeUrl: unsubUrl, date: new Date(now * 1000), inReplyTo: t.root_message_id }))
      if (leadHeld(db,tenantId,t.lead_id) || !recipientAllowed(db,tenantId,t.to_email)) {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId,t.thread_id,t.followups_sent)
        skip(leadHeld(db,tenantId,t.lead_id) ? leadHoldCode(db,tenantId,t.lead_id) : recipientRefusalCode(tenantId, t.to_email)); continue
      }
      // Re-checked after the token await: withdrawal during the await deletes the claim
      // row (nothing stuck in 'sending') and stops the thread, never sends.
      const finalMailboxHold = dispatchMailboxHold(db, tenantId, t.lead_id, t.to_email)
      if (finalMailboxHold) {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId,t.thread_id,t.followups_sent)
        skip(finalMailboxHold); continue
      }
      if (contactPurposeRestricted(db,tenantId,t.lead_id,t.to_email)) {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId,t.thread_id,t.followups_sent)
        skip('not_sales_contact'); continue
      }
      if (currentnessHeld(db,tenantId,t.lead_id)) {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId,t.thread_id,t.followups_sent)
        skip('lead_currentness_unconfirmed'); continue
      }
      if (!leadEvidenceEligible(db,tenantId,t.lead_id)) {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId,t.thread_id,t.followups_sent)
        db.prepare("UPDATE followup_threads SET stopped = 'evidence_withdrawn' WHERE tenant_id = ? AND thread_id = ?").run(tenantId, t.thread_id)
        skip('evidence_withdrawn'); continue
      }
      if (!testFixtureSend(db, tenantId, { to_email: t.to_email, test: orig.test }) && replySafetyStale(db, tenantId, t.to_email, now)) {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId, t.thread_id, t.followups_sent)
        skip('reply_sync_stale'); continue
      }
      const stAfter = domainReviewStatus(db,tenantId,t.lead_id,t.to_email)
      if (stAfter !== 'ok') {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId,t.thread_id,t.followups_sent)
        if (stAfter === 'required' || stAfter === 'quarantined') db.prepare("UPDATE followup_threads SET stopped = ? WHERE tenant_id = ? AND thread_id = ? AND stopped IS NULL").run(stAfter === 'quarantined' ? 'lead_quarantined' : 'domain_unconfirmed', tenantId, t.thread_id)
        skip(stAfter === 'required' ? 'domain_unconfirmed' : stAfter === 'quarantined' ? 'lead_quarantined' : stAfter === 'unreadable' ? 'review_unreadable' : stAfter); continue
      }
      // Shared authority recheck (send-authority.ts), after every await on this path (token, follow-up text) and immediately
      // before the handoff: tenant switches, suppression, ledger consent and the sending identity as they are NOW.
      const why = recheckSendAuthority(db, tenantId, { to: t.to_email, sender: acct.email, now: d.now ?? Math.floor(Date.now() / 1000), autopilot: 'followups', consentScope: 'followup', expectRefreshCt: tokenGen })
      if (why) {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId,t.thread_id,t.followups_sent)
        if (why === 'suppressed') db.prepare("UPDATE followup_threads SET stopped = 'suppressed' WHERE tenant_id = ? AND thread_id = ? AND stopped IS NULL").run(tenantId, t.thread_id)
        skip(why); if (why === 'autopilot_off' || why === 'paused' || why === 'followups_off' || why === 'sender_changed' || why === 'gmail_not_connected' || why === 'authority_unreadable') return stop(why === 'sender_changed' || why === 'gmail_not_connected' ? 'gmail_unavailable' : 'paused'); continue
      }
      // Reply sync can move or stop this thread while the token or copy is being fetched.
      const current = db.prepare('SELECT stopped, last_lead_reply_at, last_followup_at, last_activity_at FROM followup_threads WHERE tenant_id = ? AND thread_id = ? AND lead_id = ? AND to_email = ? AND root_message_id = ? AND followups_sent = ?')
        .get(tenantId, t.thread_id, t.lead_id, t.to_email, t.root_message_id, t.followups_sent) as { stopped: string | null; last_lead_reply_at: number | null; last_followup_at: number | null; last_activity_at: number } | undefined
      const repliedAgain = current?.last_followup_at != null && current.last_lead_reply_at != null && current.last_lead_reply_at > current.last_followup_at
      if (!current || current.stopped || repliedAgain || JSON.stringify(original()) !== JSON.stringify(orig)
          || JSON.stringify(getSettings(db, tenantId)) !== JSON.stringify(settings) || now - current.last_activity_at < GAPS_DAYS[t.followups_sent] * 86400) {
        db.prepare('DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ?').run(tenantId, t.thread_id, t.followups_sent)
        if (repliedAgain) db.prepare("UPDATE followup_threads SET stopped = 'replied_again' WHERE tenant_id = ? AND thread_id = ? AND stopped IS NULL").run(tenantId, t.thread_id)
        skip(repliedAgain ? 'replied again, left for you' : 'thread changed')
        continue
      }
      const cooldown = recheckPlayCooldown(db, tenantId, { to_email: t.to_email, lead_id: t.lead_id, test: orig.test }, d.now ?? Math.floor(Date.now() / 1000))
      if (cooldown) {
        db.prepare("DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ? AND status = 'sending'").run(tenantId, t.thread_id, t.followups_sent)
        skip(cooldown); continue
      }
      const r = confirmedSendResult(await (d.sendFn ?? gmailSend)(token, raw, d.fetchImpl, t.thread_id))
      db.prepare("UPDATE followup_messages SET status = 'sent', gmail_id = ? WHERE tenant_id = ? AND thread_id = ? AND step = ?").run(r.id, tenantId, t.thread_id, t.followups_sent)
      db.prepare('UPDATE followup_threads SET followups_sent = followups_sent + 1, last_followup_at = ?, last_activity_at = ? WHERE tenant_id = ? AND thread_id = ?').run(now, now, tenantId, t.thread_id)
      auditAt(db, tenantId, 'followup_sent', `step ${t.followups_sent + 1}`, t.lead_id, orig.id, now); out.sent++
    } catch (error) {
      if (error instanceof GmailSendError && error.status === 401) {
        db.prepare("DELETE FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = ? AND status = 'sending'").run(tenantId, t.thread_id, t.followups_sent)
        if (markNeedsReconnectBound(db, tenantId, tokenGen)) return stop('gmail_reconnect_needed')
        return stop('connection_replaced')
      }
      db.prepare("UPDATE followup_messages SET status = 'uncertain' WHERE tenant_id = ? AND thread_id = ? AND step = ?").run(tenantId, t.thread_id, t.followups_sent)
      auditAt(db, tenantId, 'uncertain', 'follow-up outcome unknown', t.lead_id, orig.id, now); pause(db, tenantId, 'uncertain_send'); return stop('uncertain_send')
    }
  }
  return out
}

// Read model for the Follow-ups page: every sequence with its schedule state, plus the
// follow-ups already sent. Read-only; nothing here starts or stops a sequence.
// Why the runner (runFollowups) would send nothing right now, checked in its own order. Account-wide holds stop every
// thread; thread holds stop one; the daily cap holds every thread that is already due. Lead-level checks the runner
// makes at send time (lead review, website, currentness, contact purpose, evidence) are not repeated here: a date shown
// can still be skipped then, never the reverse.
export type FollowupHold = 'not_available' | 'autopilot_off' | 'autopilot_paused' | 'consent_outdated' | 'followups_off' | 'uncertain_send' | 'gmail_or_identity' | 'reply_reading_unavailable'
export type ThreadHold = 'authority_unreadable' | 'undeliverable' | 'sequence' | 'suppressed' | 'no_consent' | 'replied_again' | 'daily_cap' | 'reply_reading_unavailable' | 'reply_sync_stale'
export interface FollowupThreadView {
  thread_id: string
  company: string
  name: string
  to_email: string
  last_lead_reply_at: number | null
  followups_sent: number
  // when the gap schedule says the next follow-up would be due (configuration), and when it actually will be: null
  // whenever something holds it (hold says what)
  scheduled_at: number | null
  next_due_at: number | null
  hold: FollowupHold | ThreadHold | null
  stopped: string | null
}
export interface FollowupOverview {
  enabled: boolean
  account: string | null
  gmailNeedsReconnect: boolean
  hold: FollowupHold | null
  checked_at: number
  recheck_at: number | null
  threads: FollowupThreadView[]
  sent: { thread_id: string; company: string; to_email: string; step: number; status: string; created_at: number }[]
}

// The follow-ups page, on the Db layer (SQLite or Postgres). Read-only and tenant-scoped: every row is the tenant's own
// (followup_threads.tenant_id, followup_messages.tenant_id), and the lead join adds a name and company only from a lead
// of the tenant's own scan (OWN_LEAD), so a thread that named another tenant's lead shows no company rather than theirs.
const OWN_LEAD = 'EXISTS (SELECT 1 FROM scan_jobs j WHERE j.id = l.scan_job_id AND j.user_id = t.tenant_id)'
// A table an older database does not have yet holds nothing; any other read error is not "no hold" and throws.
async function ifSchema<T>(query: Promise<T>): Promise<T | undefined> {
  try { return await query } catch (e) { if (isMissingSchema(e)) return undefined; throw e }
}
async function exists(db: Db, sql: string, args: Param[]): Promise<boolean> {
  return !!(await ifSchema(db.get(sql, args)))
}
// A follow-up claim the runner left 'sending' (or 'uncertain') longer than this pauses the account (runFollowups).
const STALE_CLAIM_SECONDS = 600
async function accountHold(db: Db, tenantId: string, flags: Record<string, string | undefined>, now: number, gmailActive: boolean): Promise<FollowupHold | null> {
  if (!autopilotAvailable(flags)) return 'not_available'
  const st = await db.get<{ enabled: number; paused: number; consent_version: string | null; followups_enabled: number }>('SELECT enabled, paused, consent_version, followups_enabled FROM autopilot_settings WHERE tenant_id = ?', [tenantId])
  if (!st || Number(st.enabled) !== 1) return 'autopilot_off'
  if (Number(st.paused) === 1) return 'autopilot_paused'
  if (st.consent_version !== CONSENT_VERSION) return 'consent_outdated'
  if (Number(st.followups_enabled) !== 1) return 'followups_off'
  for (const [table, status] of [['outreach_messages', 'uncertain'], ['followup_messages', 'uncertain'], ['sequence_steps', 'uncertain'], ['reopen_messages', 'approved']])
    if (await exists(db, `SELECT 1 FROM ${table} WHERE tenant_id = ? AND status = ?`, [tenantId, status])) return 'uncertain_send'
  if (!gmailActive || !(await exists(db, 'SELECT 1 FROM outreach_settings WHERE tenant_id = ?', [tenantId]))) return 'gmail_or_identity'
  // the runner's own stale-claim check (same boundary): a send it started and never finished pauses the account
  if (await exists(db, "SELECT 1 FROM followup_messages WHERE tenant_id = ? AND status IN ('uncertain','sending') AND created_at < ?", [tenantId, now - STALE_CLAIM_SECONDS])) return 'uncertain_send'
  return null
}
// The runner's rolling 24-hour budget (send-budget.ts accountSendCount) on the Db layer: true when it would stop at the
// daily cap now. A table an older database does not have yet counts nothing.
async function capReached(db: Db, tenantId: string, now: number): Promise<boolean> {
  const since = now - 86400
  const count = async (sql: string) => { try { return Number((await db.get<{ n: number }>(sql, [tenantId, since]))?.n ?? 0) } catch (e) { if (isMissingSchema(e)) return 0; throw e } }
  const n = await count("SELECT count(*) AS n FROM outreach_messages WHERE tenant_id = ? AND status IN ('sent','sending','uncertain') AND COALESCE(claimed_at,sent_at,created_at) >= ?")
    + await count("SELECT count(*) AS n FROM followup_messages WHERE tenant_id = ? AND status IN ('sent','sending','uncertain') AND created_at >= ?")
    + await count("SELECT count(*) AS n FROM sequence_steps WHERE tenant_id = ? AND step > 1 AND status IN ('sent','sending','uncertain') AND COALESCE(claimed_at,sent_at,created_at) >= ?")
    + await count("SELECT count(*) AS n FROM reopen_messages WHERE tenant_id = ? AND status IN ('sent','approved') AND COALESCE(sent_at,created_at) >= ?")
    + await count('SELECT count(*) AS n FROM outreach_messages WHERE tenant_id = ? AND followup_sent_manually_at >= ?') // copy-out follow-ups (Refs #2198)
  const cap = Number((await db.get<{ c: number }>('SELECT daily_cap AS c FROM autopilot_settings WHERE tenant_id = ?', [tenantId]))?.c ?? DEFAULT_DAILY)
  return n >= Math.min(ACCOUNT_SEND_CAP, cap)
}
async function threadHold(db: Db, tenantId: string, t: { lead_id: string; to_email: string; last_lead_reply_at: number | null; last_followup_at: number | null }, now: number, imap: string | null): Promise<ThreadHold | null> {
  if (await exists(db, 'SELECT 1 FROM sequences WHERE tenant_id = ? AND lead_id = ?', [tenantId, t.lead_id])) return 'sequence'
  // a reply after our last follow-up: the runner stops the thread and leaves it for the user
  if (t.last_followup_at && Number(t.last_lead_reply_at) > Number(t.last_followup_at)) return 'replied_again'
  if (await exists(db, OPTED_OUT_SQL, optedOutParams(tenantId, norm(t.to_email)))) return 'suppressed'
  if (!(await exists(db, "SELECT 1 FROM consent_ledger WHERE tenant_id = ? AND contact = ? AND channel = 'email' AND scope = 'followup' AND revoked_at IS NULL AND expires_at > ?", [tenantId, norm(t.to_email), now]))) return 'no_consent'
  const mailboxHold = await dispatchMailboxHold(db, tenantId, t.lead_id, t.to_email)
  if (mailboxHold) return mailboxHold
  if (imap) {
    // With send-only Gmail, reading another inbox does not cover the recipient's Gmail replies.
    const unread = unreadSend({ gmail: null, imap })
    if (await exists(db, `SELECT 1 FROM outreach_messages WHERE tenant_id = ? AND to_email = ?
      AND status IN ('sent','sending','uncertain') AND ${unread.sql} LIMIT 1`, [tenantId, norm(t.to_email), ...unread.params])) return 'reply_reading_unavailable'
  }
  return null
}

export async function followupOverview(db: Db, tenantId: string, opts: { flags?: Record<string, string | undefined>; now?: number } = {}): Promise<FollowupOverview> {
  const checkedAt = opts.now ?? Date.now() / 1000
  // Match the runner's integer-second cutoff without rounding the display deadline.
  const now = Math.floor(checkedAt)
  const acct = await readGmailStatus(db, tenantId)
  let hold = await accountHold(db, tenantId, opts.flags ?? process.env, now, acct?.status === 'active')
  const sendOnly = !hold && acct?.read_granted === false
  const gmailReads = !hold && acct?.read_granted === true && await hasReadConsentDb(db, tenantId)
  const imap = sendOnly ? await freshOwnReplyAddress(db, tenantId, now - REPLY_SAFETY_STALE_S) : null
  const sync = gmailReads || imap ? await ifSchema(db.get<{ last_success_at: number | null }>(`SELECT last_success_at FROM scheduler_progress
    WHERE tenant_id = ? AND kind = 'reply_sync'`, [tenantId])) : undefined
  const lastSuccess = Number(sync?.last_success_at ?? 0)
  const syncStaleAt = lastSuccess ? lastSuccess + REPLY_SAFETY_STALE_S + 1 : null
  const syncFresh = syncStaleAt !== null && now < syncStaleAt
  if (sendOnly && (!imap || !syncFresh)) hold = 'reply_reading_unavailable'
  const capFull = hold ? false : await capReached(db, tenantId, now)
  const rows = await db.all<{ thread_id: string; lead_id: string; to_email: string; last_activity_at: number; last_lead_reply_at: number | null; last_followup_at: number | null; followups_sent: number; stopped: string | null; company: string; name: string }>(
    `SELECT t.thread_id, t.lead_id, t.to_email, t.last_activity_at, t.last_lead_reply_at, t.last_followup_at, t.followups_sent, t.stopped,
            COALESCE(l.company, '') AS company, COALESCE(l.name, '') AS name
     FROM followup_threads t LEFT JOIN leads l ON l.id = t.lead_id AND ${OWN_LEAD}
     WHERE t.tenant_id = ? ORDER BY t.last_activity_at DESC, t.thread_id LIMIT 100`, [tenantId])
  const threads: FollowupThreadView[] = []
  for (const r of rows) {
    // By the gap schedule the next follow-up is due GAPS_DAYS[sent] days after the last activity; nothing is scheduled
    // for stopped or exhausted sequences, or threads with no interested reply yet.
    const scheduled = r.stopped || Number(r.followups_sent) >= MAX_FOLLOWUPS || r.last_lead_reply_at === null
      ? null
      : Number(r.last_activity_at) + (GAPS_DAYS[Number(r.followups_sent)] ?? GAPS_DAYS[GAPS_DAYS.length - 1]) * 86400
    const h = scheduled === null ? null : hold ?? await threadHold(db, tenantId, r, now, imap) ?? (capFull && scheduled <= now ? 'daily_cap' : null)
    threads.push({ thread_id: r.thread_id, company: r.company, name: r.name, to_email: r.to_email, last_lead_reply_at: r.last_lead_reply_at,
      followups_sent: Number(r.followups_sent), stopped: displayStopReason(r.stopped), scheduled_at: scheduled, next_due_at: h ? null : scheduled, hold: h })
  }
  if (gmailReads && !syncFresh) {
    const due = threads.filter(t => t.next_due_at !== null && t.next_due_at <= now)
    const recipients = [...new Set(due.map(t => norm(t.to_email)))]
    if (recipients.length) {
      // Like replySafetyStale, only a recipient with send history could have an unseen reply or opt-out.
      const history = await ifSchema(db.all<{ to_email: string }>(`SELECT DISTINCT to_email FROM outreach_messages
        WHERE tenant_id = ? AND status IN ('sent','sending','uncertain') AND to_email IN (${recipients.map(() => '?').join(',')})`, [tenantId, ...recipients]))
      const contacted = new Set(history?.map(m => m.to_email))
      for (const t of due) if (contacted.has(norm(t.to_email))) {
        t.hold = 'reply_sync_stale'
        t.next_due_at = null
      }
    }
  }
  const sent = await db.all<{ thread_id: string; company: string; to_email: string; step: number; status: string; created_at: number }>(
    `SELECT m.thread_id, m.step, m.status, m.created_at, t.to_email, COALESCE(l.company, '') AS company
     FROM followup_messages m JOIN followup_threads t ON t.tenant_id = m.tenant_id AND t.thread_id = m.thread_id
     LEFT JOIN leads l ON l.id = t.lead_id AND ${OWN_LEAD}
     WHERE m.tenant_id = ? ORDER BY m.created_at DESC, m.thread_id, m.step DESC LIMIT 100`, [tenantId])
  const enabled = Number((await db.get<{ f: number }>(FOLLOWUPS_ENABLED_SQL, [tenantId]))?.f) === 1
  const nextDates = threads.flatMap(t => t.next_due_at === null ? [] : [t.next_due_at])
  const boundaries = nextDates.filter(due => due > now)
  if (gmailReads && syncStaleAt !== null && syncFresh && nextDates.length) boundaries.push(syncStaleAt)
  return { enabled, account: acct?.status === 'active' ? acct.email : null, gmailNeedsReconnect: gmailReconnectNotice(acct?.status), hold, checked_at: checkedAt,
    recheck_at: boundaries.length ? Math.min(...boundaries) : null, threads, sent }
}

// What the follow-ups page should ask for (lib/outreach/followup-ask.ts, client-safe).
export { followupAsk, type FollowupAsk } from './followup-ask.ts'
