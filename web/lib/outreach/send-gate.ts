// The one answer to "may this person get this email now, and if not, why": every outreach step asks mayEmail
// (draft, approval, send, warm follow-ups, sequence steps, re-opens, copy-out, autopilot) and no email to a lead is
// handed to Gmail or a relay without the fresh yes it returns. The owner's own checks that mail their own inbox (the
// test send in test-send.ts, the launch check in calibration.ts) reach no lead and do not ask.
//
// RULES holds every rule once. CHECKPOINTS says, for each step and phase, which rules that step asks and in which
// order: the answers each step gave before this module existed, kept as they were except for the one check marked at
// reopen.claim (the differences between steps are deliberate until someone decides otherwise). A rule no checkpoint
// names is asked at every checkpoint, after the listed ones, so a rule added to RULES alone is refused by every step.
// Once any checkpoint names a rule, only the checkpoints that name it ask it: naming a new rule at one step removes it
// from every other step.
//
// A step's own checks (its account, its words, its schedule) stay in the step. Where one sits between two rules today,
// the checkpoint names it ({ own }) and the step passes it in, so the order of reasons is unchanged.
//
// service.ts and this module import each other: nothing here may read a service.ts export while the module loads,
// only inside the functions below.
import type Database from 'better-sqlite3'
import { contactPurposeRestricted } from './contact-purpose-db.ts'
import { currentnessHeld, qualificationsFor } from './currentness.ts'
import { deliverabilityBlocked } from './contact-route.ts'
import { domainReviewFor } from './domain-review.ts'
import { isGenericInbox } from './generic-inbox.ts'
import { hasConsent } from './ledger.ts'
import { conversionBlockedNow } from './lifecycle.ts'
import { classifyPurpose } from './published-email.ts'
import { anyUncertainSend, tableExists } from './send-budget.ts'
import { norm, replySafetyStale } from './store.ts'
import { undeliverableAddress } from './undeliverable-address.ts'
import { EMAIL_RE } from '../gmail/mime.ts'
import { discoverProofHold, emailOnCompanySite } from '../discover/card.ts'
import { requiredGateHeld } from '../scan/held-state.ts'
import { isQuarantined } from '../scan/quarantine.ts'
import {
  crossPlayCooldown, discoverDraftHold, dispatchMailboxHold, domainHoldCode, isInboxFixtureAddress, isSuppressed, leadEvidenceEligible,
  leadExclusionCode, likelyRecipientState, otherPlayContactHold, readDeliverabilityRows, recipientAllowed, recipientRefusalCode,
  testFixtureSend,
} from './service.ts'

export const LIKELY_NEEDS_CLICK = 'likely_recipient_needs_click'

// What the draft step read before asking, and what only drafting judges: the lead row, the crawl rows the address was
// picked from, and for a discovery lead the page that prints the address. Read lazily by the draft step, at the rule
// that first needs it, as before.
export interface DraftFacts {
  readonly lead: { id: string; contact: string | null } & Parameters<typeof discoverProofHold>[0]
  readonly crawled?: NonNullable<Parameters<typeof domainReviewFor>[1]>
  readonly reviewReason?: string | null
  readonly companyDomain?: string | null
  readonly addressUrl?: string | null
  readonly ownAddress?: boolean
}

// The person and the email being asked about. to is the recipient as stored. test is the message's test flag (the
// owned test inbox's test material skips the rules marked so). now is the step's clock, left out where the step reads
// the real clock. automatic: an automatic sender (autopilot, the scheduler), not a person's own click.
export interface Who {
  readonly tenantId: string
  readonly leadId: string
  readonly to: string
  readonly test?: number | null
  readonly now?: number
  readonly automatic?: boolean
  readonly message?: { id: string; lead_id: string; to_email: string; status: string }
  readonly sequenceId?: string
  readonly excludeMessageId?: string
  readonly draft?: DraftFacts
}

export interface Rule { readonly id: string; readonly check: (db: Database.Database, who: Who) => string | null }

const draftOf = (who: Who): DraftFacts => {
  if (!who.draft) throw new Error('send-gate: a drafting rule was asked without the draft facts')
  return who.draft
}

