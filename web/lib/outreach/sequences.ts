import { composeFollowupCopy } from './draft-copy.ts'
import { checkedFollowup, followupPrompt } from './draft-llm.ts'
import {contactPurposeRestricted} from './contact-purpose-db.ts'
import { subscriptionLink, subscriptionProvider } from '../llm/subscription-provider.ts'
import { ownerGuarded } from '../llm/owner-guard.ts'
import { platformKey } from '../llm/model-access.ts'
import { credentialStore, setModelKeyOwner, withModelKeyOwner } from '../ops/model-credential.ts'
import {currentnessHeld} from './currentness.ts'
import { accountSendCount, ACCOUNT_SEND_CAP, anyUncertainSend } from './send-budget.ts'
import { conversionBlockedNow, displayStopReason, drainVerifiedPendingLifecycle } from './lifecycle.ts'
import { hasReadConsent, syncReplies } from './replies.ts'
import { randomBytes, createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { buildMime, toBase64Url } from '../gmail/mime.ts'
import { confirmedSendResult, getAccessTokenBound, gmailSend, GmailSendError, isConnectionReplaced, gmailStatus, markNeedsReconnectBound, type OAuthDeps } from '../gmail/oauth.ts'
import { auditAt, getState, pause } from './autopilot.ts'
import { grantConsent } from './ledger.ts'
import { recheckSendAuthority } from './send-authority.ts'
import { clearSignalContext } from './attribution.ts'
import { composeBody, getSettings, isSuppressed, likelyRecipient, likelyRecipientState, LIKELY_NEEDS_CLICK, domainReviewHeld, domainHoldCode, domainReviewStatus, leadEvidenceEligible, discoverDraftHold, leadHeld, leadHoldCode, dispatchMailboxHold, recipientAllowed, recipientRefusalCode, crossPlayCooldown, recheckPlayCooldown, testFixtureSend, testRecipientApproved, unsubToken, type Deps } from './service.ts'
import { getMasterKey } from '../secrets.ts'
import { OPTED_OUT_SQL, optedOutParams } from './opt-out-scope.ts'
import { readKey } from '../llm/key-store.ts'
import { providers } from '../llm/provider.ts'
import { pickVendor } from '../scan/runner.ts'
import { getMemory, memoryPromptBlock } from '../memory.ts'
import { memoryForLead } from './play-memory.ts'
import { norm, replySafetyStale } from './store.ts'
import { sendingMailbox, sendingMailboxIsRead, smtpCredentials, smtpFollowupWait, unreadNotes, type FollowupWait } from './mailbox.ts'
import { sendSmtpMessage, SmtpDeliveryError } from '../email/smtp-connect.ts'
import { syncImapReplies, type ImapSyncDeps } from '../email/imap-monitor.ts'
import { captureError } from '../ops/errors.ts'

// Multi-step sequences: step 1 is the normal approved outreach email; steps 2 and 3 are
// follow-ups at +3 days and +7 days measured from the step-1 send, for leads who never
// replied. The user approves the WHOLE set once (steps 1-3 are drafted up front and shown
// together); after that steps 2/3 send themselves. Any reply, bounce or opt-out stops the
// sequence. Editing any step after approval drops the approval for the whole set.
//
// #1039: a sequence can also carry manual LinkedIn steps (lib/outreach/linkedin-steps.ts, table sequence_linkedin_steps
// below). The person does those themselves; nothing in this module sends, waits on or is advanced by one.
//
// Test mode: the user keeps an explicit allowlist of their own test inboxes. A step to an
// allowlisted address is due in minutes (+3m/+7m) instead of days. The allowlist is
// re-checked on the server every time a due date is computed - a stored test flag is never
// trusted - so a non-allowlisted recipient always waits 3d/7d.

export const MAX_STEPS = 3
export const GAPS_S = [0, 3 * 86400, 7 * 86400] // step 2 at +3d, step 3 at +7d, from step-1 send
export const TEST_GAPS_S = [0, 3 * 60, 7 * 60]  // test inboxes only: minutes, not days
const MAX_TEST_ADDRESSES = 10
const UNCERTAIN_STALE_S = 600

export function migrateSequences(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sequences (
      id          TEXT PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      lead_id     TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      to_email    TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','active','replied','done','stopped')),
      stop_reason TEXT CHECK (stop_reason IS NULL OR length(stop_reason) <= 40),
      created_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      UNIQUE (tenant_id, lead_id)
    );
    CREATE TABLE IF NOT EXISTS sequence_steps (
      tenant_id     TEXT NOT NULL,
      sequence_id   TEXT NOT NULL,
      step          INTEGER NOT NULL CHECK (step BETWEEN 1 AND 3),
      subject       TEXT NOT NULL,
      body          TEXT NOT NULL,
      approved_hash TEXT,
      status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','sending','sent','uncertain')),
      gmail_id      TEXT,
      claimed_at    INTEGER,
      sent_at       INTEGER,
      created_at    INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, sequence_id, step)
    );
    CREATE TABLE IF NOT EXISTS sequence_settings (
      tenant_id      TEXT PRIMARY KEY,
      test_addresses TEXT NOT NULL DEFAULT '[]',
      auto_policy    TEXT,
      auto_policy_at INTEGER
    );
    CREATE TRIGGER IF NOT EXISTS sequence_sent_final
    BEFORE UPDATE ON sequence_steps
    WHEN OLD.status = 'sent' AND (NEW.status <> 'sent' OR NEW.subject <> OLD.subject OR NEW.body <> OLD.body)
    BEGIN SELECT RAISE(ABORT, 'sent sequence step is final'); END;
    CREATE INDEX IF NOT EXISTS sequences_tenant ON sequences (tenant_id, status);
    CREATE TABLE IF NOT EXISTS sequence_linkedin_steps (
      id          TEXT PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      sequence_id TEXT NOT NULL,
      lead_id     TEXT NOT NULL,
      kind        TEXT NOT NULL CHECK (kind IN ('connect','message')),
      body        TEXT NOT NULL CHECK (length(body) <= 3000),
      profile_url TEXT CHECK (profile_url IS NULL OR length(profile_url) <= 500),
      person_name TEXT CHECK (person_name IS NULL OR length(person_name) <= 150),
      status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','skipped')),
      done_at     INTEGER,
      replied_at  INTEGER,
      created_at  INTEGER NOT NULL,
      UNIQUE (tenant_id, sequence_id, kind)
    );
    CREATE INDEX IF NOT EXISTS sequence_linkedin_steps_tenant ON sequence_linkedin_steps (tenant_id, status);
  `)
  // #414: auto-enrolled cold sequences carry the policy version and a hash of the claims their words rely on;
  // NULL policy = manually created/approved sequence (the pre-#414 kind), never touched by the auto guard.
  const addCol = (t: string, c: string, def: string) => { try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`) } catch { /* exists */ } }
  addCol('sequences', 'policy', 'TEXT')
  addCol('sequences', 'claims_hash', 'TEXT')
  addCol('sequence_settings', 'auto_policy', 'TEXT')
  addCol('sequence_settings', 'auto_policy_at', 'INTEGER')
}

// The separately versioned one-time cold-sequence policy (#414). A tenant accepts exactly this version; the
// acceptance is what turns successful autopilot first touches into bounded day-3/day-7 no-reply follow-ups.
// Manual sequence creation/approval is unchanged and does not depend on this policy.
export const AUTO_SEQUENCE_POLICY = '2026-11-01-cold-sequence-1'
// Shown verbatim where the tenant accepts the policy. Accepting is a one-time, exact-version decision: a
// version change stops auto-enrolled sets until the new text is read and accepted again.
export const AUTO_SEQUENCE_POLICY_TEXT = [
  'After dazl sends a first email for you and it is confirmed sent, it can create a 3-step follow-up sequence for that prospect automatically: the email already sent becomes step 1, and follow-ups go out 3 and 7 days later if there is no reply.',
  'The follow-up words come only from the same confirmed details as the first email (company, signal and source). If those details or this policy change, the sequence stops instead of sending stale words.',
  'Any reply, opt-out or bounce stops the sequence. You can stop any sequence at any time on this page.',
  'Sequences you create and approve yourself are unchanged and do not depend on this policy.',
]
export function acceptAutoSequencePolicy(db: Database.Database, tenantId: string, version: string, now = Math.floor(Date.now() / 1000)): void {
  if (version !== AUTO_SEQUENCE_POLICY) throw new SequenceError('policy_unknown')
  db.prepare('INSERT INTO sequence_settings (tenant_id, auto_policy, auto_policy_at) VALUES (?, ?, ?) ON CONFLICT(tenant_id) DO UPDATE SET auto_policy = excluded.auto_policy, auto_policy_at = excluded.auto_policy_at').run(tenantId, version, now)
  auditAt(db, tenantId, 'sequence_policy_accepted', version, undefined, undefined, now)
}
export function autoSequencePolicyAccepted(db: Database.Database, tenantId: string): boolean {
  return (db.prepare('SELECT auto_policy FROM sequence_settings WHERE tenant_id = ?').get(tenantId) as { auto_policy: string | null } | undefined)?.auto_policy === AUTO_SEQUENCE_POLICY
}
// Revocation is the tenant's own off switch: no new auto enrollments, and every in-flight auto-enrolled set stops
// at the next tick (the active loop re-proves the acceptance, below). Manual sets are untouched, and consent
// already granted to a contact is not rewritten - it simply can never be used again while the policy is off.
export function revokeAutoSequencePolicy(db: Database.Database, tenantId: string, now = Math.floor(Date.now() / 1000)): void {
  db.prepare('UPDATE sequence_settings SET auto_policy = NULL, auto_policy_at = NULL WHERE tenant_id = ?').run(tenantId)
  auditAt(db, tenantId, 'sequence_policy_revoked', AUTO_SEQUENCE_POLICY, undefined, undefined, now)
}