// Every rule, once. A rule answers a reason code or null. Each reads only the person, the lead and the store.
export const RULES: Rule[] = [
  { id: 'fixture_contact', check: (_db, w) => isInboxFixtureAddress(draftOf(w).lead.contact ?? '') ? 'fixture_recipient' : null },
  { id: 'fixture_address', check: (_db, w) => isInboxFixtureAddress(w.to) ? 'fixture_recipient' : null },
  { id: 'lead_exclusion', check: (db, w) => leadExclusionCode(db, w.tenantId, w.leadId) },
  { id: 'lead_ungraded', check: (db, w) => db.prepare('SELECT 1 FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ? AND l.fit = 0 AND l.intent IS NULL').get(w.leadId, w.tenantId) ? 'lead_ungraded' : null },
  { id: 'quarantined', check: (db, w) => isQuarantined(db, w.leadId) ? 'lead_quarantined' : null },
  { id: 'required_check', check: (db, w) => requiredGateHeld(db, w.tenantId, w.leadId) ? 'sales_hiring_check_failed' : null },
  { id: 'review_reason', check: (_db, w) => draftOf(w).reviewReason ? 'lead_not_verified' : null },
  { id: 'evidence', check: (db, w) => leadEvidenceEligible(db, w.tenantId, w.leadId) ? null : 'lead_evidence_withdrawn' },
  { id: 'currentness', check: (db, w) => currentnessHeld(db, w.tenantId, w.leadId) ? 'lead_currentness_unconfirmed' : null },
  // #1926: a discovery lead that turned research only or went back to review holds its saved draft and later steps, and so does
  // a draft of one addressed to a shared inbox.
  { id: 'discover_hold', check: (db, w) => discoverDraftHold(db, w.tenantId, w.leadId, w.to) },
  // #2704: the same hold, except that a person's own approve or send may reach the shared inbox the card shows beside a named owner
  // (lib/discover/card.ts discoverOwnerInbox). Asked of an automatic sender it is discover_hold, so automatic sending is unchanged.
  { id: 'discover_hold_manual', check: (db, w) => discoverDraftHold(db, w.tenantId, w.leadId, w.to, { ownerInbox: !w.automatic }) },
  // The card's proof rule, with the saved fit grade: without it every undated profile-fit lead read Ready and then refused
  // its draft (#1710).
  { id: 'discover_proof', check: (db, w) => discoverProofHold({ ...draftOf(w).lead, review_reason: draftOf(w).reviewReason, qualification: qualificationsFor(db, w.tenantId, [w.leadId]).get(w.leadId) ?? null }) ? 'lead_not_verified' : null },
  // a press, support or privacy inbox among the discovery lead's addresses, when none is the named person's own
  { id: 'discover_inbox_purpose', check: (db, w) => !draftOf(w).ownAddress && (db.prepare("SELECT value FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND connector = 'discover' AND kind = 'email'").all(w.tenantId, w.leadId) as { value: string }[]).some(r => classifyPurpose(norm(r.value)).purpose === 'non-sales') ? 'not_sales_contact' : null },
  { id: 'email_address', check: (_db, w) => EMAIL_RE.test(w.to) ? null : 'no_email_contact' },
  { id: 'undeliverable_address', check: (_db, w) => undeliverableAddress(w.to).blocked ? 'undeliverable_address' : null },
  // A shared inbox (info@, sales@, reception@ ...) reaches a desk, not a person.
  { id: 'shared_inbox', check: (_db, w) => isGenericInbox(w.to) ? 'no_email_contact' : null },
  { id: 'address_purpose', check: (_db, w) => classifyPurpose(w.to).purpose === 'non-sales' ? 'not_sales_contact' : null },
  { id: 'contact_purpose', check: (db, w) => contactPurposeRestricted(db, w.tenantId, w.leadId, w.to) ? 'not_sales_contact' : null },
  { id: 'company_site_address', check: (_db, w) => emailOnCompanySite(w.to, draftOf(w).addressUrl ?? '', draftOf(w).companyDomain ?? null) ? null : 'domain_unconfirmed' },
  { id: 'crawl_review', check: (_db, w) => domainReviewFor({ id: draftOf(w).lead.id, contact: draftOf(w).lead.contact }, draftOf(w).crawled ?? []).state === 'required' ? 'domain_unconfirmed' : null },
  { id: 'saved_deliverability', check: (db, w) => deliverabilityBlocked(w.to, readDeliverabilityRows(db, w.tenantId, w.leadId)) ? 'undeliverable' : null },
  { id: 'recipient_mailbox', check: (db, w) => dispatchMailboxHold(db, w.tenantId, w.leadId, w.to) },
  { id: 'domain_review', check: (db, w) => domainHoldCode(db, w.tenantId, w.leadId, w.to) },
  { id: 'recipient_allowed', check: (db, w) => recipientAllowed(db, w.tenantId, w.to) ? null : recipientRefusalCode(w.tenantId, w.to) },
  // An invalid test flag grants no evidence or domain exemption. Check this hold after those review reasons.
  { id: 'stored_test_recipient', check: (db, w) => w.test === 1 && !testFixtureSend(db, w.tenantId, { to_email: w.to, test: w.test }) ? 'test_tenant_recipient' : null },
  { id: 'suppressed', check: (db, w) => isSuppressed(db, w.tenantId, w.to) ? 'suppressed' : null },
  // An unreadable record is never "not likely": review_unreadable, which the steps that refuse a likely email read as one.
  { id: 'likely_recipient', check: (db, w) => ({ likely: LIKELY_NEEDS_CLICK, unreadable: 'review_unreadable', not: null })[likelyRecipientState(db, w.tenantId, w.leadId, w.to)] },
  { id: 'play_cooldown', check: (db, w) => crossPlayCooldown(db, w.tenantId, w.to, w.leadId, w.now) },
  // #855: another play contacted this recipient or company; this email is not sent or offered for copy-out inside the
  // cooldown, nor afterwards on an approval older than that contact. Asked last at each send checkpoint, so an opt-out, a
  // lead hold or a setup problem is always the reason given. Only a message still waiting is asked. Recording a send the
  // person already made ("I sent it", by email or WhatsApp) never asks: the contact happened, and an unrecorded one would
  // stay approved and go again.
  { id: 'contacted_since_approval', check: (db, w) => w.message && (w.message.status === 'approved' || w.message.status === 'sending') ? otherPlayContactHold(db, w.tenantId, w.message, w.now ?? Math.floor(Date.now() / 1000)) : null },
  { id: 'converted', check: (db, w) => conversionBlockedNow(db, w.tenantId, w.to) ? 'converted' : null },
  { id: 'reply_sync_stale', check: (db, w) => replySafetyStale(db, w.tenantId, w.to, w.now, w.excludeMessageId) ? 'reply_sync_stale' : null },
  { id: 'uncertain_send', check: (db, w) => anyUncertainSend(db, w.tenantId) ? 'already_uncertain' : null },
  { id: 'paused', check: (db, w) => tableExists(db, 'autopilot_settings') && (db.prepare('SELECT paused FROM autopilot_settings WHERE tenant_id = ?').get(w.tenantId) as { paused: number } | undefined)?.paused ? 'paused' : null },
  { id: 'followup_consent', check: (db, w) => hasConsent(db, w.tenantId, w.to, 'email', 'followup', w.now) ? null : 'no valid consent' },
  { id: 'sequence_consent', check: (db, w) => db.prepare("SELECT 1 FROM consent_ledger WHERE tenant_id = ? AND contact = ? AND scope = 'sequence' AND evidence_ref = ? AND revoked_at IS NULL AND expires_at > ?").get(w.tenantId, norm(w.to), `sequence:${w.sequenceId}`, w.now ?? Math.floor(Date.now() / 1000)) ? null : 'no valid consent' },
]