const hash = (to: string, subject: string, body: string) => createHash('sha256').update(JSON.stringify([to, subject, body])).digest('hex')

// ---------- test-mode allowlist (tenant-entered, server-enforced) ----------
export function setTestAddresses(db: Database.Database, tenantId: string, raw: string[]): string[] {
  const list = [...new Set(raw.map(norm).filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))].slice(0, MAX_TEST_ADDRESSES)
  db.prepare('INSERT INTO sequence_settings (tenant_id, test_addresses) VALUES (?, ?) ON CONFLICT(tenant_id) DO UPDATE SET test_addresses = excluded.test_addresses').run(tenantId, JSON.stringify(list))
  return list
}
export function testAddresses(db: Database.Database, tenantId: string): string[] {
  const r = db.prepare('SELECT test_addresses FROM sequence_settings WHERE tenant_id = ?').get(tenantId) as { test_addresses: string } | undefined
  try { return (JSON.parse(r?.test_addresses ?? '[]') as string[]).map(norm) } catch { return [] }
}
// The ONLY place test timing comes from. Never trust a stored flag: membership is
// re-checked against the current allowlist on every call. Minute gaps are a property of the
// env-designated test account (OUTREACH_TEST_TENANT_ID, the same designation the test-inbox
// allowlist in service.ts uses), never of a list a normal account saved for itself: an ordinary
// account's saved addresses get the normal 3 and 7 day gaps. Every reader of sequence timing
// (this module, the pg reader in lib/db/leads-read-pg.ts, oldestDue in lib/ops/scheduler-runs.ts)
// applies this same gate — Capy caught the two readers still trusting the raw list.
export const isTestRecipient = (db: Database.Database, tenantId: string, email: string) =>
  !!process.env.OUTREACH_TEST_TENANT_ID && process.env.OUTREACH_TEST_TENANT_ID === tenantId && testAddresses(db, tenantId).includes(norm(email))

// ---------- templates and LLM drafting for steps 2/3 (no-reply nudges) ----------
export function sequenceStepText(step: 2 | 3, lead: { company: string; name: string | null; signal: string; source_url: string }, _businessName: string, bookingUrl?: string | null): string {
  return composeFollowupCopy(lead.name, false, step === 3, bookingUrl)
}

async function llmStepText(db: Database.Database, tenantId: string, step: 2 | 3, lead: { company: string; name: string; signal: string; source_url: string; lead_id?: string }, businessName: string, bookingUrl: string | null | undefined, d: Deps): Promise<string | null> {
  return withModelKeyOwner({ owner: 'customer', db: credentialStore(db) }, async () => {
  // The operator's subscription link, when configured, writes the step (lib/llm/subscription-provider.ts): no API key is read or sent.
  const viaLink = subscriptionLink() !== null
  const own = viaLink ? null : pickVendor(db, tenantId)
  const platform = viaLink || own ? null : platformKey()
  const vendor = viaLink ? 'anthropic' as const : own ?? platform?.vendor ?? null
  if (!vendor) return null
  if (platform) setModelKeyOwner('platform') // the operator's key, not the workspace's (lib/ops/model-credential.ts)
  const read = viaLink ? { unreadable: false, key: '' } : platform ? { unreadable: false, key: platform.key } : readKey(db, tenantId, vendor, d.master)
  if (read.unreadable || (!viaLink && !read.key)) return null
  // The owner's spend pool (lib/llm/owner-guard.ts): a refused reservation makes no call and the template is used.
  const raw = viaLink ? subscriptionProvider : providers[vendor]
  const provider = raw && ownerGuarded(db, tenantId, raw)
  if (!provider?.complete) return null
  try {
    const text = (await provider.complete(read.key ?? '', followupPrompt(false, step === 3, businessName, lead.name, bookingUrl, memoryPromptBlock(lead.lead_id ? memoryForLead(db, tenantId, lead.lead_id) : getMemory(db, tenantId))), d.fetchImpl, 400)).trim()
    return checkedFollowup(db, tenantId, text, lead.name, bookingUrl)
  } catch { return null }
  })
}

// ---------- lifecycle ----------
interface SeqRow { id: string; tenant_id: string; lead_id: string; message_id: string; to_email: string; status: string; stop_reason: string | null }
const getSeq = (db: Database.Database, tenantId: string, id: string) =>
  db.prepare('SELECT * FROM sequences WHERE id = ? AND tenant_id = ?').get(id, tenantId) as SeqRow | undefined

export class SequenceError extends Error {
  code: string
  constructor(code: string) { super(code); this.code = code }
}

// Builds steps 2 and 3 for an existing draft (step 1). Steps are drafted now, shown
// together, and nothing sends until the set is approved. LLM on the tenant's key with a
// template fallback; either way the exact words are what gets approved.
export function createSequence(db: Database.Database, tenantId: string, messageId: string, d: Deps & { businessName?: string } = {}): string {
  const m = db.prepare("SELECT id, lead_id, to_email, subject, body, status FROM outreach_messages WHERE id = ? AND tenant_id = ?").get(messageId, tenantId) as { id: string; lead_id: string; to_email: string; subject: string; body: string; status: string } | undefined
  if (!m) throw new SequenceError('not_found')
  if (isSuppressed(db, tenantId, m.to_email)) throw new SequenceError('suppressed')
  // A sequence sends its later steps on a timer. A likely email is only ever sent to by a person's own click, so it gets none.
  if (likelyRecipient(db, tenantId, m.lead_id, m.to_email)) throw new SequenceError(LIKELY_NEEDS_CLICK)
  if (leadHeld(db,tenantId,m.lead_id)) throw new SequenceError(leadHoldCode(db,tenantId,m.lead_id))
  if (m.status !== 'draft') throw new SequenceError('not_a_draft')
  const lead = db.prepare('SELECT l.company, l.name, l.signal, l.source_url FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(m.lead_id, tenantId) as { company: string; name: string; signal: string; source_url: string } | undefined
  if (!lead) throw new SequenceError('lead_missing')
  const settings = getSettings(db, tenantId)
  const businessName = d.businessName ?? ''
  const re = (s: string) => s.startsWith('Re:') ? s : `Re: ${s}`
  const id = randomBytes(12).toString('hex')
  db.transaction(() => {
  try {
    db.prepare('INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email) VALUES (?, ?, ?, ?, ?)').run(id, tenantId, m.lead_id, m.id, m.to_email)
  } catch (e) { if ((e as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') throw new SequenceError('already_exists'); throw e } // one sequence per lead
  const ins = db.prepare('INSERT INTO sequence_steps (tenant_id, sequence_id, step, subject, body) VALUES (?, ?, ?, ?, ?)')
  ins.run(tenantId, id, 1, m.subject, m.body)
  // Templates are ready immediately. draftSequenceSteps can replace them before approval.
  for (const step of [2, 3] as const) ins.run(tenantId, id, step, re(m.subject), sequenceStepText(step,lead,businessName,settings?.booking_url))
  })()
  return id
}

// ---------- auto-enrollment under the cold-sequence policy (#414) ----------

// The claims the step-2/3 words rely on. Recomputed at send time; a change stops the sequence
// instead of sending words whose basis moved (new authority or changed claims never inherit approval).
const claimsHash = (lead: { company: string; name: string; signal: string; source_url: string }, businessName: string, bookingUrl: string | null | undefined): string =>
  createHash('sha256').update(JSON.stringify([lead.company, lead.name, lead.signal, lead.source_url, businessName, bookingUrl ?? null])).digest('hex')

// Enrolls a JUST-SENT autopilot first touch into a bounded cold no-reply sequence (steps 2/3 at +3d/+7d).
// Only when the tenant accepted the current AUTO_SEQUENCE_POLICY; returns null otherwise and for every
// ineligible case - enrollment is best-effort and must never affect the send that already happened.
// Step 1 is the sent email itself (snapshot), so the sequence starts 'active' with the real send time.
export function enrollColdSequence(db: Database.Database, tenantId: string, messageId: string, d: { businessName?: string; now?: number } = {}): string | null {
  if (!autoSequencePolicyAccepted(db, tenantId)) return null
  const now = d.now ?? Math.floor(Date.now() / 1000)
  const m = db.prepare("SELECT id, lead_id, to_email, subject, body, status, sent_at, gmail_id, thread_id, test FROM outreach_messages WHERE id = ? AND tenant_id = ?").get(messageId, tenantId) as { id: string; lead_id: string; to_email: string; subject: string; body: string; status: string; sent_at: number | null; gmail_id: string | null; thread_id: string | null; test: number } | undefined
  if (!m || m.status !== 'sent' || !m.sent_at) return null // only a proven send enrolls; never a draft/uncertain
  // An automatic set sends follow-up words nobody approved one by one, so it stays Gmail-only: an app-password mailbox
  // gets follow-ups only for a set its owner approved.
  if (!m.gmail_id || sendingMailbox(db, tenantId)?.kind === 'smtp') return null
  const lead = db.prepare('SELECT l.company, l.name, l.signal, l.source_url FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(m.lead_id, tenantId) as { company: string; name: string; signal: string; source_url: string } | undefined
  if (!lead) return null
  if (likelyRecipient(db, tenantId, m.lead_id, m.to_email)) return null   // never an automatic follow-on to a likely email
  const test = testFixtureSend(db, tenantId, { to_email: m.to_email, test: m.test })
  if (isSuppressed(db, tenantId, m.to_email)) return null
  if (contactPurposeRestricted(db, tenantId, m.lead_id, m.to_email) || dispatchMailboxHold(db, tenantId, m.lead_id, m.to_email)) return null
  if (leadHeld(db, tenantId, m.lead_id) || !recipientAllowed(db, tenantId, m.to_email)) return null
  if (!test && currentnessHeld(db, tenantId, m.lead_id)) return null
  if (!test && !leadEvidenceEligible(db, tenantId, m.lead_id)) return null
  if (!test && domainReviewStatus(db, tenantId, m.lead_id, m.to_email) !== 'ok') return null
  const settings = getSettings(db, tenantId)
  const businessName = d.businessName ?? ''
  const re = (sub: string) => sub.startsWith('Re:') ? sub : `Re: ${sub}`
  const id = randomBytes(12).toString('hex')
  const ch = claimsHash(lead, businessName, settings?.booking_url)
  try {
    db.transaction(() => {
      db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status, policy, claims_hash) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)").run(id, tenantId, m.lead_id, m.id, m.to_email, AUTO_SEQUENCE_POLICY, ch)
      const ins = db.prepare('INSERT INTO sequence_steps (tenant_id, sequence_id, step, subject, body, approved_hash, status, gmail_id, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      ins.run(tenantId, id, 1, m.subject, m.body, hash(m.to_email, m.subject, m.body), 'sent', m.gmail_id, m.sent_at)
      for (const step of [2, 3] as const) {
        const body = sequenceStepText(step, lead, businessName, settings?.booking_url)
        const subject = re(m.subject)
        ins.run(tenantId, id, step, subject, body, hash(m.to_email, subject, body), 'approved', null, null)
      }
      grantConsent(db, tenantId, m.to_email, { channel: 'email', scope: 'sequence', basis: 'auto_policy', evidenceRef: `sequence:${id}`, now })
      auditAt(db, tenantId, 'sequence_enrolled_auto', AUTO_SEQUENCE_POLICY, m.lead_id, m.id, now)
    })()
    return id
  } catch (e) {
    if ((e as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') return null // one sequence per lead, already exists
    throw e
  }
}

// Fills step 2/3 bodies (LLM once per step, template fallback). Separate from createSequence
// so the async LLM calls never run inside a write transaction.
export async function draftSequenceSteps(db: Database.Database, tenantId: string, sequenceId: string, businessName: string, d: Deps = {}): Promise<void> {
  const s = getSeq(db, tenantId, sequenceId)
  if (!s || s.status !== 'draft') throw new SequenceError(s ? 'not_a_draft' : 'not_found')
  // Bind each rewrite to the same workspace, lead, draft, and unsuppressed
  // recipient before the provider call and under the final write lock.
  const read = () => {
    if (isSuppressed(db, tenantId, s.to_email)) return
    return db.prepare(`SELECT l.company, l.name, l.signal, l.source_url
      FROM sequences s JOIN outreach_messages m ON m.id = s.message_id AND m.tenant_id = s.tenant_id
        AND m.lead_id = s.lead_id AND m.to_email = s.to_email
      JOIN leads l ON l.id = m.lead_id JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = s.tenant_id
      WHERE s.id = ? AND s.tenant_id = ? AND s.lead_id = ? AND s.to_email = ? AND s.message_id = ?
        AND s.status = 'draft' AND m.status = 'draft'`).get(sequenceId, tenantId, s.lead_id, s.to_email, s.message_id) as
      { company: string; name: string; signal: string; source_url: string } | undefined
  }
  const lead = read()
  if (!lead) return
  const settings = getSettings(db, tenantId)
  for (const step of [2, 3] as const) {
    const before = db.prepare('SELECT body FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ? AND step = ?').get(tenantId,sequenceId,step) as { body: string } | undefined
    if (!before) return
    const body = await llmStepText(db, tenantId, step, { ...lead, lead_id: s.lead_id }, businessName, settings?.booking_url, d)
    const current = db.transaction(() => {
      if (JSON.stringify(read()) !== JSON.stringify(lead) || getSettings(db, tenantId)?.booking_url !== settings?.booking_url) return false
      // A failed completion leaves the existing template or the user's edit intact.
      if (body) db.prepare("UPDATE sequence_steps SET body = ? WHERE tenant_id = ? AND sequence_id = ? AND step = ? AND status = 'draft' AND body = ?").run(body, tenantId, sequenceId, step, before.body)
      return true
    }).immediate()
    if (!current) return
  }
}

// Editing any step after approval drops the approval for the WHOLE set: every hash is
// cleared and the sequence goes back to draft, so nothing self-sends from stale words.
export function editSequenceStep(db: Database.Database, tenantId: string, sequenceId: string, step: number, edit: { subject: string; body: string }): void {
  const s = getSeq(db, tenantId, sequenceId)
  if (!s) throw new SequenceError('not_found')
  const root = db.prepare('SELECT status FROM outreach_messages WHERE tenant_id = ? AND id = ? AND lead_id = ? AND to_email = ?').get(tenantId,s.message_id,s.lead_id,s.to_email) as {status:string} | undefined
  if (!root || !['draft','approved'].includes(root.status)) throw new SequenceError('not_editable')
  if (!Number.isInteger(step) || step < 1 || step > 3) throw new SequenceError('invalid_step')
  if (s.status !== 'draft' && s.status !== 'approved') throw new SequenceError('not_editable')
  const subject = edit.subject.replace(/[\r\n\u0000]+/g, ' ').trim().slice(0, 150)
  const body = edit.body.trim().slice(0, 3000)
  if (subject.length < 1) throw new SequenceError('bad_subject')
  if (body.length < 20) throw new SequenceError('bad_body')
  db.transaction(() => {
  db.prepare('UPDATE sequence_steps SET subject = ?, body = ? WHERE tenant_id = ? AND sequence_id = ? AND step = ?').run(subject, body, tenantId, sequenceId, step)
  db.prepare("UPDATE sequence_steps SET approved_hash = NULL, status = 'draft' WHERE tenant_id = ? AND sequence_id = ?").run(tenantId, sequenceId)
  db.prepare("UPDATE outreach_messages SET status = 'draft', approved_hash = NULL WHERE tenant_id = ? AND id = ? AND status IN ('draft','approved')").run(tenantId,s.message_id)
  clearSignalContext(db, tenantId, s.message_id)
  db.prepare("UPDATE sequences SET status = 'draft' WHERE tenant_id = ? AND id = ? AND status = 'approved'").run(tenantId, sequenceId)
  })()
}

// Approves the set: every step's hash is taken over the exact words at this moment, and the
// step-1 outreach message is approved through the normal path (same rules, same checks).
// Recording the tenant's approval in the consent ledger as the basis for steps 2/3.
export function approveSequence(db: Database.Database, tenantId: string, sequenceId: string, approveStep1: (messageId: string) => void, now = Math.floor(Date.now() / 1000)): void {
  const s = getSeq(db, tenantId, sequenceId)
  if (!s) throw new SequenceError('not_found')
  if (s.status !== 'draft') throw new SequenceError('not_a_draft')
  if (likelyRecipient(db, tenantId, s.lead_id, s.to_email)) throw new SequenceError(LIKELY_NEEDS_CLICK)
  const root = db.prepare('SELECT status FROM outreach_messages WHERE tenant_id = ? AND id = ? AND lead_id = ? AND to_email = ?').get(tenantId,s.message_id,s.lead_id,s.to_email) as {status:string} | undefined
  if (!root || !['draft','approved'].includes(root.status)) throw new SequenceError('not_a_draft')
  // A set is approved only where its follow-ups could go out: a follow-up must be able to stop on a reply.
  const via = sendingMailbox(db, tenantId)
  if (via?.kind === 'smtp') {
    const wait = smtpFollowupWait(db, tenantId, via.email, now)
    if (wait) throw new SequenceError(wait)
  } else if (!sendingMailboxIsRead(db,tenantId)) throw new SequenceError('reading_not_enabled')
  const steps = db.prepare('SELECT step, subject, body FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ?').all(tenantId, sequenceId) as { step: number; subject: string; body: string }[]
  // Production sets are always exactly MAX_STEPS. A shorter set is accepted only for the
  // test-only fixture on the designated test tenant: exact hardcoded test inbox, allowlisted,
  // and a message row created by the fixture (test = 1). Every other rule applies unchanged.
  const rootMsg = db.prepare('SELECT test FROM outreach_messages WHERE tenant_id = ? AND id = ?').get(tenantId, s.message_id) as { test: number } | undefined
  const shortTestSet = testRecipientApproved(db, tenantId, s.to_email) && rootMsg?.test === 1
  if ((steps.length !== MAX_STEPS && !shortTestSet) || steps.length < 2 || steps.some(st => st.body.length < 20)) throw new SequenceError('steps_missing')
  if (contactPurposeRestricted(db,tenantId,s.lead_id,s.to_email)) throw new SequenceError('not_sales_contact')
  const hold = dispatchMailboxHold(db, tenantId, s.lead_id, s.to_email)
  if (hold) throw new SequenceError(hold)
  if (isSuppressed(db, tenantId, s.to_email)) throw new SequenceError('suppressed')
  // Approving the set is an approval of every step: the lead's evidence basis must still
  // stand at this moment. A withdrawn human confirmation revokes it (step-1 approval via
  // approveStep1 re-checks the same gate).
  const rootTest = db.prepare('SELECT test FROM outreach_messages WHERE tenant_id = ? AND id = ?').get(tenantId, s.message_id) as { test: number } | undefined
  if (!(rootTest && testFixtureSend(db,tenantId,{to_email:s.to_email,test:rootTest.test})) && currentnessHeld(db,tenantId,s.lead_id)) throw new SequenceError('lead_currentness_unconfirmed')
  if (!(rootTest && testFixtureSend(db, tenantId, { to_email: s.to_email, test: rootTest.test })) && !leadEvidenceEligible(db, tenantId, s.lead_id)) throw new SequenceError('lead_evidence_withdrawn')
  if (!(rootTest && testFixtureSend(db, tenantId, { to_email: s.to_email, test: rootTest.test })) && domainReviewHeld(db, tenantId, s.lead_id, s.to_email)) throw new SequenceError(domainHoldCode(db, tenantId, s.lead_id, s.to_email))
  db.transaction(() => {
  const first = steps.find(st => st.step === 1)!
  db.prepare("UPDATE outreach_messages SET subject = ?, body = ?, words_rev = words_rev + 1, status = 'draft', approved_hash = NULL WHERE id = ? AND tenant_id = ? AND status IN ('draft','approved')").run(first.subject, first.body, s.message_id, tenantId)
  approveStep1(s.message_id) // throws the same OutreachError codes as single-message approval
  for (const st of steps)
    db.prepare("UPDATE sequence_steps SET approved_hash = ?, status = 'approved' WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(hash(s.to_email, st.subject, st.body), tenantId, sequenceId, st.step)
  db.prepare("UPDATE sequences SET status = 'approved' WHERE tenant_id = ? AND id = ?").run(tenantId, sequenceId)
  grantConsent(db, tenantId, s.to_email, { channel: 'email', scope: 'sequence', basis: 'user_approved_set', evidenceRef: `sequence:${sequenceId}`, now })
  db.prepare('INSERT OR IGNORE INTO autopilot_settings (tenant_id) VALUES (?)').run(tenantId)
  auditAt(db, tenantId, 'sequence_approved', `${steps.length} steps`, s.lead_id, s.message_id, now)
  })()
}

// Display status for one step, derived from the source of truth: a step still 'approved'
// under a terminal sequence (replied/done/stopped) can never send, so its effective status
// is 'stopped'. Sent and in-flight steps keep their real status.
const TERMINAL_SEQ = new Set(['replied', 'done', 'stopped'])
export function effectiveStepStatus(seqStatus: string, stepStatus: string): string {
  return TERMINAL_SEQ.has(seqStatus) && stepStatus === 'approved' ? 'stopped' : stepStatus
}

// Step view for the outreach page. Step 1 sends through the single-message path, which
// flips outreach_messages.status but never the sequence_steps row, so that row stays
// 'approved' forever - and once the sequence turns terminal, effectiveStepStatus would
// mislabel a sent step 1 as 'stopped'. Derive step 1 from the message, the source of truth.
export function sequenceStepsView(db: Database.Database, tenantId: string, seq: { id: string; message_id: string; status: string }) {
  const msg = db.prepare('SELECT status FROM outreach_messages WHERE id = ? AND tenant_id = ?').get(seq.message_id, tenantId) as { status: string } | undefined
  const steps = db.prepare('SELECT step,subject,body,status FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ? ORDER BY step').all(tenantId, seq.id) as { step: number; subject: string; body: string; status: string }[]
  return steps.map(st => ({ ...st, status: effectiveStepStatus(seq.status, st.step === 1 ? (msg?.status ?? st.status) : st.status) }))
}

// Per-lead status for the Leads page. next_due_at is only set while waiting between steps.
// #1802: what the lead shows is a plain reason, never the stored code. The stored codes stay exactly as
// they are (audit evidence; other suites pin them) — the words are chosen here, at the read boundary.
// A sequence stopped by a suppression says why the address was suppressed: a hard bounce is not a
// do-not-contact, and neither is an unsubscribe. The tick's reply stop likewise ignores bounce notices:
// a verified bounce stops the sequence through its suppression, and an unverified one (bounce_review /
// bounce_unmatched) must not kill a sequence labelled as a reply.
const PLAIN_STOP_REASONS: Record<string, string> = { reply: 'Replied', existing_reply: 'Replied', user_stopped: 'Stopped by you', followups_need_google: 'Follow-ups need a Gmail connection', bounce_reported: 'A delivery failure notice came back' }
export function plainSequenceStopReason(db: Database.Database, tenantId: string, toEmail: string, status: string, reason: string | null): string | null {
  if (status === 'replied') return 'Replied'
  if (reason === 'suppressed') {
    const s = db.prepare(OPTED_OUT_SQL).get(...optedOutParams(tenantId, norm(toEmail))) as { reason: string } | undefined
    return s?.reason === 'bounce' ? 'Email bounced' : s?.reason === 'unsubscribe' ? 'Unsubscribed' : 'Do not contact'
  }
  return (reason && PLAIN_STOP_REASONS[reason]) || displayStopReason(reason)
}

// When the first email could first have left, for scoping the unread-message hold: an attempt the owner confirmed late
// records the confirmation as its sent time, but mail passed over between the attempt and the confirmation may answer it.
// Schedule timing keeps sent_at.
const startedAt = (sentAt: number | null, claimedAt: number | null) => claimedAt !== null && (sentAt === null || claimedAt < sentAt) ? claimedAt : sentAt

export interface LeadSequenceStatus { status: string; step: number; next_due_at: number | null; stop_reason: string | null; waiting?: FollowupWait; mailbox?: true; unread?: { mailbox: string; count: number } }
export function sequenceStatusByLead(db: Database.Database, tenantId: string, d: Deps = {}): Map<string, LeadSequenceStatus> {
  const now = d.now ?? Math.floor(Date.now() / 1000)
  const out = new Map<string, LeadSequenceStatus>()
  const rows = db.prepare(`SELECT s.id AS set_id, s.lead_id, s.status, s.stop_reason, s.to_email, m.sent_at AS step1_sent, m.claimed_at, m.smtp_message_id, m.sent_from,
                            (SELECT count(*) FROM sequence_steps st WHERE st.tenant_id = s.tenant_id AND st.sequence_id = s.id AND st.step > 1 AND st.status = 'sent') + CASE WHEN m.status = 'sent' THEN 1 ELSE 0 END AS steps_sent
                           FROM sequences s JOIN outreach_messages m ON m.id = s.message_id WHERE s.tenant_id = ?`).all(tenantId) as { set_id: string; lead_id: string; status: string; stop_reason: string | null; to_email: string; step1_sent: number | null; claimed_at: number | null; smtp_message_id: string | null; sent_from: string | null; steps_sent: number }[]
  for (const r of rows) {
    let nextDue: number | null = null
    if ((r.status === 'active' || r.status === 'approved') && r.step1_sent && r.steps_sent < MAX_STEPS) {
      const gaps = isTestRecipient(db, tenantId, r.to_email) ? TEST_GAPS_S : GAPS_S
      nextDue = r.step1_sent + gaps[r.steps_sent] // steps_sent counts step 1: index of the NEXT step
    }
    // `mailbox` marks a set whose first email left an app-password mailbox, and the page words its recovery steps for that
    // mailbox. Each set says what it waits for by the transport it started on: a Gmail set while the workspace sends from
    // an app-password mailbox waits for Gmail, which the account's gates no longer show.
    const fromMailbox = !!(r.smtp_message_id && r.sent_from)
    const waiting: FollowupWait | null = nextDue === null ? null : fromMailbox ? smtpFollowupWait(db, tenantId, r.sent_from!, now, startedAt(r.step1_sent, r.claimed_at), r.set_id)
      : sendingMailbox(db, tenantId)?.kind === 'smtp' ? 'gmail_disconnected' : null
    out.set(r.lead_id, { ...(fromMailbox ? { mailbox: true as const } : {}), status: r.status, step: r.steps_sent, next_due_at: nextDue, stop_reason: plainSequenceStopReason(db, tenantId, r.to_email, r.status, r.stop_reason), ...(waiting ? { waiting } : {}), ...(waiting === 'mailbox_message_unread' ? { unread: { mailbox: r.sent_from!, count: unreadNotes(db, tenantId, r.sent_from!).count } } : {}) })
  }
  return out
}

export interface SequenceResult { started: number; sent: number; skipped: number; stopped?: string }

// A delivery notice read over IMAP cannot prove who sent it, so it is never recorded as a bounce and never suppresses
// (replies.ts recordDeliveryNotice). One that names the set's first email or any of its follow-ups still ends the set.
const bounceReported = (db: Database.Database, tenantId: string, messageId: string) =>
  !!db.prepare("SELECT 1 FROM inbound_messages WHERE tenant_id = ? AND outreach_message_id = ? AND classification = 'bounce_review'").get(tenantId, messageId)

// A refusal at the last check before a handoff: `stop` ends the pass with that reason, none moves on to the next step.
interface Held { stop?: string }

// Whether a set that started in an app-password mailbox has a step approved and past its wait (a set whose first email
// just left is activated in this same pass, and its first step reads as past its wait).
function smtpStepDue(db: Database.Database, tenantId: string, now: number): boolean {
  const rows = db.prepare(`SELECT s.id, s.to_email, m.sent_at, m.sent_from FROM sequences s JOIN outreach_messages m ON m.id = s.message_id AND m.tenant_id = s.tenant_id
    WHERE s.tenant_id = ? AND s.status IN ('approved','active') AND m.status = 'sent' AND m.thread_id IS NULL AND m.smtp_message_id IS NOT NULL`).all(tenantId) as { id: string; to_email: string; sent_at: number | null; sent_from: string | null }[]
  const via = sendingMailbox(db, tenantId)
  // only a set that started in the mailbox dazl sends from now can send in this pass: any other is refused at dispatch
  return rows.some(r => {
    if (via?.kind !== 'smtp' || !r.sent_from || norm(r.sent_from) !== norm(via.email)) return false
    const next = db.prepare("SELECT step, status FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ? AND status <> 'sent' ORDER BY step LIMIT 1").get(tenantId, r.id) as { step: number; status: string } | undefined
    const gaps = isTestRecipient(db, tenantId, r.to_email) ? TEST_GAPS_S : GAPS_S
    return !!next && next.status === 'approved' && !!r.sent_at && now - r.sent_at >= gaps[next.step - 1]
  })
}

export async function runSequences(db: Database.Database, tenantId: string, businessName: string, d: Deps & { flags?: Record<string, string | undefined>; imap?: ImapSyncDeps } = {}): Promise<SequenceResult> {
  drainVerifiedPendingLifecycle(db) // #417: complete verified conversions before this pass's sends
  const out: SequenceResult = { started: 0, sent: 0, skipped: 0 }
  const now = d.now ?? Math.floor(Date.now() / 1000)
  const stop = (w: string): SequenceResult => { out.stopped = w; return out }
  db.prepare("UPDATE sequence_steps SET status = 'uncertain' WHERE tenant_id = ? AND status = 'sending' AND claimed_at < ?").run(tenantId,now - UNCERTAIN_STALE_S)
  db.prepare("UPDATE outreach_messages SET status = 'uncertain', error = 'send_interrupted' WHERE tenant_id = ? AND status = 'sending' AND claimed_at < ?").run(tenantId,now - UNCERTAIN_STALE_S)
  db.prepare("UPDATE followup_messages SET status = 'uncertain' WHERE tenant_id = ? AND status = 'sending' AND created_at < ?").run(tenantId,now - UNCERTAIN_STALE_S)
  let st = getState(db, tenantId)
  // #1804: a pause taken only because Gmail's grant died clears itself once Gmail reads active
  // again - reconnecting is the resume for this reason, and follow-ups send on their own from the
  // next pass. Every other pause (an uncertain send, the owner's own) still needs its explicit resume.
  if (st.paused && st.pause_reason === 'gmail_reconnect_needed' && gmailStatus(db, tenantId)?.status === 'active') {
    db.prepare('UPDATE autopilot_settings SET paused = 0, pause_reason = NULL WHERE tenant_id = ?').run(tenantId)
    auditAt(db, tenantId, 'sequence_auto_resumed', 'gmail_reconnected')
    st = getState(db, tenantId)
  }
  if (st.paused) return stop('paused')
  if ((d.flags ?? process.env).SEQUENCES_ENABLED !== '1' || (d.flags ?? process.env).AUTOPILOT_KILL === '1') return stop('sequences_disabled')
  if (!hasReadConsent(db,tenantId)) return stop('reading_not_enabled')
  const overSmtp = sendingMailbox(db, tenantId)?.kind === 'smtp'
  // An app-password mailbox is read over IMAP only: a Gmail read would find no connection to read.
  // The tick already read this mailbox; a second read is for a step that could go out now over SMTP.
  const sync = overSmtp ? (smtpStepDue(db, tenantId, now) ? await syncImapReplies(db, tenantId, { ...d.imap, now: d.now }) : ({} as { error?: string; remaining?: number })) : await syncReplies(db,tenantId,d)
  if (sync.error) return stop(sync.error)
  // A bounded IMAP pass can leave mail unread, and the unread part can hold the opt-out.
  if (overSmtp && sync.remaining) return stop('reply_sync_incomplete')
  if (anyUncertainSend(db,tenantId)) { pause(db,tenantId,'uncertain_send'); return stop('uncertain_send') }
  // Global kill switch shared with follow-ups: any uncertain send anywhere halts the scheduler.
  const stale = now - UNCERTAIN_STALE_S
  if (db.prepare("SELECT 1 FROM outreach_messages WHERE tenant_id = ? AND status = 'uncertain'").get(tenantId)
    || db.prepare("SELECT 1 FROM followup_messages WHERE tenant_id = ? AND status IN ('uncertain','sending') AND created_at < ?").get(tenantId, stale)
    || db.prepare("SELECT 1 FROM sequence_steps WHERE tenant_id = ? AND status IN ('uncertain','sending') AND claimed_at < ?").get(tenantId, stale)) {
    pause(db, tenantId, 'uncertain_send')
    return stop('uncertain_send')
  }
  const settings = getSettings(db, tenantId)
  const acct = gmailStatus(db, tenantId)
  if (!settings || (!overSmtp && acct?.status !== 'active')) return stop('gmail_or_identity')

  // Activate approved sequences whose step-1 email has gone out (step 1 keeps the normal
  // manual send path). Step-1 facts are mirrored onto its sequence_steps row here.
  const toStart = db.prepare(`SELECT s.id, s.lead_id, s.message_id, s.to_email, m.sent_at, m.gmail_id, m.thread_id, m.smtp_message_id, m.test AS msg_test FROM sequences s
                              JOIN outreach_messages m ON m.id = s.message_id AND m.tenant_id = s.tenant_id AND m.lead_id = s.lead_id AND m.to_email = s.to_email
                              WHERE s.tenant_id = ? AND s.status = 'approved' AND m.status = 'sent'`).all(tenantId) as { id: string; lead_id: string; message_id: string; to_email: string; sent_at: number; gmail_id: string | null; thread_id: string | null; smtp_message_id: string | null; msg_test: number }[]
  for (const r of toStart) {
    if (db.prepare("SELECT 1 FROM inbound_messages WHERE tenant_id = ? AND lead_id = ? AND classification NOT IN ('auto','soft_bounce','bounce','bounce_review','bounce_unmatched')").get(tenantId,r.lead_id)) { stopSequenceForThread(db,tenantId,r.lead_id,'replied','existing_reply',now); continue }
    if (r.smtp_message_id && bounceReported(db,tenantId,r.message_id)) { stopSequenceForThread(db,tenantId,r.lead_id,'stopped','bounce_reported',now); continue }
    if (contactPurposeRestricted(db,tenantId,r.lead_id,r.to_email) || dispatchMailboxHold(db, tenantId, r.lead_id, r.to_email)) { out.skipped++; continue }
    if (likelyRecipientState(db,tenantId,r.lead_id,r.to_email) === 'unreadable') { out.skipped++; continue }   // a retryable fault: no stop, retried next tick
    if (likelyRecipient(db,tenantId,r.lead_id,r.to_email)) { stopSequenceForThread(db,tenantId,r.lead_id,'stopped',LIKELY_NEEDS_CLICK,now); out.skipped++; continue }
    if (!testFixtureSend(db,tenantId,{to_email:r.to_email,test:r.msg_test}) && currentnessHeld(db,tenantId,r.lead_id)) { out.skipped++; continue }
    if (!testFixtureSend(db,tenantId,{ to_email: r.to_email, test: r.msg_test }) && !leadEvidenceEligible(db,tenantId,r.lead_id)) { stopSequenceForThread(db,tenantId,r.lead_id,'stopped','evidence_withdrawn',now); out.skipped++; continue }
    db.prepare("UPDATE sequence_steps SET status = 'sent', sent_at = ?, gmail_id = ? WHERE tenant_id = ? AND sequence_id = ? AND step = 1 AND status = 'approved'").run(r.sent_at, r.gmail_id, tenantId, r.id)
    db.prepare("UPDATE sequences SET status = 'active' WHERE tenant_id = ? AND id = ? AND status = 'approved'").run(tenantId, r.id)
    auditAt(db, tenantId, 'sequence_started', 'step 1 sent', r.lead_id, r.message_id, now)
    out.started++
  }

  const dailyCap = Math.min(ACCOUNT_SEND_CAP, st.daily_cap)
  const sentShared24h = () => accountSendCount(db,tenantId,now)

  const active = db.prepare(`SELECT s.id, s.lead_id, s.message_id, s.to_email, s.policy, s.claims_hash, m.subject AS msg_subject, m.sent_at AS step1_sent, m.claimed_at, m.thread_id, m.smtp_message_id, m.sent_from, m.test AS msg_test
                             FROM sequences s JOIN outreach_messages m ON m.id = s.message_id AND m.tenant_id = s.tenant_id AND m.lead_id = s.lead_id AND m.to_email = s.to_email
                             WHERE s.tenant_id = ? AND s.status = 'active' AND m.status = 'sent'`).all(tenantId) as { id: string; lead_id: string; message_id: string; to_email: string; policy: string | null; claims_hash: string | null; msg_subject: string; step1_sent: number | null; claimed_at: number | null; thread_id: string | null; smtp_message_id: string | null; sent_from: string | null; msg_test: number }[]
  let relayRefused = false // a relay's refusal is retried next tick, and the pass still says it happened
  for (const s of active) {
    // #414 auto-enrolled sets only: re-prove the basis before ANY step sends. A policy version change or a
    // change in the claims the words rely on (signal, source, business name, booking link) stops the set;
    // manual sequences (policy NULL) are untouched.
    if (s.policy !== null) {
      // Revocation is proven per tick, not only at enrollment: once the tenant turns the policy off, no
      // auto-enrolled step sends again (a re-acceptance does not revive a stopped set; a new send enrolls anew).
      if (!autoSequencePolicyAccepted(db, tenantId)) { stopSequenceForThread(db, tenantId, s.lead_id, 'stopped', 'policy_revoked', now); out.skipped++; continue }
      const basis = db.prepare('SELECT l.company, l.name, l.signal, l.source_url FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(s.lead_id, tenantId) as { company: string; name: string; signal: string; source_url: string } | undefined
      if (s.policy !== AUTO_SEQUENCE_POLICY || !basis || claimsHash(basis, businessName, settings?.booking_url) !== s.claims_hash) {
        stopSequenceForThread(db, tenantId, s.lead_id, 'stopped', s.policy !== AUTO_SEQUENCE_POLICY ? 'policy_changed' : 'claims_changed', now)
        out.skipped++; continue
      }
    }
    if (likelyRecipientState(db,tenantId,s.lead_id,s.to_email) === 'unreadable') { out.skipped++; continue }   // a retryable fault: no stop, retried next tick
    if (likelyRecipient(db,tenantId,s.lead_id,s.to_email)) { stopSequenceForThread(db,tenantId,s.lead_id,'stopped',LIKELY_NEEDS_CLICK,now); out.skipped++; continue }
    if (leadHeld(db,tenantId,s.lead_id) || !recipientAllowed(db,tenantId,s.to_email)) { stopSequenceForThread(db,tenantId,s.lead_id,'stopped',leadHeld(db,tenantId,s.lead_id) ? leadHoldCode(db,tenantId,s.lead_id) : recipientRefusalCode(tenantId, s.to_email),now); out.skipped++; continue }
    // Evidence re-checked at execution: a withdrawn confirmation stops the sequence
    // honestly before any unsent step goes out. Already-sent mail is never recalled.
    if (contactPurposeRestricted(db,tenantId,s.lead_id,s.to_email) || dispatchMailboxHold(db, tenantId, s.lead_id, s.to_email)) { out.skipped++; continue }
    if (!testFixtureSend(db,tenantId,{to_email:s.to_email,test:s.msg_test}) && currentnessHeld(db,tenantId,s.lead_id)) { out.skipped++; continue }
    // #1926: a lead that turned research only or went back to review holds its later steps, words kept, until it is Ready again.
    if (!testFixtureSend(db,tenantId,{to_email:s.to_email,test:s.msg_test}) && discoverDraftHold(db,tenantId,s.lead_id)) { out.skipped++; continue }
    if (!testFixtureSend(db,tenantId,{ to_email: s.to_email, test: s.msg_test }) && !leadEvidenceEligible(db,tenantId,s.lead_id)) { stopSequenceForThread(db,tenantId,s.lead_id,'stopped','evidence_withdrawn',now); out.skipped++; continue }
    if (!testFixtureSend(db,tenantId,{ to_email: s.to_email, test: s.msg_test })) { const st = domainReviewStatus(db,tenantId,s.lead_id,s.to_email); if (st !== 'ok') { if (st === 'required' || st === 'quarantined') stopSequenceForThread(db,tenantId,s.lead_id,'stopped',st === 'quarantined' ? 'lead_quarantined' : 'domain_unconfirmed',now); out.skipped++; continue } }
    // The first email says how the later steps go: in its Gmail thread, or under the Message-ID an app-password mailbox
    // sent it with.
    const smtpFrom = !s.thread_id && s.smtp_message_id ? s.sent_from : null
    if (!s.thread_id && !smtpFrom) { out.skipped++; continue } // never send a bump without a readable original thread
    if (!s.step1_sent) continue // activation lags one tick
    if (db.prepare("SELECT 1 FROM inbound_messages WHERE tenant_id = ? AND lead_id = ? AND classification NOT IN ('auto','soft_bounce','bounce','bounce_review','bounce_unmatched')").get(tenantId,s.lead_id)) { stopSequenceForThread(db,tenantId,s.lead_id,'replied','existing_reply',now); continue }
    if (smtpFrom && bounceReported(db,tenantId,s.message_id)) { stopSequenceForThread(db,tenantId,s.lead_id,'stopped','bounce_reported',now); continue }
    const stepRow = db.prepare("SELECT step, subject, body, approved_hash, status FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ? AND status <> 'sent' ORDER BY step LIMIT 1").get(tenantId, s.id) as { step: number; subject: string; body: string; approved_hash: string | null; status: string } | undefined
    if (!stepRow) { if (db.prepare("SELECT 1 FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ? AND status <> 'sent'").get(tenantId,s.id)) continue; db.prepare("UPDATE sequences SET status = 'done' WHERE tenant_id = ? AND id = ?").run(tenantId, s.id); continue }
    if (stepRow.status !== 'approved') continue // never jump past an in-flight or uncertain step
    // Server-side test-mode enforcement: the allowlist decides timing, never a stored flag.
    const gaps = isTestRecipient(db, tenantId, s.to_email) ? TEST_GAPS_S : GAPS_S
    if (now - s.step1_sent < gaps[stepRow.step - 1]) continue
    const skip = (why: string) => { out.skipped++; auditAt(db, tenantId, 'sequence_skipped', why, s.lead_id, s.message_id, now) }
    if (isSuppressed(db, tenantId, s.to_email)) { db.prepare("UPDATE sequences SET status = 'stopped', stop_reason = 'suppressed' WHERE tenant_id = ? AND id = ?").run(tenantId, s.id); skip('suppressed'); continue }
    if (smtpFrom) {
      const wait = smtpFollowupWait(db, tenantId, smtpFrom, now, startedAt(s.step1_sent, s.claimed_at), s.id)
      if (wait) { skip(wait); continue }
    } else if (overSmtp) { skip('gmail_not_connected'); continue }
    // #413: stale safety ingest holds the step (still approved) until reply_sync recovers - never send on it.
    if (!testFixtureSend(db, tenantId, { to_email: s.to_email, test: s.msg_test }) && replySafetyStale(db, tenantId, s.to_email, now)) { skip('reply_sync_stale'); continue }
    if (!db.prepare("SELECT 1 FROM consent_ledger WHERE tenant_id = ? AND contact = ? AND scope = 'sequence' AND evidence_ref = ? AND revoked_at IS NULL AND expires_at > ?").get(tenantId,norm(s.to_email),`sequence:${s.id}`,now)) { skip('no valid consent'); continue }
    if (sentShared24h() >= dailyCap) return stop('daily_cap')
    if (stepRow.approved_hash !== hash(s.to_email, stepRow.subject, stepRow.body)) {
      // Words changed after approval: drop the whole set back to draft, never send stale approval.
      db.prepare("UPDATE sequence_steps SET approved_hash = NULL, status = 'draft' WHERE tenant_id = ? AND sequence_id = ? AND status IN ('approved')").run(tenantId, s.id)
      db.prepare("UPDATE sequences SET status = 'draft' WHERE tenant_id = ? AND id = ?").run(tenantId, s.id)
      skip('changed_since_approval')
      continue
    }
    // #417: the conversion guard is atomic with the claim (one immediate transaction), so a verification that
    // landed before this transaction blocks the send; one landing after it is stopped by the next boundary.
    const claim = db.transaction(() => {
      if (!testFixtureSend(db, tenantId, { to_email: s.to_email, test: s.msg_test })) {
        if (conversionBlockedNow(db, tenantId, s.to_email)) return null
        const cooldown = crossPlayCooldown(db, tenantId, s.to_email, s.lead_id, now)
        if (cooldown) return cooldown
      }
      return db.prepare("UPDATE sequence_steps SET status = 'sending', claimed_at = ? WHERE tenant_id = ? AND sequence_id = ? AND step = ? AND status = 'approved'").run(now, tenantId, s.id, stepRow.step)
    }).immediate()
    if (claim === null) { stopSequenceForThread(db, tenantId, s.lead_id, 'stopped', 'converted', now); skip('converted'); continue }
    if (typeof claim === 'string') { skip(claim); continue }
    if (claim.changes !== 1) { skip('already claimed'); continue }
    if (sentShared24h() > dailyCap) { db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step); return stop('daily_cap') }
    const master = d.master ?? getMasterKey()
    const unsubUrl = `${(d.baseUrl ?? process.env.PUBLIC_BASE_URL ?? 'https://dazl.ai').replace(/\/$/, '')}/api/unsubscribe?t=${unsubToken(s.message_id, master)}`
    let token = ''
    let tokenGen: string | undefined
    let smtp: { connectionId: string; creds: NonNullable<ReturnType<typeof smtpCredentials>> } | null = null
    const release = () => { db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ? AND status = 'sending'").run(tenantId, s.id, stepRow.step) }
    if (smtpFrom) {
      const via = sendingMailbox(db, tenantId)
      let creds: ReturnType<typeof smtpCredentials> = null
      try { if (via?.kind === 'smtp') creds = smtpCredentials(db, tenantId, via.connectionId, master) } catch (e) { captureError(e, { source: 'worker', where: 'sequences:smtp_credentials', tenantId }) }
      if (via?.kind !== 'smtp' || !creds) { release(); return stop('smtp_unavailable') }
      smtp = { connectionId: via.connectionId, creds }
    } else try { { const b = await getAccessTokenBound(db, tenantId, d as OAuthDeps); token = b.token; tokenGen = b.refreshCt } } catch (e) {
      release()
      if (isConnectionReplaced(e, db, tenantId)) return stop('connection_replaced') // released, not sent; the newer connection is healthy
      pause(db, tenantId, 'gmail_reconnect_needed')
      return stop('gmail_unavailable')
    }
    const from = smtpFrom ?? acct!.email
    // Everything that can change while a send is being prepared, read again with nothing left to await.
    const recheck = (): Held | null => {
      // The mailbox must still be read recently on the clock of the handoff itself, whatever the last pass saw.
      if (smtpFrom) {
        const wait = smtpFollowupWait(db, tenantId, smtpFrom, d.now ?? Math.floor(Date.now() / 1000), startedAt(s.step1_sent, s.claimed_at), s.id)
        if (wait) { release(); skip(wait); return {} }
      }
      // Recheck after the last await (the token refresh for Gmail, the relay's lookup for SMTP):
      // suppression/reply/pause/conversion can change during it.
      // #417: a conversion proven during the refresh stops the sequence terminally.
      if (!testFixtureSend(db,tenantId,{ to_email: s.to_email, test: s.msg_test }) && conversionBlockedNow(db, tenantId, s.to_email)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ? AND status = 'sending'").run(tenantId, s.id, stepRow.step) // inert: the sequence row is stopped below
        stopSequenceForThread(db, tenantId, s.lead_id, 'stopped', 'converted', now)
        skip('converted')
        return {}
      }
      if (!testFixtureSend(db,tenantId,{ to_email: s.to_email, test: s.msg_test }) && replySafetyStale(db, tenantId, s.to_email, now)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ? AND status = 'sending'").run(tenantId, s.id, stepRow.step)
        skip('reply_sync_stale')
        return {}
      }
      if (leadHeld(db,tenantId,s.lead_id) || !recipientAllowed(db,tenantId,s.to_email)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step)
        stopSequenceForThread(db,tenantId,s.lead_id,'stopped',leadHeld(db,tenantId,s.lead_id) ? leadHoldCode(db,tenantId,s.lead_id) : recipientRefusalCode(tenantId, s.to_email),now); out.skipped++; return {}
      }
      // Evidence re-checked again after the token await: a confirmation withdrawn during
      // the await must release the claim (back to approved, claimed_at NULL) and stop the
      // sequence honestly, never send.
      if (contactPurposeRestricted(db,tenantId,s.lead_id,s.to_email) || dispatchMailboxHold(db, tenantId, s.lead_id, s.to_email)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step)
        out.skipped++; return {}
      }
      if (!testFixtureSend(db,tenantId,{to_email:s.to_email,test:s.msg_test}) && currentnessHeld(db,tenantId,s.lead_id)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step)
        out.skipped++; return {}
      }
      if (!testFixtureSend(db,tenantId,{to_email:s.to_email,test:s.msg_test}) && discoverDraftHold(db,tenantId,s.lead_id)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step)
        out.skipped++; return {}
      }
      if (!testFixtureSend(db,tenantId,{ to_email: s.to_email, test: s.msg_test }) && !leadEvidenceEligible(db,tenantId,s.lead_id)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step)
        stopSequenceForThread(db,tenantId,s.lead_id,'stopped','evidence_withdrawn',now); out.skipped++; return {}
      }
      const stAfter = testFixtureSend(db,tenantId,{ to_email: s.to_email, test: s.msg_test }) ? 'ok' : domainReviewStatus(db,tenantId,s.lead_id,s.to_email)
      if (stAfter !== 'ok') {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step)
        if (stAfter === 'required' || stAfter === 'quarantined') stopSequenceForThread(db,tenantId,s.lead_id,'stopped',stAfter === 'quarantined' ? 'lead_quarantined' : 'domain_unconfirmed',now)
        out.skipped++; return {}
      }
      const current = getSeq(db,tenantId,s.id)
      const currentStep = db.prepare('SELECT body,subject,approved_hash FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ? AND step = ?').get(tenantId,s.id,stepRow.step) as {body:string;subject:string;approved_hash:string}
      // A token refresh must not carry approval to another recipient, first
      // message or thread. Auto-approved steps also have to match today's safe
      // template, so an older stored raw signal is never handed to Gmail.
      const basis = db.prepare(`SELECT l.company, l.name, l.signal, l.source_url
        FROM outreach_messages m JOIN leads l ON l.id = m.lead_id
        JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = m.tenant_id
        WHERE m.tenant_id = ? AND m.id = ? AND m.lead_id = ? AND m.to_email = ? AND COALESCE(m.thread_id, '') = COALESCE(?, '') AND m.status = 'sent'`)
        .get(tenantId, s.message_id, s.lead_id, s.to_email, s.thread_id) as { company: string; name: string; signal: string; source_url: string } | undefined
      const sender = getSettings(db, tenantId)
      const booking = sender?.booking_url
      if (!basis || JSON.stringify(sender) !== JSON.stringify(settings) || current?.lead_id !== s.lead_id || current.message_id !== s.message_id || current.to_email !== s.to_email ||
          (s.policy !== null && (claimsHash(basis, businessName, booking) !== s.claims_hash ||
            stepRow.body !== sequenceStepText(stepRow.step === 2 ? 2 : 3, basis, businessName, booking)))) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ? AND status = 'sending'").run(tenantId, s.id, stepRow.step)
        stopSequenceForThread(db, tenantId, s.lead_id, 'stopped', 'claims_changed', now)
        skip('claims_changed'); return {}
      }
      if (!currentStep || currentStep.body !== stepRow.body || currentStep.subject !== stepRow.subject || currentStep.approved_hash !== hash(s.to_email,currentStep.subject,currentStep.body)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step); return { stop: 'changed_since_approval' }
      }
      if ((d.flags ?? process.env).SEQUENCES_ENABLED !== '1' || (d.flags ?? process.env).AUTOPILOT_KILL === '1' || current?.status !== 'active' || getState(db,tenantId).paused || isSuppressed(db,tenantId,s.to_email) || !sendingMailboxIsRead(db,tenantId) || (smtpFrom && bounceReported(db,tenantId,s.message_id))) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step); return {}
      }
      // Revocation can land during the token await: re-prove acceptance at the send boundary, after the
      // last await, so a policy turned off mid-tick stops this step before Gmail. The only exception is a
      // send Gmail has already accepted; that residual is stated in the settings UI.
      if (s.policy !== null && !autoSequencePolicyAccepted(db, tenantId)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step)
        stopSequenceForThread(db,tenantId,s.lead_id,'stopped','policy_revoked',now); out.skipped++; return {}
      }
      // The recipient gate is also re-proved at this send boundary (after the last await): an allowlist
      // narrowed mid-tick - the designated test tenant may address only the approved test inbox - stops
      // the step and the sequence here, never at Gmail.
      if (!recipientAllowed(db, tenantId, s.to_email)) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId,s.id,stepRow.step)
        stopSequenceForThread(db,tenantId,s.lead_id,'stopped',recipientRefusalCode(tenantId, s.to_email),now); out.skipped++; return {}
      }
      return null
    }
    // Shared authority recheck (send-authority.ts): the sending identity and the ledger consent as they are NOW, immediately
    // before the handoff and after every await on this path. Suppression and pause were re-read above; this adds the rest.
    const handoff = (): Held | null => {
      const held = recheck()
      if (held) return held
      const handoffNow = d.now ?? Math.floor(Date.now() / 1000)
      const why = recheckSendAuthority(db, tenantId, { to: s.to_email, sender: from, now: handoffNow, consentScope: 'sequence', consentEvidenceRef: `sequence:${s.id}`, expectRefreshCt: tokenGen, smtpConnectionId: smtp?.connectionId })
        ?? recheckPlayCooldown(db, tenantId, { to_email: s.to_email, lead_id: s.lead_id, test: s.msg_test }, handoffNow)
      if (!why) return null
      release(); skip(why)
      return {}
    }
    const raw = toBase64Url(buildMime({
      fromName: settings.sender_name, fromEmail: from, to: s.to_email, subject: stepRow.subject,
      body: composeBody(stepRow.body, settings, unsubUrl),
      messageId: `dazl.s${stepRow.step}.${s.message_id}@${from.split('@')[1]}`,
      unsubscribeUrl: unsubUrl, date: new Date(now * 1000),
      inReplyTo: smtpFrom ? s.smtp_message_id! : `dazl.${s.message_id}@${from.split('@')[1]}`,
    }))
    let refusal = null as Held | null // set inside the relay's authorisation callback, read when the send throws
    try {
      let gmailId: string | null = null
      if (smtp) {
        await sendSmtpMessage(smtp.creds, { envelope: { from, to: s.to_email }, raw: Buffer.from(raw, 'base64url') }, {
          ...d.smtp,
          assertAuthorized: () => {
            // nothing has left yet, so a check that cannot run releases the step instead of leaving its outcome unknown
            try { refusal = handoff() } catch (e) { captureError(e, { source: 'worker', where: 'sequences:recheck', tenantId }); release(); refusal = { stop: 'authority_unreadable' } }
            if (refusal) throw new Error('send refused at the handoff')
          },
        })
      } else {
        const held = handoff()
        if (held) { if (held.stop) return stop(held.stop); continue }
        gmailId = confirmedSendResult(await (d.sendFn ?? gmailSend)(token, raw, d.fetchImpl, s.thread_id ?? undefined)).id
      }
      db.prepare("UPDATE sequence_steps SET status = 'sent', sent_at = ?, gmail_id = ? WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(now, gmailId, tenantId, s.id, stepRow.step)
      if (testRecipientApproved(db,tenantId,s.to_email)) auditAt(db,tenantId,'test_mode','sequence test inbox',s.lead_id,s.message_id,now)
      auditAt(db, tenantId, 'sequence_sent', `step ${stepRow.step}`, s.lead_id, s.message_id, now)
      out.sent++
      if (stepRow.step >= MAX_STEPS) db.prepare("UPDATE sequences SET status = 'done' WHERE tenant_id = ? AND id = ?").run(tenantId, s.id)
    } catch (error) {
      if (refusal) { if (refusal.stop) return stop(refusal.stop); continue }
      // Refused before the relay took the message: released to be tried again, never counted as sent.
      if (error instanceof SmtpDeliveryError && error.outcome !== 'unknown') {
        release()
        if (error.outcome !== 'not_sent') return stop(error.outcome === 'sign_in' ? 'smtp_sign_in_failed' : 'smtp_unavailable')
        relayRefused = true
        skip('smtp_rejected'); continue
      }
      if (error instanceof GmailSendError && error.status === 401) {
        db.prepare("UPDATE sequence_steps SET status = 'approved', claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ? AND status = 'sending'").run(tenantId, s.id, stepRow.step)
        return stop(markNeedsReconnectBound(db, tenantId, tokenGen!) ? 'gmail_reconnect_needed' : 'connection_replaced')
      }
      db.prepare("UPDATE sequence_steps SET status = 'uncertain' WHERE tenant_id = ? AND sequence_id = ? AND step = ?").run(tenantId, s.id, stepRow.step)
      auditAt(db, tenantId, 'uncertain', 'sequence step outcome unknown', s.lead_id, s.message_id, now)
      pause(db, tenantId, 'uncertain_send')
      return stop('uncertain_send')
    }
  }
  if (relayRefused && !out.stopped) out.stopped = 'smtp_rejected'
  return out
}