// testInbox: the owned test inbox's test message (testFixtureSend) skips this rule here. automatic: asked only of an
// automatic sender. as: the code this step has always said for the rule's code. unreadable: a rule that cannot be read
// here refuses with this code instead of throwing (a claim is held, and nothing has left).
type RuleEntry = { rule: string; testInbox?: true; automatic?: true; as?: Readonly<Record<string, string>>; unreadable?: string }
type OwnEntry = { own: string }
type Entry = RuleEntry | OwnEntry
export type Checkpoint = { entries: readonly Entry[]; handoff?: true }

const r = (rule: string, o: Omit<RuleEntry, 'rule'> = {}): RuleEntry => ({ rule, ...o })
const own = (name: string): OwnEntry => ({ own: name })
const T = { testInbox: true } as const
const notVerified = { as: { lead_evidence_withdrawn: 'lead_not_verified' } }
const withdrawn = { lead_evidence_withdrawn: 'evidence_withdrawn' }
const needsClick = { as: { review_unreadable: LIKELY_NEEDS_CLICK } }
const handoffCooldown = { testInbox: true, unreadable: 'authority_unreadable' } as const

// Each step's present answer, rule by rule, in its own order. handoff: the checkpoint that runs after the step's last
// await, whose yes alone lets the email be handed to the transport.
export const CHECKPOINTS = {
  // createDraft and its block reasons: the lead, then a discovery lead a person asks for, or any other lead. A test-only
  // inbox fixture contact (#369) is never drafted to, whatever else holds the lead; confirming the lead or its domain never
  // clears a failed required check; a shared inbox is no contact for an automatic draft (owner, 2026-11-23).
  'draft': { entries: [r('fixture_contact'), r('lead_exclusion'), r('quarantined')] },
  'draft.discover': { entries: [r('required_check'), r('review_reason'), r('evidence', notVerified), r('currentness'), r('discover_proof'), r('lead_ungraded'),
    r('discover_inbox_purpose'), r('fixture_address'), r('email_address'), r('undeliverable_address'), r('address_purpose'), r('company_site_address'),
    r('saved_deliverability'), r('recipient_allowed'), r('suppressed'), r('play_cooldown', T)] },
  // A LinkedIn draft (#2591 row 6): a discovery lead's own proof rules, as draft.discover, without its address rules. The customer
  // sends it on LinkedIn, so nothing here reads an address (to is empty).
  'draft.linkedin': { entries: [r('required_check'), r('review_reason'), r('evidence', notVerified), r('currentness'), r('discover_proof'), r('lead_ungraded')] },
  'draft.cited': { entries: [r('required_check'), r('currentness'), r('evidence', notVerified), r('lead_ungraded'), r('fixture_address'), r('email_address'),
    r('undeliverable_address'), r('shared_inbox', { automatic: true }), r('contact_purpose'), r('crawl_review'), r('saved_deliverability'), r('recipient_allowed'),
    r('suppressed'), r('play_cooldown', T)] },
  // approve: its checks, the read before the write lock (a website hold is left to the lock, so it is said first), the lock
  'approve': { entries: [r('lead_exclusion'), own('account'), r('suppressed'), r('recipient_mailbox'), r('contact_purpose'), r('currentness', T), r('evidence', T), r('discover_hold_manual', T)] },
  'approve.cooldown': { entries: [r('domain_review', T), r('play_cooldown', T)] },
  'approve.lock': { entries: [r('lead_exclusion'), r('recipient_mailbox'), r('currentness', T), r('discover_hold_manual', T), r('domain_review', T), r('play_cooldown', T)] },
  // sendMessage: before the claim, the cooldown said after the setup reasons, the claim transaction, the handoff. An
  // opted-out address goes on to the claim, where it is claimed and refused for good.
  'send': { entries: [r('likely_recipient', { automatic: true, ...needsClick }), r('fixture_address'), r('recipient_mailbox'), r('contact_purpose'), r('recipient_allowed'),
    r('lead_exclusion'), r('lead_ungraded'), r('currentness', T), r('evidence', T), r('discover_hold_manual', T), r('domain_review', T), r('stored_test_recipient'), r('uncertain_send'), r('paused'), r('reply_sync_stale', T)] },
  'send.cooldown': { entries: [r('suppressed'), r('contacted_since_approval', T)] },
  'send.claim': { entries: [r('recipient_mailbox'), r('domain_review', T), r('converted', T), r('suppressed'), r('contacted_since_approval', T)] },
  'send.claimed': { entries: [r('suppressed')] },
  'send.handoff': { handoff: true, entries: [own('sender'), r('reply_sync_stale', T), r('converted', T), r('contact_purpose'), r('recipient_mailbox'), r('recipient_allowed'),
    r('lead_exclusion'), r('lead_ungraded'), r('currentness', T), r('evidence', T), r('discover_hold_manual', T), r('domain_review', T), r('stored_test_recipient'), r('suppressed'), own('authority'), own('words'), own('stop_store'),
    r('paused'), own('caller'), r('contacted_since_approval', T)] },
  // copy-out of an approved email (after the send checks above), and "I sent it", which never asks the cooldown
  'copy_out': { entries: [r('suppressed'), own('words'), r('converted', T), own('limit'), r('contacted_since_approval', T)] },
  'copy_out.record': { entries: [r('suppressed'), own('words'), r('converted', T), own('limit')] },
  'copy_out.followup': { entries: [r('suppressed'), own('whatsapp'), r('contact_purpose'), r('recipient_mailbox'), r('recipient_allowed'), r('lead_exclusion'), r('lead_ungraded'),
    r('currentness', T), r('evidence', T), r('domain_review', T), r('stored_test_recipient'), r('converted', T), r('uncertain_send'), r('paused'), r('reply_sync_stale', T), own('sender'), own('limit')] },
  'copy_out.followup_due': { entries: [r('play_cooldown', T)] },
  // runFollowups: the lead, the recipient (after the thread's own schedule), the claim transaction, after the claim, the handoff
  'followup.lead': { entries: [r('likely_recipient'), r('lead_exclusion'), r('lead_ungraded'), r('recipient_allowed'), r('contact_purpose'), r('recipient_mailbox'),
    r('currentness'), r('evidence', { as: withdrawn })] },
  'followup.recipient': { entries: [r('suppressed'), r('followup_consent')] },
  'followup.claim': { entries: [r('domain_review'), r('stored_test_recipient'), r('play_cooldown', T)] },
  'followup.claimed': { entries: [r('reply_sync_stale', T)] },
  'followup.handoff': { handoff: true, entries: [r('lead_exclusion'), r('lead_ungraded'), r('recipient_allowed'), r('recipient_mailbox'), r('contact_purpose'), r('currentness'),
    r('evidence', { as: withdrawn }), r('reply_sync_stale', T), r('domain_review'), r('stored_test_recipient'), own('authority'), own('thread'), r('play_cooldown', handoffCooldown)] },
  // sequences: create, auto-enrol, the step words, approve, start, a due step's lead and recipient, its claim, its handoff
  'sequence.create': { entries: [r('suppressed'), r('likely_recipient', needsClick), r('lead_exclusion'), r('lead_ungraded')] },
  'sequence.enroll': { entries: [r('likely_recipient', needsClick), r('suppressed'), r('contact_purpose'), r('recipient_mailbox'), r('lead_exclusion'), r('lead_ungraded'),
    r('recipient_allowed'), r('currentness', T), r('evidence', T), r('domain_review', T), r('stored_test_recipient')] },
  'sequence.words': { entries: [r('suppressed')] },
  'sequence.approve.first': { entries: [r('likely_recipient', needsClick)] },
  'sequence.approve': { entries: [r('contact_purpose'), r('recipient_mailbox'), r('suppressed'), r('currentness', T), r('evidence', T), r('domain_review', T)] },
  'sequence.start': { entries: [r('contact_purpose'), r('recipient_mailbox'), r('likely_recipient'), r('currentness', T), r('evidence', { ...T, as: withdrawn })] },
  'sequence.lead': { entries: [r('likely_recipient'), r('lead_exclusion'), r('lead_ungraded'), r('recipient_allowed'), r('contact_purpose'), r('recipient_mailbox'),
    r('currentness', T), r('discover_hold', T), r('evidence', { ...T, as: withdrawn }), r('domain_review', T), r('stored_test_recipient')] },
  'sequence.ready': { entries: [r('suppressed'), own('mailbox_wait'), r('reply_sync_stale', T), r('sequence_consent')] },
  'sequence.claim': { entries: [r('converted', T), r('play_cooldown', T)] },
  'sequence.handoff': { handoff: true, entries: [own('mailbox_wait'), r('converted', T), r('reply_sync_stale', T), r('lead_exclusion'), r('lead_ungraded'), r('recipient_allowed'),
    r('contact_purpose'), r('recipient_mailbox'), r('currentness', T), r('discover_hold', T), r('evidence', { ...T, as: withdrawn }), r('domain_review', T), r('stored_test_recipient'), own('claims'), own('words'),
    own('switches'), r('suppressed'), own('policy'), own('authority'), r('play_cooldown', handoffCooldown)] },
  // re-opens: the draft, the send's first checks, after its status, its cooldown, after the token, and the claim, which is
  // also its handoff (the claim and the Gmail call share one synchronous run)
  'reopen.draft': { entries: [r('lead_exclusion'), r('lead_ungraded'), r('suppressed')] },
  'reopen.check': { entries: [r('recipient_allowed'), r('lead_exclusion'), r('lead_ungraded')] },
  'reopen.send': { entries: [r('suppressed'), r('uncertain_send'), r('paused'), r('contact_purpose'), r('recipient_mailbox'), r('currentness'), r('evidence'), r('domain_review')] },
  'reopen.cooldown': { entries: [r('play_cooldown', T)] },
  'reopen.token': { entries: [r('recipient_allowed'), r('lead_exclusion'), r('lead_ungraded'), r('suppressed'), r('contact_purpose'), r('recipient_mailbox'), r('currentness'),
    r('evidence'), r('domain_review'), r('stored_test_recipient'), r('paused'), own('authority'), r('reply_sync_stale', T)] },
  // Re-read suppression and the stored test grant under the claim's write lock: either can change after the token check.
  'reopen.claim': { handoff: true, entries: [own('draft'), r('suppressed'), r('contact_purpose'), r('recipient_mailbox'), r('currentness'), r('evidence'), r('domain_review'), r('stored_test_recipient'), r('play_cooldown', T)] },
  // autopilot: before it reserves a send slot, and its drain of approved drafts (approve and sendMessage then ask theirs)
  'autopilot.queue': { entries: [r('suppressed')] },
  'autopilot.drain': { entries: [r('suppressed')] },
} satisfies Record<string, Checkpoint>