// Reply detection hook (called from syncReplies): any human reply pauses the sequence for
// the user to handle; opt-out/negative/bounce stop it for good.
export function stopSequenceForThread(db: Database.Database, tenantId: string, leadId: string, how: 'replied' | 'stopped', reason: string, now = Math.floor(Date.now() / 1000)): void {
  const r = db.prepare("UPDATE sequences SET status = ?, stop_reason = ? WHERE tenant_id = ? AND lead_id = ? AND status IN ('approved','active')")
    .run(how, reason.slice(0, 40), tenantId, leadId)
  if (r.changes > 0) auditAt(db, tenantId, how === 'replied' ? 'sequence_replied' : 'sequence_stopped', reason, leadId, undefined, now)
}

// ---------- analytics (no open tracking, by design) ----------
export interface SequenceAnalytics { sent: number; delivered: number; replied: number; bounced: number; optOuts: number; linkUnsubscribes: number }
export function sequenceAnalytics(db: Database.Database, tenantId: string, leadIds?: string[]): SequenceAnalytics {
  const scoped = Array.isArray(leadIds)
  const ph = scoped ? leadIds!.map(() => '?').join(',') : ''
  const inList = scoped ? (leadIds!.length ? `AND lead_id IN (${ph})` : 'AND 1=0') : ''
  const seqIn = scoped ? (leadIds!.length ? `AND sq.lead_id IN (${ph})` : 'AND 1=0') : ''
  const args = scoped ? leadIds! : []
  const n = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n
  const step1 = n(`SELECT count(*) AS n FROM outreach_messages WHERE tenant_id = ? AND status = 'sent' ${inList}`, tenantId, ...args)
  const later = n(`SELECT count(*) AS n FROM sequence_steps st JOIN sequences sq ON sq.tenant_id = st.tenant_id AND sq.id = st.sequence_id WHERE st.tenant_id = ? AND st.status = 'sent' AND st.step > 1 ${seqIn}`, tenantId, ...args)
  const warm = n(`SELECT count(*) AS n FROM followup_messages fm JOIN followup_threads ft ON ft.tenant_id = fm.tenant_id AND ft.thread_id = fm.thread_id WHERE fm.tenant_id = ? AND fm.status = 'sent' ${scoped ? (leadIds!.length ? `AND ft.lead_id IN (${ph})` : 'AND 1=0') : ''}`,tenantId,...args)
  const sent = step1 + later + warm
  const cls = (list: string) => n(`SELECT count(DISTINCT thread_id) AS n FROM inbound_messages WHERE tenant_id = ? AND classification IN (${list}) ${inList}`, tenantId, ...args)
  const replied = cls("'positive','negative','other','opt_out','uncertain'")
  const bounced = cls("'bounce'")
  const optOutReplies = cls("'opt_out'")
  const scopedSupp = scoped ? (leadIds!.length ? `AND email IN (SELECT to_email FROM outreach_messages WHERE tenant_id = ? ${inList})` : 'AND 1=0') : ''
  const linkUnsubscribes = n(`SELECT count(*) AS n FROM suppressions WHERE tenant_id = ? AND reason = 'unsubscribe' ${scopedSupp}`,tenantId,...(scoped && leadIds!.length ? [tenantId,...args] : []))
  // Reply opt-outs are already suppressions, so don't add them twice.
  return { sent, delivered: Math.max(0, sent - bounced), replied, bounced, optOuts: Math.max(optOutReplies,linkUnsubscribes), linkUnsubscribes }

}


export function resolveSequenceUncertain(db: Database.Database, tenantId: string, id: string, step: number, result: 'sent' | 'retry', now = Math.floor(Date.now()/1000)): void {
  const s = getSeq(db,tenantId,id)
  if (!s) throw new SequenceError('not_found')
  const row = db.prepare("SELECT status FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ? AND step = ?").get(tenantId,id,step) as {status:string} | undefined
  if (row?.status !== 'uncertain') throw new SequenceError('not_uncertain')
  db.prepare("UPDATE sequence_steps SET status = ?, sent_at = ?, claimed_at = NULL WHERE tenant_id = ? AND sequence_id = ? AND step = ? AND status = 'uncertain'").run(result === 'sent' ? 'sent' : 'approved',result === 'sent' ? now : null,tenantId,id,step)
  auditAt(db,tenantId,'sequence_uncertain_resolved',`${step}: ${result}`,s.lead_id,s.message_id,now)
  // Account stays paused until the owner resumes it explicitly.
}

export function resumeSequences(db: Database.Database, tenantId: string): void {
  if (anyUncertainSend(db,tenantId)) throw new SequenceError('uncertain_send')
  if (!sendingMailboxIsRead(db,tenantId)) throw new SequenceError('reading_not_enabled')
  db.prepare('UPDATE autopilot_settings SET paused = 0, pause_reason = NULL WHERE tenant_id = ?').run(tenantId)
  auditAt(db,tenantId,'sequence_resumed')
}