export type CheckpointName = keyof typeof CHECKPOINTS
const LISTED = new Set(Object.values(CHECKPOINTS as Record<string, Checkpoint>).flatMap(c => c.entries.flatMap(e => 'rule' in e ? [e.rule] : [])))

export type Yes = Readonly<{ at: CheckpointName; tenantId: string; leadId: string; to: string }>
export type Verdict = { ok: true; yes: Yes } | { ok: false; rule: string; code: string }

// A yes is fresh only within the synchronous run that made it: the microtask queued here runs before any await of
// the caller resumes, so a yes carried across a token fetch, a DNS lookup or any other await is stale.
const fresh = new WeakSet<Yes>()
function makeYes(at: CheckpointName, who: Who): Yes {
  const yes: Yes = Object.freeze({ at, tenantId: who.tenantId, leadId: who.leadId, to: norm(who.to) })
  fresh.add(yes)
  queueMicrotask(() => fresh.delete(yes))
  return yes
}

// May this person get this email now? The first refusal in the checkpoint's order, with its reason, else a yes.
// ownChecks: the step's own checks the checkpoint names, each answering a code or null (or throwing, as the step does).
// A rule that cannot be read throws, as the check it replaces did, unless its entry names an unreadable code.
export function mayEmail(db: Database.Database, at: CheckpointName, who: Who, ownChecks: Readonly<Record<string, () => string | null>> = {}): Verdict {
  let fixture: boolean | undefined
  const testInbox = () => fixture ??= testFixtureSend(db, who.tenantId, { to_email: who.to, test: Number(who.test ?? 0) })
  const unlisted: Entry[] = RULES.filter(rule => !LISTED.has(rule.id)).map(rule => r(rule.id))
  for (const e of [...(CHECKPOINTS[at] as Checkpoint).entries, ...unlisted]) {
    if ('own' in e) {
      const check = ownChecks[e.own]
      if (!check) throw new Error(`send-gate: ${at} needs the step's own check ${e.own}`)
      const code = check()
      if (code) return { ok: false, rule: `own:${e.own}`, code }
      continue
    }
    if (e.automatic && !who.automatic) continue
    const rule = RULES.find(x => x.id === e.rule)
    if (!rule) throw new Error(`send-gate: no rule ${e.rule}`)
    let code: string | null
    if (e.unreadable) {
      try { code = e.testInbox && testInbox() ? null : rule.check(db, who) } catch { code = e.unreadable }
    } else code = e.testInbox && testInbox() ? null : rule.check(db, who)
    if (code) return { ok: false, rule: rule.id, code: e.as?.[code] ?? code }
  }
  return { ok: true, yes: makeYes(at, who) }
}

// Thrown when a step reaches the transport without a fresh yes from a handoff checkpoint for this same recipient.
// Nothing has left: the step releases its claim as for any refusal at the handoff.
export class HandoffRefused extends Error {
  readonly code = 'send_gate_refused'
  constructor() { super('send_gate_refused') }
}

export function assertYes(yes: Yes | undefined, who: Who): void {
  if (!yes || !fresh.has(yes) || !(CHECKPOINTS[yes.at] as Checkpoint).handoff || yes.tenantId !== who.tenantId || yes.leadId !== who.leadId || yes.to !== norm(who.to)) throw new HandoffRefused()
}

// The only way an outreach step hands an email to Gmail: send runs only with a fresh yes for this recipient.
export function handOff<T>(yes: Yes | undefined, who: Who, send: () => T): T {
  assertYes(yes, who)
  return send()
}
