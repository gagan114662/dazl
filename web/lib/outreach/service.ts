import { isPublicSectorBody } from '../non-buyer.ts'
import {contactPurposeRestricted} from './contact-purpose-db.ts'
import { carriedExcluded } from '../scan/carry-gate.ts'
import { customerKeysOf, suppliedCustomer, type CustomerKeys } from '../scan/lookalike-discovery.ts'
import { evidenceStateOf, type EvidenceState } from './evidence-state.ts'
import {currentnessHeld, qualificationsFor} from './currentness.ts'
import {requiredGateHeld} from '../scan/held-state.ts'
import { messageProvenance } from './provenance.ts'
import { snapshotSignalContext, clearSignalContext } from './attribution.ts'
import { accountSendCount, ACCOUNT_SEND_CAP, anyUncertainSend, manualSendCap, sendDayStart, tableExists } from './send-budget.ts'
import { readAccountZone } from '../account-zone.ts'
import { checkedMailboxesForLeads } from '../people/email-pattern.ts'
import { asDb, type Db } from '../db/client.ts'
import { conversionBlockedNow, displayStopReason } from './lifecycle.ts'
import { composeDraftCopy, DraftCopyError, visibleSellerName } from './draft-copy.ts'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type Database from 'better-sqlite3'
import { getMasterKey } from '../secrets.ts'
import { captureError } from '../ops/errors.ts'
import { buildMime, EMAIL_RE, toBase64Url } from '../gmail/mime.ts'
import { GmailError, GmailSendError, confirmedSendResult, getAccessTokenBound, gmailSend, isConnectionReplaced, markNeedsReconnectBound, type OAuthDeps } from '../gmail/oauth.ts'
import { norm, replySafetyStale } from './store.ts'
import { domainReviewFor } from './domain-review.ts'
import { deliverabilityBlocked, type RouteRow } from './contact-route.ts'
import { classifyPurpose, pickCrawledEmail, addressCitationUrl, draftEvidenceUrls } from './published-email.ts'
import { discoverContact, discoverLikelyEmail, discoverLinkedIn, emailOnCompanySite, discoverProofHold, discoverPublicBodyHeld, profileFitScore } from '../discover/card.ts'
import { linkedinDraftText, type LinkedinDraft } from './linkedin-draft.ts'
import { discoverLeadSql, discoverNoTable, discoverStatesFromRows, discoverStoredLeadSql, type DiscoverLeadRow, type DiscoverStoredRow } from '../discover/state-db.ts'
import { personalMailbox } from './work-mailbox.ts'
import { isGenericInbox } from './generic-inbox.ts'
import { undeliverableAddress } from './undeliverable-address.ts'
import { isQuarantined } from '../scan/quarantine.ts'
import { isMissingSchema, firstTouchOffer } from '../scan/play-offer-text.ts'
import { readTenantOffer } from './play-memory.ts'
import { recheckSendAuthority } from './send-authority.ts'
import { countryOfSite, phoneKey, toE164 } from './phone.ts'
import { revokeAll } from './ledger.ts'
import { readAccountMarket } from '../settings/search-market-store.ts'
import { sendingMailbox, smtpCredentials, smtpFollowupWait, smtpSenderStillCurrent, type SendingMailbox } from './mailbox.ts'
import { sendSmtpMessage, SmtpDeliveryError } from '../email/smtp-connect.ts'

import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
import { domainConfirmed, domainRelationship } from '../signals/domain-basis.ts'
import { accountHost } from '../scan/company-identity.ts'
import { registrable } from '../verifier/text.ts'
import { COMPANY_FIRST_ROLE_LABEL } from '../people/company-first-published-display.ts'
import { isNamedOwnMailbox } from '../connectors/strict-own-contacts.ts'
import { contextLabel } from './contact-context.ts'
import { hasDraftPlaceholder } from './draft-feedback.ts'
import { onCompanySite, isFounderRoute, siteIdentity } from '../scan/site-contact.ts'
import { RECIPIENT_COOLDOWN_DAYS } from './recipient-cooldown.ts'
export { RECIPIENT_COOLDOWN_DAYS }
import { OPTED_OUT_SQL, optedOutParams, OPTED_OUT_SCOPE, PHONE_OPTED_OUT_SQL } from './opt-out-scope.ts'

export const DAILY_CAP = Math.min(ACCOUNT_SEND_CAP, Number(process.env.OUTREACH_DAILY_CAP || 20))
export const SENDING_STALE_S = 10 * 60

// Off by default. Only the env-designated test tenant (OUTREACH_TEST_TENANT_ID) and this exact
// inbox qualify. This is a code gate only, not evidence of user permission.
export const TEST_INBOX = 'instinct114114@gmail.com'
export const testRecipientApproved = (db: Database.Database, tenantId: string, email: string): boolean =>
  !!process.env.OUTREACH_TEST_TENANT_ID && process.env.OUTREACH_TEST_TENANT_ID === tenantId &&
  norm(email) === TEST_INBOX && isAllowlistedTestRecipient(db,tenantId,email)
// Synthetic recipients of the test-only inbox fixture (lib/outreach/inbox-fixture.ts, #369). The .invalid TLD cannot
// resolve, and no draft, send, follow-up or sequence step may ever be addressed to one: recipientAllowed refuses them
// (every follow-up and sequence path checks it), and draft and send refuse them first with their own code.
export const INBOX_FIXTURE_DOMAIN = 'inbox-fixture.dazl.invalid'
export const isInboxFixtureAddress = (email: string): boolean => {
  const d = norm(email).split('@').pop() ?? ''
  return d === INBOX_FIXTURE_DOMAIN || d.endsWith(`.${INBOX_FIXTURE_DOMAIN}`)
}
// The env-designated test tenant may address only the approved test inbox. Every send path
// (draft, manual and autopilot send, follow-up, sequence step, re-open) runs this gate
// synchronously before a send, so the restriction holds at each authoritative send boundary,
// not only in the UI. A missing or malformed allowlist fails closed via testRecipientApproved:
// nothing is addressable for that tenant. Other tenants are unaffected. Code gate only.
const isDesignatedTestTenant = (tenantId: string): boolean =>
  !!process.env.OUTREACH_TEST_TENANT_ID && process.env.OUTREACH_TEST_TENANT_ID === tenantId
// #1364: explain a refusal only after the existing recipient gate fails.
// A personal address is still personal even in the designated workspace.
export const recipientRefusalCode = (tenantId: string, email: string) =>
  isDesignatedTestTenant(tenantId) && !personalMailbox(email)
    ? 'test_tenant_recipient' as const : 'personal_email' as const

const recipientAllowedWith = (tenantId: string, email: string, testApproved: () => boolean): boolean => {
  if (isInboxFixtureAddress(email)) return false
  if (!isDesignatedTestTenant(tenantId) && !personalMailbox(email)) return true
  return norm(email) === TEST_INBOX && testApproved()
}
export const recipientAllowed = (db: Database.Database, tenantId: string, email: string): boolean =>
  recipientAllowedWith(tenantId, email, () => testRecipientApproved(db, tenantId, email))
// Mirrors sequences.ts testAddresses (that module owns the allowlist; read directly here to
// avoid a service -> sequences import cycle). Table may not exist on older databases.
const isAllowlistedTestRecipient = (db: Database.Database, tenantId: string, email: string): boolean => {
  if (!tableExists(db, 'sequence_settings')) return false
  const r = db.prepare('SELECT test_addresses FROM sequence_settings WHERE tenant_id = ?').get(tenantId) as { test_addresses: string } | undefined
  try { return (JSON.parse(r?.test_addresses ?? '[]') as string[]).map(norm).includes(norm(email)) } catch { return false }
}

export class OutreachError extends Error {
  code: string
  constructor(code: string) {
    super(code)
    this.code = code
  }
}

// Tenant-scoped, checked again after every async preparation before a send.
export function leadHeld(db: Database.Database, tenantId: string, leadId: string): boolean {
  return !!db.prepare('SELECT 1 FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ? AND l.fit = 0 AND l.intent IS NULL').get(leadId, tenantId)
    || leadExclusionCode(db, tenantId, leadId) !== null
}

// Why leadHeld holds this lead: an exclusion is reported as one, never as a grading failure.
export function leadHoldCode(db: Database.Database, tenantId: string, leadId: string): LeadExclusion | 'lead_ungraded' {
  return leadExclusionCode(db, tenantId, leadId) ?? 'lead_ungraded'
}

// The exclusion that keeps this lead out of outreach, if any. Read at every draft, approval and send.
type LeadExclusion = 'lead_excluded' | 'lead_existing_customer'
function leadExclusionCode(db: Database.Database, tenantId: string, leadId: string): LeadExclusion | null {
  return leadCarryExcluded(db, tenantId, leadId) ? 'lead_excluded' : leadSuppliedCustomer(db, tenantId, leadId) ? 'lead_existing_customer' : null
}

// #856: a company the workspace supplied as its own customer (or a won deal) is never drafted, approved or sent to,
// whichever of its searches found it. The customer list travels with the lookalike search it was supplied to
// (lib/scan/lookalike-block.ts) and that search already keeps those companies out of its own results; this reads the
// customer keys of every such search of the SAME workspace and matches with the lookalike module's own key reading
// (suppliedCustomer). Only the customer keys count here: supplied competitors and bad-fit accounts stay a matter for
// the search they were supplied to. A damaged profile still names its customers while its customer keys are intact.
export function leadSuppliedCustomer(db: Database.Database, tenantId: string, leadId: string): boolean {
  const lists = suppliedCustomerLists(db, tenantId)
  if (!lists.length) return false
  const lead = db.prepare('SELECT l.company, l.company_domain, l.contact, l.source_url FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(leadId, tenantId) as { company: string; company_domain: string | null; contact: string | null; source_url: string | null } | undefined
  return !!lead && lists.some(k => suppliedCustomer(k, lead))
}
// One check of one lead asks this several times, and a view asks it for every lead it lists. The lists are read once
// per workspace for the synchronous run of checks in progress and dropped as soon as that run yields, so every check
// after an await (the re-check before a send) reads them again. At most CUSTOMER_LIST_MEMO workspaces are kept at once.
const CUSTOMER_LIST_MEMO = 64
const customerListMemo = new WeakMap<Database.Database, Map<string, CustomerKeys[]>>()
function suppliedCustomerLists(db: Database.Database, tenantId: string): CustomerKeys[] {
  let memo = customerListMemo.get(db)
  if (!memo) {
    customerListMemo.set(db, memo = new Map())
    queueMicrotask(() => customerListMemo.delete(db))
  }
  const kept = memo.get(tenantId)
  if (kept) return kept
  const profiles = db.prepare(`SELECT DISTINCT icp FROM scan_jobs WHERE user_id = ? AND icp LIKE '%"lookalike"%'`).pluck().all(tenantId) as string[]
  const lists = new Map<string, CustomerKeys>()
  for (const icp of profiles) { const k = customerKeysOf(icp); if (k) lists.set(`${k.c}|${k.o ?? '?'}`, k) }
  if (memo.size >= CUSTOMER_LIST_MEMO) memo.clear()
  const out = [...lists.values()]
  memo.set(tenantId, out)
  return out
}

// A reviewed exclusion carried into a different-offer play (lib/scan/carry-gate.ts): the lead is never drafted, approved
// or sent. Part of leadHeld, so every approval, send, follow-up and sequence check that holds a lead holds this one too.
export function leadCarryExcluded(db: Database.Database, tenantId: string, leadId: string): boolean {
  const r = db.prepare('SELECT l.company, l.company_domain, l.contact, j.icp FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(leadId, tenantId) as { company: string; company_domain: string | null; contact: string | null; icp: string | null } | undefined
  return !!r && carriedExcluded(r.icp, r)
}

// Evidence eligibility, re-checked at every approval and every send. A draft or sequence
// created under a human confirmation is approvable/sendable only while that confirmation
// (or dazl's own verification) still stands: withdrawing the confirmation revokes the
// eligibility that backed it, and an exact-word approval hash is not a substitute.
// Machine-verified leads are unaffected. Tenant-scoped like every other lead read.
export type { EvidenceState } from './evidence-state.ts'
export function leadEvidenceState(db: Database.Database, tenantId: string, leadId: string): EvidenceState {
  const l = db.prepare('SELECT l.evidence_excerpt, l.confidence, l.human_confirmed_at FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(leadId, tenantId) as { evidence_excerpt: string | null; confidence: number | null; human_confirmed_at: number | null } | undefined
  return l ? evidenceStateOf(l) : 'unverified'
}
export function leadEvidenceEligible(db: Database.Database, tenantId: string, leadId: string): boolean {
  return leadEvidenceState(db, tenantId, leadId) !== 'unverified'
}

// #1926: a saved draft of a discovery lead is approved, copied out or sent only while its lead is neither research only nor back in
// review, by the lead's ONE state as its card and every count read it (lib/discover/state-db.ts). A draft made before its lead's
// grade, reason or proof changed, or by an older release, keeps its words and goes no further.
export type DiscoverDraftHold = 'lead_research_only' | 'lead_needs_review'
// Outreach reads the hold once per listed draft, and compiling these two statements cost more than running them, so each
// database compiles them once. The enrichment read is kept only once it compiles: a database without that table yet retries.
const holdReads = new WeakMap<Database.Database, { lead: Database.Statement; stored?: Database.Statement }>()
export function discoverDraftHold(db: Database.Database, tenantId: string, leadId: string): DiscoverDraftHold | null {
  let reads = holdReads.get(db)
  if (!reads) holdReads.set(db, reads = { lead: db.prepare(discoverLeadSql) })
  const lead = reads.lead.get(tenantId, leadId) as DiscoverLeadRow | undefined
  if (!lead) return null
  let stored: DiscoverStoredRow[]
  try { stored = (reads.stored ??= db.prepare(discoverStoredLeadSql)).all(tenantId, tenantId, leadId) as DiscoverStoredRow[] } catch (e) { stored = discoverNoTable(e) }
  const state = discoverStatesFromRows([lead], stored).get(lead.scan_job_id)?.get(lead.id)
  return state === 'research' ? 'lead_research_only' : state === 'review' ? 'lead_needs_review' : null
}

// Server-created test material (test = 1) addressed to the currently allowlisted,
// env-designated test inbox is exempt from the evidence gate: it is a labelled
// demonstration to the operator's own inbox, never a real prospect. This exemption is a
// code gate only, not evidence of user permission. Like test timing, it is re-derived
// from the live allowlist at every action, never stored.
export const testFixtureSend = (db: Database.Database, tenantId: string, m: { to_email: string; test: number }): boolean =>
  m.test === 1 && testRecipientApproved(db, tenantId, m.to_email)

// A play is one search run, including repeats of a saved search. The latest send or still-possible send starts the
// window. A claim must be visible to other plays before dispatch so two workers cannot both pass the same check.
function contactTimeSql(db: Database.Database): string {
  const times = ['COALESCE(m.sent_at, m.claimed_at, m.created_at)', 'COALESCE(m.followup_sent_manually_at, 0)']
  if (tableExists(db, 'sequences') && tableExists(db, 'sequence_steps')) times.push(`COALESCE((SELECT MAX(COALESCE(st.sent_at, st.claimed_at)) FROM sequences s JOIN sequence_steps st ON st.tenant_id = s.tenant_id AND st.sequence_id = s.id
         WHERE s.tenant_id = m.tenant_id AND s.message_id = m.id AND st.status IN ('sent','sending','uncertain')), 0)`)
  if (tableExists(db, 'followup_threads')) {
    // Reply sync records the actual Message-ID and can recover it even if the Gmail thread ID is not saved.
    const sameThread = `ft.tenant_id = m.tenant_id AND ft.lead_id = m.lead_id AND ft.to_email = m.to_email
      AND (ft.thread_id = m.thread_id OR ft.root_message_id = m.id
        OR SUBSTR(ft.root_message_id, 1, LENGTH(m.id) + 6) = 'dazl.' || m.id || '@')`
    times.push(`COALESCE((SELECT MAX(ft.last_followup_at) FROM followup_threads ft WHERE ${sameThread}), 0)`)
    if (tableExists(db, 'followup_messages')) times.push(`COALESCE((SELECT MAX(f.created_at) FROM followup_threads ft JOIN followup_messages f
          ON f.tenant_id = ft.tenant_id AND f.thread_id = ft.thread_id
          WHERE ${sameThread} AND f.status IN ('sending','sent','uncertain')), 0)`)
  }
  if (tableExists(db, 'reopen_messages')) times.push(`COALESCE((SELECT MAX(r.sent_at) FROM reopen_messages r
        WHERE r.tenant_id = m.tenant_id AND r.lead_id = m.lead_id AND r.to_email = m.to_email AND r.status IN ('approved','sent')), 0)`)
  return `MAX(${times.join(', ')})`
}

const CONTACTED = "m.status IN ('sent','sending','uncertain')"
const COOLDOWN_S = RECIPIENT_COOLDOWN_DAYS * 86400

function lastOtherPlayRecipient(db: Database.Database, tenantId: string, toEmail: string, leadId: string): number | null {
  // Even if the old lead was removed, the addressed contact still counts.
  const row = db.prepare(
    `/* recipient-cooldown */ SELECT MAX(${contactTimeSql(db)}) AS t
     FROM outreach_messages m LEFT JOIN leads l ON l.id = m.lead_id
     WHERE m.tenant_id = ? AND m.to_email = ? AND ${CONTACTED}
       AND (l.scan_job_id IS NULL OR l.scan_job_id <> COALESCE((SELECT l2.scan_job_id FROM leads l2 JOIN scan_jobs j ON j.id = l2.scan_job_id WHERE l2.id = ? AND j.user_id = ?), ''))`,
  ).get(tenantId, norm(toEmail), leadId, tenantId) as { t: number | null }
  return row.t == null ? null : Number(row.t)
}

type AccountLead = { id: string; company_domain: string | null; scan_job_id: string }
const accountKey = (lead: AccountLead): string | null => siteIdentity(accountHost(lead.company_domain))

function lastOtherPlayAccount(db: Database.Database, tenantId: string, leadId: string, since: number): number | null {
  const target = db.prepare(`SELECT l.id, l.company_domain, l.scan_job_id FROM leads l
     JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?`).get(leadId, tenantId) as AccountLead | undefined
  const key = target && accountKey(target)
  if (!target || !key || !domainConfirmed(db, tenantId, target.id, target.company_domain)) return null
  // Never infer an account from the company name or the recipient's suffix. Both leads need ownership evidence;
  // verify it only for qualifying contacts, newest first, once per lead even if it has several outreach events.
  const candidates = db.prepare(`SELECT l.id, l.company_domain, l.scan_job_id, MAX(${contactTimeSql(db)}) AS t
    FROM outreach_messages m JOIN leads l ON l.id = m.lead_id
    JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = m.tenant_id
    WHERE m.tenant_id = ? AND l.scan_job_id <> ? AND l.company_domain IS NOT NULL AND m.test = 0 AND ${CONTACTED}
    GROUP BY l.id, l.company_domain, l.scan_job_id HAVING t >= ? ORDER BY t DESC`)
  for (const prior of candidates.all(tenantId, target.scan_job_id, since) as (AccountLead & { t: number })[]) {
    if (accountKey(prior) === key && domainConfirmed(db, tenantId, prior.id, prior.company_domain)) return Number(prior.t)
  }
  return null
}

type PlayCooldown = 'recipient_cooldown' | 'account_cooldown'
export function crossPlayCooldown(db: Database.Database, tenantId: string, toEmail: string, leadId: string, now = Math.floor(Date.now() / 1000)): PlayCooldown | null {
  const since = now - COOLDOWN_S
  if ((lastOtherPlayRecipient(db, tenantId, toEmail, leadId) ?? -Infinity) >= since) return 'recipient_cooldown'
  return lastOtherPlayAccount(db, tenantId, leadId, since) === null ? null : 'account_cooldown'
}

// A failed read before transport must release the scheduler's claim, not mark delivery uncertain.
export function recheckPlayCooldown(db: Database.Database, tenantId: string, m: { to_email: string; lead_id: string; test: number }, now: number): PlayCooldown | 'authority_unreadable' | null {
  try {
    return testFixtureSend(db, tenantId, m) ? null : crossPlayCooldown(db, tenantId, m.to_email, m.lead_id, now)
  } catch {
    return 'authority_unreadable'
  }
}

function requirePlayCooldownClear(db: Database.Database, tenantId: string, toEmail: string, leadId: string): void {
  const hold = crossPlayCooldown(db, tenantId, toEmail, leadId)
  if (hold) throw new OutreachError(hold)
}

// A fresh approval is needed after the window if another play made contact since the approved words were captured.
function otherPlayContactHold(db: Database.Database, tenantId: string, m: { id: string; lead_id: string; to_email: string }, now: number): string | null {
  const since = now - COOLDOWN_S
  const recipient = lastOtherPlayRecipient(db, tenantId, m.to_email, m.lead_id) ?? -Infinity
  if (recipient >= since) return 'recipient_cooldown'
  const approvedAt = tableExists(db, 'outreach_signal_context')
    ? (db.prepare('SELECT captured_at FROM outreach_signal_context WHERE message_id = ? AND tenant_id = ?').get(m.id, tenantId) as { captured_at: number | null } | undefined)?.captured_at ?? 0 : 0
  const account = lastOtherPlayAccount(db, tenantId, m.lead_id, Math.min(since, approvedAt)) ?? -Infinity
  if (account >= since) return 'account_cooldown'
  if (recipient >= approvedAt) return 'recipient_contacted_since_approval'
  return account >= approvedAt ? 'account_contacted_since_approval' : null
}

// expectSender: the Gmail address the caller authorized this send from (autopilot's held drafts); the send is refused
// (sender_changed) unless the connected account is that address at the moment the message is handed to Gmail.
// authorize: the caller's own authority, re-read synchronously as the last check before the message is handed to Gmail
// (after every await of the send path); a returned code refuses the send, known not sent. Autopilot passes one (on,
// not paused, current consent, operator flag, its reserved slot); a manual send passes none and is unchanged.
// smtp: the SMTP handoff's DNS lookup and transport (lib/email/smtp-connect.ts), replaced only by tests; production resolves and
// connects for real.
export interface Deps extends OAuthDeps { reviewedWords?: number; baseUrl?: string; sendFn?: typeof gmailSend; expectSender?: string; authorize?: () => string | null; smtp?: Omit<Parameters<typeof sendSmtpMessage>[2], 'assertAuthorized'> }
const nowS = (d: Deps) => d.now ?? Math.floor(Date.now() / 1000)
const baseUrl = (d: Deps) => (d.baseUrl ?? process.env.PUBLIC_BASE_URL ?? 'https://dazl.ai').replace(/\/$/, '')

// ---------- unsubscribe tokens ----------
const unsubKey = (master: Buffer) => createHmac('sha256', master).update('dazl-unsubscribe-v1').digest()
export function unsubToken(messageId: string, master = getMasterKey()): string {
  return `${messageId}.${createHmac('sha256', unsubKey(master)).update(messageId).digest('hex').slice(0, 32)}`
}
export function readUnsubToken(token: string, master = getMasterKey()): string | null {
  const [id, sig] = token.split('.')
  if (!id || !sig || !/^[a-f0-9]{24}$/.test(id) || !/^[a-f0-9]{32}$/.test(sig)) return null
  const want = unsubToken(id, master).split('.')[1]
  return timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? id : null
}

export function isSuppressed(db: Database.Database, tenantId: string, email: string): boolean {
  return !!db.prepare(OPTED_OUT_SQL).get(...optedOutParams(tenantId, norm(email)))
}

export function suppressedRecipients(db: Database.Database, tenantId: string, addresses: readonly string[]): Set<string> {
  if (!addresses.length) return new Set()
  const keys = JSON.stringify(Object.fromEntries(addresses.map(address => [norm(address), true])))
  const rows = db.prepare(`SELECT email FROM suppressions WHERE ${OPTED_OUT_SCOPE}
    AND email IN (SELECT key FROM json_each(?))`).all(tenantId, keys) as { email: string }[]
  return new Set(rows.map(row => row.email))
}

export function suppress(db: Database.Database, tenantId: string, email: string, reason: 'unsubscribe' | 'manual' | 'bounce'): void {
  db.transaction(() => {
    // Only a duplicate for this workspace and address is expected. Upgrade
    // local stops to an explicit unsubscribe and preserve it on every replay.
    db.prepare(`INSERT INTO suppressions (tenant_id, email, reason) VALUES (?, ?, ?)
      ON CONFLICT (tenant_id, email) DO UPDATE SET reason = excluded.reason
      WHERE excluded.reason = 'unsubscribe' AND suppressions.reason <> 'unsubscribe'`).run(tenantId, norm(email), reason)
    // an opt-out ends every kind of automated contact with this address
    if (tableExists(db, 'consent_ledger')) revokeAll(db, tenantId, email, reason)
    if (tableExists(db, 'sequences')) db.prepare("UPDATE sequences SET status = 'stopped', stop_reason = 'suppressed' WHERE tenant_id = ? AND to_email = ? AND status IN ('draft','approved','active')").run(tenantId,norm(email))
    // nothing waiting to go out to this address may go out
    db.prepare("UPDATE outreach_messages SET status = 'skipped', error = 'suppressed', approved_hash = NULL WHERE tenant_id = ? AND to_email = ? AND status IN ('draft','approved')").run(tenantId, norm(email))
  }).immediate()
}

// Public unsubscribe link: honored immediately, no login.
export function unsubscribeByToken(db: Database.Database, token: string, master = getMasterKey()): boolean {
  const id = readUnsubToken(token, master)
  if (!id) return false
  const m = db.prepare('SELECT tenant_id, to_email, whatsapp_to FROM outreach_messages WHERE id = ?').get(id) as { tenant_id: string; to_email: string; whatsapp_to: string | null } | undefined
  if (!m) return false
  // the link is in the text whether it went by email or on WhatsApp: either way the person has opted out of both
  recordOptOut(db, m.tenant_id, { email: m.to_email, phone: m.whatsapp_to }, 'unsubscribe')
  return true
}

// One person asked to stop, on any channel (contact depth): their email address (suppress also stops sequences and skips
// anything waiting) and the number they were contacted on, together, so they are not emailed, called or sent a WhatsApp
// message again.
export function recordOptOut(db: Database.Database, tenantId: string, who: { email?: string | null; phone?: string | null }, reason: 'unsubscribe' | 'manual'): void {
  db.transaction(() => {
    if (who.email) suppress(db, tenantId, who.email, reason)
    if (who.phone) suppressPhone(db, tenantId, who.phone, reason)
  }).immediate()
}

// "They asked me to stop" (contact depth): the person was contacted outside dazl's view (a WhatsApp chat, a call, or a reply
// in a mailbox dazl doesn't read) and asked not to be contacted again. Recorded as an unsubscribe for the message's address
// and the number it went to on WhatsApp, if any, so no channel reaches them again. Tenant-scoped; a repeat changes nothing.
export function markAskedToStop(db: Database.Database, tenantId: string, id: string): 'recorded' {
  const m = db.prepare('SELECT to_email, whatsapp_to FROM outreach_messages WHERE id = ? AND tenant_id = ?').get(id, tenantId) as { to_email: string; whatsapp_to: string | null } | undefined
  if (!m) throw new OutreachError('not_found')
  recordOptOut(db, tenantId, { email: m.to_email, phone: m.whatsapp_to }, 'unsubscribe')
  return 'recorded'
}


// ---------- contact depth: published phone numbers and opt-outs by phone ----------
// The business numbers a lead's company publishes on its own website (contact depth), each in E.164 form. Only numbers the
// site crawl read from the company's own pages count (lead_enrichments, connector 'sitecrawl', kind 'phone'). A number
// printed the national way is read with the country of the company's own website address, or else the account's own
// market country; with neither it is left out, so no WhatsApp link is ever built on a guess.
export interface LeadPhone { e164: string; printed: string; source_url: string }

export function leadPhones(db: Database.Database, tenantId: string, leadId: string, accountCountry?: string | null): LeadPhone[] {
  if (!tableExists(db, 'lead_enrichments')) return []
  const rows = db.prepare("SELECT kind, value, source_url FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND connector = 'sitecrawl' AND kind IN ('phone','domain') ORDER BY retrieved_at, id")
    .all(tenantId, leadId) as { kind: string; value: string; source_url: string }[]
  const siteCountry = rows.filter(r => r.kind === 'domain').map(r => countryOfSite(r.value.split('|')[0])).find(Boolean) ?? null
  const out: LeadPhone[] = []
  for (const r of rows) {
    if (r.kind !== 'phone') continue
    let pageCountry: string | null = null
    try { pageCountry = countryOfSite(new URL(r.source_url).hostname) } catch { pageCountry = null }
    const e164 = toE164(r.value, pageCountry ?? siteCountry ?? accountCountry ?? null)
    if (e164 && !out.some(p => p.e164 === e164)) out.push({ e164, printed: r.value, source_url: r.source_url })
  }
  return out
}

// Opt-outs by phone number (contact depth). Email opt-outs stay in suppressions; numbers go in phone_suppressions under the
// same scope rule (opt-out-scope.ts). recordOptOut below writes both sides together, so a person who asks not to be
// contacted is not emailed, called or sent a WhatsApp message again, whichever channel they asked on.

const digitsOf = (e164: string | null | undefined): string | null => {
  const d = e164 ? phoneKey(toE164(e164) ?? '') : ''
  return /^[1-9]\d{7,14}$/.test(d) ? d : null
}

export function phoneOptedOut(db: Database.Database, tenantId: string, e164: string | null | undefined): boolean {
  const d = digitsOf(e164)
  return !!d && !!db.prepare(PHONE_OPTED_OUT_SQL).get(...optedOutParams(tenantId, d))
}

export function suppressPhone(db: Database.Database, tenantId: string, e164: string, reason: 'unsubscribe' | 'manual'): void {
  const d = digitsOf(e164)
  if (!d) return
  db.prepare(`INSERT INTO phone_suppressions (tenant_id, phone, reason) VALUES (?, ?, ?)
    ON CONFLICT (tenant_id, phone) DO UPDATE SET reason = excluded.reason
    WHERE excluded.reason = 'unsubscribe' AND phone_suppressions.reason <> 'unsubscribe'`).run(tenantId, d, reason)
  try { revokeAll(db, tenantId, `+${d}`, `phone_${reason}`) } catch { /* ledger not created yet */ }
}

// ---------- sender identity ----------
export interface Settings { sender_name: string; postal_address: string; booking_url?: string | null }
export function cleanBookingUrl(v: unknown): string {
  const u = String(v ?? '').trim()
  if (!u) return ''
  if (!/^https:\/\/\S{4,300}$/.test(u) || /[\s"'<>]/.test(u)) throw new OutreachError('bad_booking_url')
  return u
}
const ctl = /[\u0000-\u001f\u007f]/g
export function saveSettings(db: Database.Database, tenantId: string, s: Settings): void {
  const sender_name = s.sender_name.replace(ctl, ' ').trim()
  const postal_address = s.postal_address.replace(ctl, ' ').replace(/\s+/g, ' ').trim()
  if (sender_name.length < 1 || sender_name.length > 100) throw new OutreachError('bad_sender_name')
  if (postal_address.length < 10 || postal_address.length > 300) throw new OutreachError('bad_postal_address')
  const booking_url = cleanBookingUrl(s.booking_url)
  db.prepare('INSERT INTO outreach_settings (tenant_id, sender_name, postal_address, booking_url) VALUES (?, ?, ?, ?) ON CONFLICT(tenant_id) DO UPDATE SET sender_name = excluded.sender_name, postal_address = excluded.postal_address, booking_url = excluded.booking_url').run(tenantId, sender_name, postal_address, booking_url || null)
}
// What the account typed on the Outreach settings form, exactly as stored (the form edits this).
export const storedSettings = (db: Database.Database, tenantId: string) =>
  db.prepare('SELECT sender_name, postal_address, booking_url FROM outreach_settings WHERE tenant_id = ?').get(tenantId) as Settings | undefined
// The identity a message is sent under: the saved settings, with the name taken from the business profile when the
// account has one (the name the draft signs with), so the footer never carries a different name than the profile.
export const getSettings = (db: Database.Database, tenantId: string): Settings | undefined => {
  const s = storedSettings(db, tenantId)
  if (!s) return s
  let business = ''
  try { business = ((db.prepare('SELECT business_name FROM users WHERE id = ?').get(tenantId) as { business_name?: string | null } | undefined)?.business_name ?? '').replace(ctl, ' ').trim() } catch { /* a store without the profile keeps the saved name */ }
  return visibleSellerName(business) ? { ...s, sender_name: business.slice(0, 100) } : s
}

// ---------- drafts ----------
const hash = (to: string, subject: string, body: string) => createHash('sha256').update(JSON.stringify([to, subject, body])).digest('hex')
const id24 = () => randomBytes(12).toString('hex')

interface Lead { id: string; company: string; name: string; contact: string | null; signal: string; source_url: string; evidence_excerpt: string | null; confidence: number | null; fit: number | null; intent: number | null; human_confirmed_at: number | null; review_reason?: string | null; event_date?: string | null; event_date_proof?: string | null; signal_kind?: string | null }

export function draftTemplate(lead: Lead, businessName: string, positioning = '', addressUrl: string = lead.source_url): { subject: string; body: string } {
  // Literal seller-authored context only: never infer an offer from a buyer signal.
  // Keep this template-only, so a useful offer does not require paid AI polishing.
  const offer = positioning.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600)
  const name=businessName.replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,150)
  if(!name)throw new OutreachError('seller_context_required')
  if(!offer)throw new OutreachError('seller_offer_required')
  const seller = `About ${name}: ${offer}`
  const who = lead.name ? lead.name.split(' ')[0] : 'there'
  // Only facts the user already holds: the seller's own offer and the page the address came from.
  // No guessed pain, no claimed buying need, no personal detail the page did not publish.
  // Separate source context (never address provenance): the saved source quote and its page, only when that page is not
  // the address page already cited. It says where the quote was seen, never what it means (no need, intent or fit claim).
  const full = (lead.evidence_excerpt ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  // Cut at a word boundary and say so, so a quoted prefix is never presented as the whole excerpt.
  const cutAt = full.lastIndexOf(' ', 160)
  const quote = full.length <= 160 ? full : `${full.slice(0, cutAt > 80 ? cutAt : 160).trimEnd()}...`
  // Saved text: nothing is refetched at draft time, so the label says so.
  const seen = quote && lead.source_url && lead.source_url !== addressUrl ? `\n\nSaved excerpt from this public page: "${quote}"\n${lead.source_url}` : ''
  return {
    subject: `Quick question for ${lead.company || lead.name}`.slice(0, 150),
    body: `Hi ${who},\n\nI'm writing to the contact address published on ${lead.company || 'your company'}'s page:\n${addressUrl}${seen}\n\n${seller}\n\nWould a short conversation about whether this fits your team's work be useful? If I have the wrong person, could you point me to the right one?\n\nThanks,`,
  }
}

// A draft needs a lead that dazl verified (quote on the cited page, contact published
// on that page), a business email address, and no suppression.
// One IMMEDIATE transaction around the gate reads and the insert (all synchronous, no network or model call inside): the write lock is
// taken before the lead, enrichment and identity-review rows are read, so a concurrent confirm, withdraw or crawl write on the same
// SQLite file cannot land between the identity gate and the draft insert. A thrown OutreachError rolls back nothing, since nothing was written yet.
type CrawledRows = NonNullable<Parameters<typeof domainReviewFor>[1]>
// Recorded deliverability checks for a lead (contact-route.ts format). A missing table reads as no checks.
const DELIVERY_SQL = "SELECT connector, kind, value, retrieved_at FROM lead_enrichments WHERE lead_id = ? AND tenant_id = ? AND kind = 'deliverability'"
function readDeliverabilityRows(db: Database.Database, tenantId: string, leadId: string): RouteRow[] {
  try { return db.prepare(DELIVERY_SQL).all(leadId, tenantId) as RouteRow[] }
  catch (e) { if (e instanceof Error && e.message === 'no such table: lead_enrichments') return []; throw e }
}

// #1980: an eligible lead may have a different, working mailbox. Check only the actual recipient of the
// saved message. Verification facts can veto it, never supply an address or redirect an approval.
type MailboxHold = 'undeliverable' | 'authority_unreadable' | null
export function dispatchMailboxHold(db: Database.Database, tenantId: string, leadId: string, to: string): MailboxHold
export function dispatchMailboxHold(db: Db, tenantId: string, leadId: string, to: string): Promise<MailboxHold>
export function dispatchMailboxHold(db: Database.Database | Db, tenantId: string, leadId: string, to: string): MailboxHold | Promise<MailboxHold> {
  const refused = (rows: RouteRow[], checks: Awaited<ReturnType<typeof checkedMailboxesForLeads>>): MailboxHold => {
    for (const row of checks) {
      if (norm(row.address) !== norm(to)) continue
      const verdict = row.verification === 'undeliverable' ? 'rejected' : 'accepted'
      rows.push({ connector: 'mailbox-check', kind: 'deliverability', value: `${norm(to)}|${verdict}`, retrieved_at: row.checked_at })
    }
    return deliverabilityBlocked(to, rows) ? 'undeliverable' : null
  }
  // A failed read before dispatch is a visible hold. Nothing reached a provider, so a
  // worker can release its claim without reporting a delivery of unknown outcome.
  const unreadable = (e: unknown): MailboxHold => {
    captureError(e, { source: 'worker', where: 'outreach:mailbox-check', tenantId })
    return 'authority_unreadable'
  }
  if ('kind' in db) return Promise.all([
    db.all<RouteRow>(DELIVERY_SQL, [leadId, tenantId]), checkedMailboxesForLeads(db, tenantId, [leadId]),
  ]).then(([rows, checks]) => refused(rows, checks)).catch(unreadable)
  try { return refused(readDeliverabilityRows(db, tenantId, leadId), checkedMailboxesForLeads(db, tenantId, [leadId])) }
  catch (error) { return unreadable(error) }
}

function checkRecipientMailbox(db: Database.Database, tenantId: string, message: { lead_id: string; to_email: string }) {
  const hold = dispatchMailboxHold(db, tenantId, message.lead_id, message.to_email)
  if (hold) throw new OutreachError(hold)
}

// The crawled address and domain evidence plus the user's domain review for one lead. Shared by the draft entry and the
// approve and send checks so all three read the same rows.
function readCrawledRows(db: Database.Database, tenantId: string, leadId: string): CrawledRows {
  return db.prepare("SELECT connector, kind, value, label, source_url, retrieved_at FROM lead_enrichments WHERE lead_id = ? AND tenant_id = ? AND ((connector = 'sitecrawl' AND kind IN ('email','domain')) OR (connector = 'user' AND kind = 'domain_review'))").all(leadId, tenantId) as CrawledRows
}
// The launch claim check's context for this lead (claimIssuesFor's evidenceUrls, prospectText and rowFound): the pages a
// draft may cite, read from the store so a send gate can check a made draft without re-deriving the address, and what the
// lead's source says about them (signal and saved excerpt), which the product truth qualification reads (#402). The crawl
// rows unreadable is not fatal here: the draft itself was made under the same read, so a missing table shrinks the
// allowlist to the cited pages. The lead row ITSELF missing is different: that is data loss, not a sparse-but-real lead,
// so rowFound=false tells claimIssuesFor to fail closed (hold) rather than quietly qualify against empty text.
export function draftClaimContextFor(db: Database.Database, tenantId: string, leadId: string): [string[], string, boolean] {
  const row = db.prepare('SELECT contact, source_url, signal, evidence_excerpt FROM leads WHERE id = ?').get(leadId) as { contact: string | null; source_url: string | null; signal: string | null; evidence_excerpt: string | null } | undefined
  if (!row) return [[], '', false]
  let crawled: CrawledRows = []
  try { crawled = readCrawledRows(db, tenantId, leadId) } catch { /* enrichment table not present */ }
  return [draftEvidenceUrls({ contact: row.contact, source_url: row.source_url ?? undefined, enrichments: crawled }), [row.signal, row.evidence_excerpt].filter(Boolean).join('\n'), true]
}

// True when the lead's address came from a crawl whose website still needs the user's identity review (never recorded, or withdrawn
// after the draft was made). A draft made before this check existed, or whose confirmation was later withdrawn, cannot be approved or sent.
export type DomainReviewStatus = 'ok' | 'required' | 'unreadable' | 'quarantined' | 'recipient_provenance_missing'
export function domainReviewStatus(db: Database.Database, tenantId: string, leadId: string, recipient: string): DomainReviewStatus {
  const lead = db.prepare('SELECT l.id, l.contact, l.company_domain, j.run_budget FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(leadId, tenantId) as { id: string; contact: string | null; company_domain: string | null; run_budget: string | null } | undefined
  if (!lead) return 'ok'
  // A quarantined lead (scan/quarantine.ts) is held at every send path that passes through this gate. An unreadable
  // quarantine state (older schema, read error) is held too: never sent on an unknown.
  try { if (isQuarantined(db, leadId)) return 'quarantined' } catch { return 'unreadable' }
  let rows: CrawledRows
  // If the crawl state cannot be read (table missing or a read error) where the address came from is unknowable: held, for every lead.
  // This is a retryable fault, not something the user can fix by confirming a website.
  try { rows = readCrawledRows(db, tenantId, leadId) } catch { return 'unreadable' }
  if (hasCompanyFirstBudget(lead.run_budget)) {
    // Actionability may be proven by a telephone. A stored approval for an email must still have
    // independent published mail provenance; the display-only table is never an authority here.
    const to = norm(recipient), site = siteIdentity(lead.company_domain)
    try {
      if (!site || !EMAIL_RE.test(to) || domainRelationship(db, tenantId, leadId, lead.company_domain) !== 'established')
        return 'recipient_provenance_missing'
      const people = db.prepare("SELECT value, label, source_url, retrieved_at FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND connector = 'sitecrawl' AND kind = 'person'").all(tenantId, leadId) as { value: string; label: string | null; source_url: string | null; retrieved_at: number | null }[]
      const published = rows.some(row => {
        if (row.kind !== 'email' || norm(row.value) !== to || !row.source_url || !row.retrieved_at) return false
        const evidence = { ...row, source_url: row.source_url }, page = new URL(row.source_url)
        if (page.protocol !== 'https:' || page.username || page.password ||
          !onCompanySite(evidence, site) || !isFounderRoute(evidence)) return false
        return people.some(person => {
          if (person.source_url !== row.source_url || person.retrieved_at !== row.retrieved_at ||
            !person.label?.startsWith(COMPANY_FIRST_ROLE_LABEL)) return false
          const name = person.value.split(',')[0].trim()
          return isNamedOwnMailbox(name, row.value, page.hostname.replace(/^www\./, '')) &&
            row.label === contextLabel({ excerpt: name + ' | ' + row.value, source_url: evidence.source_url })
        })
      })
      if (!published) return 'recipient_provenance_missing'
    } catch { return 'unreadable' }
  }
  if (EMAIL_RE.test(norm(lead.contact ?? ''))) {
    // The recipient is judged only when the lead's own crawl recorded it. A recipient with no crawl record has another source
    // (the cited page) and stays outside this gate. The message's recipient and words are never rewritten. Equality with the
    // lead's contact is not treated as proof of a cited-page origin: when the crawl also recorded the address, the review applies.
    const crawled = rows.some(r => r.connector === 'sitecrawl' && r.kind === 'email' && norm(r.value) === norm(recipient))
    if (!crawled) return 'ok'
    return domainReviewFor({ id: lead.id, contact: null }, rows).state === 'required' ? 'required' : 'ok'
  }
  return domainReviewFor({ id: lead.id, contact: lead.contact }, rows).state === 'required' ? 'required' : 'ok'
}
export const domainReviewHeld = (db: Database.Database, tenantId: string, leadId: string, recipient: string): boolean => domainReviewStatus(db, tenantId, leadId, recipient) !== 'ok'
// The error code for a held message: a missing review is something the user can act on, an unreadable state is a retry.
export const domainHoldCode = (db: Database.Database, tenantId: string, leadId: string, recipient: string): 'domain_unconfirmed' | 'review_unreadable' | 'lead_quarantined' | 'recipient_provenance_missing' => {
  const s = domainReviewStatus(db, tenantId, leadId, recipient)
  if (s === 'recipient_provenance_missing') return s
  return s === 'quarantined' ? 'lead_quarantined' : s === 'unreadable' ? 'review_unreadable' : 'domain_unconfirmed'
}

// likely: the person explicitly asked for a draft to the lead's LIKELY email (worked out, not verified). Only with manual; the
// Approve button, autopilot and calibration never pass it.
export function createDraft(db: Database.Database, tenantId: string, leadId: string, businessName: string, o: { manual?: boolean; likely?: boolean } = {}): string {
  return db.transaction(() => createDraftInner(db, tenantId, leadId, businessName, o.manual === true, o.manual === true && o.likely === true)).immediate()
}
// Owner decision 2026-12-12: a likely email may be drafted to when a person asks, and is sent only by that person's own click.
// Whether a message's recipient is a likely address is read from the lead's own record every time (never a flag an edit could
// lose): the address is stored as the lead's likely email and no page-verified email row carries it. Every automatic sender asks.
// A record that cannot be read is 'unreadable', never "not likely": the scheduled rounds skip the step and retry next round
// (no stop, no send), and every other caller refuses as for a likely address (likelyRecipient below fails closed).
export function likelyRecipientState(db: Database.Database, tenantId: string, leadId: string, toEmail: string): 'likely' | 'not' | 'unreadable' {
  const to = norm(toEmail)
  if (!to) return 'not'
  let rows: { kind: string; value: string | null }[]
  try {
    rows = db.prepare("SELECT kind, value FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND connector = 'discover' AND kind IN ('likely_email', 'email')").all(tenantId, leadId) as { kind: string; value: string | null }[]
  } catch (e) {
    captureError(e, { source: 'worker', where: 'likelyRecipient', tenantId })
    return 'unreadable'
  }
  return rows.some(r => r.kind === 'likely_email' && norm(r.value ?? '') === to) && !rows.some(r => r.kind === 'email' && norm(r.value ?? '') === to) ? 'likely' : 'not'
}
export function likelyRecipient(db: Database.Database, tenantId: string, leadId: string, toEmail: string): boolean {
  return likelyRecipientState(db, tenantId, leadId, toEmail) !== 'not'
}
export const LIKELY_NEEDS_CLICK = 'likely_recipient_needs_click'
// The same, also returning the exact words it inserted, read inside the creating transaction (#929): autopilot binds
// these as its own authority, never a later re-read that another process's edit could have reached first.
export function createDraftWithWords(db: Database.Database, tenantId: string, leadId: string, businessName: string): { id: string; words: { subject: string; body: string; words_rev: number } } {
  return db.transaction(() => {
    const id = createDraftInner(db, tenantId, leadId, businessName)
    const words = db.prepare('SELECT subject, body, words_rev FROM outreach_messages WHERE id = ? AND tenant_id = ?').get(id, tenantId) as { subject: string; body: string; words_rev: number }
    return { id, words }
  }).immediate()
}

// Every check createDraft makes before it writes, in the same order. Throws OutreachError on the first refusal.
// A lead from the Claude discovery lane, when a PERSON asks for the draft (the Approve button; never autopilot or calibration, which keep
// the older engine's path). Every safety rule still applies: a failed required check, an unconfirmed proof page, an ungraded lead, a
// press / support / privacy inbox, an undeliverable, personal or suppressed address. What differs is where the facts come from: the
// address is the one a public page prints (the run's own record, with that page), timing is the lead's own dated signal (an undated
// lead is not drafted to), and the address must belong to the company's own website (lib/discover/card.ts emailOnCompanySite), else
// the person confirms the website first. Nothing is sent by a draft; the person reviews it in Outreach.
// The recipient rules for a discovery lead's published address, for the lead card: the SAME two refusals discoverDraftChecks makes
// (a personal mailbox, the do-not-contact list), so Approve is never on for an address the server would refuse. null: not refused,
// or the lead has no published address. 'unreadable': the address or the list could not be read (review of #1578). That is never
// "not refused": the card keeps Approve off and says so, and the failure is recorded for the operator instead of being dropped.
// The address a discovery lead is drafted to: the named person's own, as the card decides it (lib/discover/card.ts discoverContact).
// One read, used by the draft check and by the card's recipient verdict, so both judge the same address.
type DiscoveryRecipientLead = { id: string; name: string | null; company_domain: string | null }
type DiscoveryContactEvidence = { kind: string; connector: string; value: string; label: string | null; source_url: string; retrieved_at: number }
const DISCOVERY_CONTACT_EVIDENCE = "((connector = 'discover' AND kind IN ('person', 'email', 'linkedin')) OR kind = 'deliverability')"
type RecipientRefusal = ReturnType<typeof recipientRefusalCode> | 'suppressed' | 'unreadable' | null

const discoveryEmailFromEvidence = (lead: Omit<DiscoveryRecipientLead, 'id'>, enrichments: DiscoveryContactEvidence[]) =>
  discoverContact({ ...lead, source_kind: 'discover', enrichments })?.email ?? null

const discoverOwnEmail = (db: Database.Database, tenantId: string, leadId: string, name: string | null, companyDomain: string | null) =>
  discoveryEmailFromEvidence({ name, company_domain: companyDomain }, db.prepare(`SELECT kind, connector, value, label, source_url, retrieved_at FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND ${DISCOVERY_CONTACT_EVIDENCE} ORDER BY retrieved_at, id`).all(tenantId, leadId) as DiscoveryContactEvidence[])

export function discoverRecipientRefusal(db: Database.Database, tenantId: string, leadId: string): RecipientRefusal {
  try {
    const lead = db.prepare('SELECT l.name, l.company_domain FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?')
      .get(leadId, tenantId) as { name: string | null; company_domain: string | null } | undefined
    if (!lead) return null
    const to = norm(discoverOwnEmail(db, tenantId, leadId, lead.name, lead.company_domain)?.address ?? '')
    if (!EMAIL_RE.test(to)) return null
    return !recipientAllowed(db, tenantId, to) ? recipientRefusalCode(tenantId, to) : isSuppressed(db, tenantId, to) ? 'suppressed' : null
  } catch (e) {
    captureError(e, { source: 'route', where: '/api/leads', tenantId })
    return 'unreadable'
  }
}

// The caller has already read these rows from the tenant's owned leads. Dispatch still reads its own evidence.
export function discoverRecipientRefusals(
  db: Database.Database, tenantId: string, leads: readonly DiscoveryRecipientLead[],
  byLead: Readonly<Record<string, DiscoveryContactEvidence[]>>,
): Map<string, RecipientRefusal> {
  const verdicts = new Map<string, RecipientRefusal>()
  if (!leads.length) return verdicts

  try {
    const allowedAddresses = new Map<string, string>()
    let testApproved: boolean | undefined
    const approvedTestRecipient = () => testApproved ??= testRecipientApproved(db, tenantId, TEST_INBOX)
    for (const lead of leads) {
      const email = norm(discoveryEmailFromEvidence(lead, byLead[lead.id] ?? [])?.address ?? '')
      if (!EMAIL_RE.test(email)) verdicts.set(lead.id, null)
      else if (!recipientAllowedWith(tenantId, email, approvedTestRecipient)) verdicts.set(lead.id, recipientRefusalCode(tenantId, email))
      else allowedAddresses.set(lead.id, email)
    }
    const suppressed = suppressedRecipients(db, tenantId, [...allowedAddresses.values()])
    for (const [id, email] of allowedAddresses) verdicts.set(id, suppressed.has(email) ? 'suppressed' : null)
  } catch (e) {
    captureError(e, { source: 'route', where: '/api/leads', tenantId })
    for (const lead of leads) if (!verdicts.has(lead.id)) verdicts.set(lead.id, 'unreadable')
  }
  return verdicts
}

// #2591 row 6: the LinkedIn note and message for a discovery lead whose named buyer's own profile the search found. The lead passes
// the same checks as an email draft a person asks for, less the address ones: it is reached on LinkedIn, by the customer. Read only:
// no draft row, no sequence, no request to LinkedIn. no_linkedin_profile: not a discovery lead, or no named person with a profile.
export function linkedinDraft(db: Database.Database, tenantId: string, leadId: string, businessName: string): LinkedinDraft {
  const lead = ownedDraftLead(db, tenantId, leadId)
  if (lead.source_kind !== 'discover') throw new OutreachError('no_linkedin_profile')
  // Someone who opted out of email, or is on the workspace's do-not-contact list, is not written to on LinkedIn either: LinkedIn steps
  // stop the same way (linkedin-steps.ts). A bounce is not an opt-out; it is often why LinkedIn is the way to reach them.
  const optedOut = db.prepare(`SELECT 1 FROM suppressions WHERE ${OPTED_OUT_SCOPE} AND reason <> 'bounce' AND email IN (
      SELECT lower(trim(value)) FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND kind IN ('email', 'likely_email')
      UNION SELECT lower(trim(contact)) FROM leads WHERE id = ? AND contact IS NOT NULL
      UNION SELECT lower(trim(to_email)) FROM outreach_messages WHERE tenant_id = ? AND lead_id = ?) LIMIT 1`)
    .get(tenantId, tenantId, leadId, leadId, tenantId, leadId)
  if (optedOut) throw new OutreachError('suppressed')
  const { state, qualification } = discoverProofChecks(db, tenantId, lead, leadId)
  const enrichments = db.prepare(`SELECT kind, connector, value, label, source_url, retrieved_at FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND ${DISCOVERY_CONTACT_EVIDENCE} ORDER BY retrieved_at, id`).all(tenantId, leadId) as DiscoveryContactEvidence[]
  const reach = discoverLinkedIn({ ...lead, review_reason: state?.review_reason ?? null, qualification, enrichments })
  if (!reach) throw new OutreachError('no_linkedin_profile')
  // Addressed to the person whose profile it is.
  const copy = composeLeadCopy(db, tenantId, { ...lead, name: reach.name }, businessName)
  return { name: reach.name, profile: reach.profile, ...linkedinDraftText(reach.name, copy.body) }
}

function discoverDraftChecks(db: Database.Database, tenantId: string, lead: Lead & { company_domain: string | null; source_kind: string | null }, leadId: string, likely = false) {
  const { state } = discoverProofChecks(db, tenantId, lead, leadId)
  // #1250: a shared inbox (info@, sales@, reception@ ...) is not a contact and is never drafted to; the first address that is not one is used
  // and the address must be the named person's own, as the card decides it (lib/discover/card.ts discoverContact): one rule, read here too
  const mine = discoverOwnEmail(db, tenantId, leadId, lead.name, state?.company_domain ?? null)
  let row = mine ? { value: mine.address, source_url: mine.source } : undefined
  // Asked for by a person, and only when no verified address exists: the lead's likely email, by the card's own rule (a named
  // person, the company's own domain, the person's name in the address, never a shared inbox). Every recipient check below still applies.
  if (!row && likely) {
    const enrichments = db.prepare("SELECT kind, connector, value, label, source_url FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND connector = 'discover' AND kind IN ('person', 'email', 'linkedin', 'likely_email') ORDER BY retrieved_at, id").all(tenantId, leadId) as DiscoveryContactEvidence[]
    const guess = discoverLikelyEmail({ name: lead.name, company_domain: state?.company_domain ?? null, source_kind: 'discover', enrichments } as never)
    const from = guess ? enrichments.find(e => e.kind === 'likely_email' && norm(e.value ?? '') === norm(guess.address)) : undefined
    if (guess && from?.source_url) row = { value: guess.address, source_url: from.source_url }
  }
  // a press, support or privacy inbox keeps its own refusal, as before
  if (!mine && (db.prepare("SELECT value FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND connector = 'discover' AND kind = 'email'").all(tenantId, leadId) as { value: string }[]).some(r => classifyPurpose(norm(r.value)).purpose === 'non-sales')) throw new OutreachError('not_sales_contact')
  const to = norm(row?.value ?? '')
  if (isInboxFixtureAddress(to)) throw new OutreachError('fixture_recipient')
  if (!EMAIL_RE.test(to)) throw new OutreachError('no_email_contact')
  if (undeliverableAddress(to).blocked) throw new OutreachError('undeliverable_address')
  if (classifyPurpose(to).purpose === 'non-sales') throw new OutreachError('not_sales_contact')
  if (!emailOnCompanySite(to, row!.source_url, state?.company_domain ?? null)) throw new OutreachError('domain_unconfirmed')
  if (deliverabilityBlocked(to, readDeliverabilityRows(db, tenantId, lead.id))) throw new OutreachError('undeliverable')
  const test = testRecipientApproved(db, tenantId, to) ? 1 : 0
  if (!recipientAllowed(db, tenantId, to)) throw new OutreachError(recipientRefusalCode(tenantId, to))
  if (isSuppressed(db, tenantId, to)) throw new OutreachError('suppressed')
  if (!test) requirePlayCooldownClear(db, tenantId, to, leadId)
  return { lead, to, addressUrl: row!.source_url, test }
}

// The proof rules a discovery lead passes before a person gets any draft for it, by email or for LinkedIn (#2591): the card's Ready rule.
function discoverProofChecks(db: Database.Database, tenantId: string, lead: Lead & { company_domain: string | null; source_kind: string | null }, leadId: string) {
  if (requiredGateHeld(db, tenantId, leadId)) throw new OutreachError('sales_hiring_check_failed')
  const state = db.prepare('SELECT review_reason, company_domain FROM leads WHERE id = ?').get(leadId) as { review_reason: string | null; company_domain: string | null } | undefined
  if (state?.review_reason || evidenceStateOf(lead) === 'unverified') throw new OutreachError('lead_not_verified')
  // Ready needs a date (#2198): the same date rule the card reads, said as the timing hold it is.
  if (currentnessHeld(db, tenantId, leadId)) throw new OutreachError('lead_currentness_unconfirmed')
  // The rest of the card's proof rule (4fb339bc: a fit grade and a specific reason), read here too so draftable agrees with Ready.
  // The saved fit grade is part of that rule: without it every undated profile-fit lead read Ready and then refused its draft (#1710).
  const qualification = qualificationsFor(db, tenantId, [leadId]).get(leadId) ?? null
  if (discoverProofHold({ ...lead, review_reason: state?.review_reason, qualification })) throw new OutreachError('lead_not_verified')
  if (lead.fit === 0 && lead.intent === null) throw new OutreachError('lead_ungraded')
  return { state, qualification }
}

// The workspace's own lead, unless the workspace excluded it, supplied it as a customer or rejected it. Any draft starts here.
function ownedDraftLead(db: Database.Database, tenantId: string, leadId: string) {
  const lead = db.prepare(
    `SELECT l.id, l.company, l.name, l.contact, l.signal, l.source_url, l.evidence_excerpt, l.confidence, l.fit, l.intent, l.human_confirmed_at, l.review_reason, l.event_date, l.event_date_proof, l.signal_kind, l.company_domain, l.source_kind
     FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?`,
  ).get(leadId, tenantId) as (Lead & { company_domain: string | null; source_kind: string | null }) | undefined
  if (!lead) throw new OutreachError('not_found')
  // A test-only inbox fixture contact (#369) is never drafted to, whatever else holds the lead.
  if (isInboxFixtureAddress(lead.contact ?? '')) throw new OutreachError('fixture_recipient')
  const excluded = leadExclusionCode(db, tenantId, leadId)
  if (excluded) throw new OutreachError(excluded)
  if (isQuarantined(db, leadId)) throw new OutreachError('lead_quarantined')
  return lead
}

function draftChecks(db: Database.Database, tenantId: string, leadId: string, manual = false, likely = false) {
  const lead = ownedDraftLead(db, tenantId, leadId)
  if (manual && (db.prepare('SELECT source_kind FROM leads WHERE id = ?').get(leadId) as { source_kind: string | null } | undefined)?.source_kind === 'discover') return discoverDraftChecks(db, tenantId, lead, leadId, likely)
  if (requiredGateHeld(db,tenantId,leadId)) throw new OutreachError('sales_hiring_check_failed')   // confirming the lead or its domain never clears a failed required check
  if (currentnessHeld(db,tenantId,leadId)) throw new OutreachError('lead_currentness_unconfirmed')
  // Verified by dazl (quote confirmed on the cited page) OR confirmed by the user
  // themselves from the needs-review list. A human confirmation is the user's own
  // checked decision, labelled as such in the UI; it never rewrites the machine verdict.
  if (evidenceStateOf(lead) === 'unverified') throw new OutreachError('lead_not_verified')
// Held lead: ICP grading failed, so it sits at fit 0 with intent unset. That hold is not a
  // grade, and the lead must not be emailed until a rescan grades it successfully. A real
  // grade of 0 (intent set) and never-scored leads (fit unset) are not affected.
  if (lead.fit === 0 && lead.intent === null) throw new OutreachError('lead_ungraded')
  // The address must be published: on the cited page (lead.contact) or on the company's own contact page (sitecrawl, with its source URL).
  let published = lead.contact ?? ''
  let crawled: NonNullable<Parameters<typeof domainReviewFor>[1]> = []
  // The page that actually shows the address: the cited page for a direct contact, the company's own
  // contact page (its stored source URL) for a sitecrawl address. Never the signal/news URL for a crawled address.
  let addressUrl = lead.source_url
  // The crawled rows are read even when the contact is already an email: equality with the contact does not prove the
  // cited page printed it, and domainReviewFor must see the crawl record of that address (approve/send already do via
  // domainReviewStatus; draft used to skip it, found by the card-vs-gate consistency test).
  const contactIsEmail = EMAIL_RE.test(norm(published))
  try {
    crawled = readCrawledRows(db, tenantId, lead.id)
    const r = pickCrawledEmail(crawled)
    if (r && !contactIsEmail) published = r.value
    // The cited page: the one rule in published-email.ts (the crawl's own record of the address where it exists,
    // never the signal/news URL). The recipient and the identity rules are unchanged.
    addressUrl = addressCitationUrl({ contact: lead.contact, source_url: lead.source_url, enrichments: crawled }) ?? lead.source_url
  } catch { /* enrichment table not present */ }
  const to = norm(published)
  if (isInboxFixtureAddress(to)) throw new OutreachError('fixture_recipient')
  if (!EMAIL_RE.test(to)) throw new OutreachError('no_email_contact')
  if (undeliverableAddress(to).blocked) throw new OutreachError('undeliverable_address')
  // Beta rule (owner, 2026-11-23): no automatic function ever drafts to a shared inbox (info@, sales@, hello@, reception@, founders@ ...;
  // lib/outreach/generic-inbox.ts). Every draft a person did not ask for by hand comes through here with manual false: autopilot,
  // calibration, the scheduler. A shared inbox reaches a desk, not a person, so for them it is the same as no contact.
  if (!manual && isGenericInbox(to)) throw new OutreachError('no_email_contact')
  // Published is not the same as sales-contactable: press, support, privacy,
  // careers and similar inboxes exist for another purpose. Never aim a sales
  // draft at them - the UI applies this same classification before offering a draft.
  if (contactPurposeRestricted(db,tenantId,leadId,to)) throw new OutreachError('not_sales_contact')
  // A crawled address whose website rests only on a name match or a link needs the user's identity review first (see domain-review.ts).
  // This is the single draft entry for the API and for autopilot, so neither can skip it. An address printed on the cited page is unaffected.
  if (domainReviewFor({ id: lead.id, contact: lead.contact }, crawled).state === 'required') throw new OutreachError('domain_unconfirmed')
  // #384: an address on a domain that cannot receive mail, or with a recorded failed mailbox check, is never drafted to.
  // Same rule as the lead card's Approve (contact-route.ts deliverabilityBlocked). Not checked / catch-all do not block.
  if (deliverabilityBlocked(to, readDeliverabilityRows(db, tenantId, lead.id))) throw new OutreachError('undeliverable')
  const test = testRecipientApproved(db, tenantId, to) ? 1 : 0
  if (!recipientAllowed(db,tenantId,to)) throw new OutreachError(recipientRefusalCode(tenantId, to))
  if (isSuppressed(db, tenantId, to)) throw new OutreachError('suppressed')
  // #855: the owned test inbox is not subject to cross-play cooldowns.
  if (!test) requirePlayCooldownClear(db, tenantId, to, leadId)
  return { lead, to, addressUrl, test }
}

// Read-only: why createDraft would refuse this lead right now (its error code), or null if it would accept it. Runs the
// very same checks (draftChecks); used by views that recommend a next step, so they never recommend a refused one.
export function draftBlockReason(db: Database.Database, tenantId: string, leadId: string): string | null {
  try { draftChecks(db, tenantId, leadId); return null } catch (e) { if (e instanceof OutreachError) return e.code; throw e }
}
// The same for the Approve button: why a draft a PERSON asks for would be refused (createDraft with manual), or null. Views that tell
// the user their next step read this one (#1583): for a lead from the discovery lane the automatic gate above does not read the
// published address Approve uses, so it said "held" about a lead Approve would draft.
export function manualDraftBlockReason(db: Database.Database, tenantId: string, leadId: string): string | null {
  try { draftChecks(db, tenantId, leadId, true); return null } catch (e) { if (e instanceof OutreachError) return e.code; throw e }
}

// The play a lead came from, with what is needed to resolve its offer. null: no play of this tenant for the lead, or an
// older database without the columns. Any other read failure throws: an unreadable play is never "no play", so the
// caller never falls back to the tenant-wide offer.
export function playOfferRow(db: Database.Database, tenantId: string, leadId: string): { offer: string | null; seller: string | null; query: string | null } | null {
  try {
    return (db.prepare('SELECT j.offer, j.seller, j.query FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(leadId, tenantId) as { offer: string | null; seller: string | null; query: string | null } | undefined) ?? null
  } catch (e) { if (isMissingSchema(e)) return null; throw e }
}

// The qualify step's deciding sentence (lib/search/buyer-research-agent.ts checkedQualification: one whole sentence printed on a page
// it read for this company), stored as "MATCH 95/100: <sentence>" beside that page. The draft opens with it when the lead's saved line
// says nothing it can tell back (composeDraftCopy), which takes it only from the company's own site, so the best grade is chosen
// among those: a better grade read on a directory would otherwise hide the own-site sentence.
function fitSentence(db: Database.Database, tenantId: string, leadId: string, companyDomain: string | null | undefined): { fit_quote: string | null; fit_url: string | null } {
  const site = registrable(companyDomain ?? '')
  let best: { value: string; source_url: string; score: number } | null = null
  try {
    const rows = !site ? [] : db.prepare(`SELECT value, source_url FROM lead_enrichments
      WHERE tenant_id = ? AND lead_id = ? AND connector = 'discover' AND kind = 'qualification'`).all(tenantId, leadId) as { value: string; source_url: string }[]
    for (const r of rows) {
      const score = registrable(r.source_url ?? '') === site ? profileFitScore({ qualification: r.value }) : null
      if (score !== null && (!best || score > best.score)) best = { ...r, score }
    }
  } catch (e) { if (!isMissingSchema(e)) throw e }
  return best ? { fit_quote: best.value.replace(/^MATCH \d{1,3}\/100:\s*/, ''), fit_url: best.source_url } : { fit_quote: null, fit_url: null }
}

function createDraftInner(db: Database.Database, tenantId: string, leadId: string, businessName: string, manual = false, likely = false): string {
  const { lead, to, test } = draftChecks(db, tenantId, leadId, manual, likely)
  const t = composeLeadCopy(db, tenantId, lead, businessName)
  const id = id24()
  try {
    db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, test) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, tenantId, lead.id, to, t.subject, t.body, test)
  } catch (e) {
    // Only the (tenant_id, lead_id) uniqueness means "already drafted". Any other failure (SQLITE_BUSY under a second
    // writer, a CHECK or other constraint) is not a duplicate and must not be reported as one.
    const code = (e as { code?: string }).code
    if (code === 'SQLITE_CONSTRAINT_UNIQUE' && /outreach_messages\.lead_id/.test(String((e as Error).message))) throw new OutreachError('already_drafted')
    throw e
  }
  return id
}

// The words of a first message to a lead that passed its checks, by email or for LinkedIn (#2591): one composer, one offer rule.
function composeLeadCopy(db: Database.Database, tenantId: string, lead: Lead & { company_domain: string | null; source_kind: string | null }, businessName: string): { subject: string; body: string } {
  // What this lead's play sells (lib/scan/play-offer-text.ts draftOffer): the offer reviewed for the play, else the one
  // it was created with, else the tenant's own context: the Memory positioning or, after onboarding only, the profile
  // offer (users.sells), so nobody needs a second hidden form to explain their offer. No default offer is fabricated,
  // a website alone is not an offer, and another tenant's context is never used. A contested play (offer_conflict) gets
  // no draft until the tenant chooses.
  let play: ReturnType<typeof playOfferRow>, tenant: ReturnType<typeof readTenantOffer>
  try { play = playOfferRow(db, tenantId, lead.id); tenant = readTenantOffer(db, tenantId) } catch { throw new OutreachError('offer_unreadable') } // nothing drafted
  const r = firstTouchOffer(play, tenant)
  if (r.refuse) throw new OutreachError(r.refuse)
  const positioning = r.offer ?? ''
  // A discovery lead is held by the research verdict's rule. It is refused only when the rule holds it both as its card and the
  // counts read it (its own search's offer, seller and request) and with the offer this draft states (which may come from the
  // workspace's Memory): a lead the card shows Ready is never refused here, and an offer kept only in Memory still counts.
  const graded = lead.source_kind === 'discover' ? { ...lead, qualification: qualificationsFor(db, tenantId, [lead.id]).get(lead.id) ?? null } : null
  const publicBody = graded
    ? discoverPublicBodyHeld(graded, play ?? {}) && discoverPublicBodyHeld(graded, { query: play?.query, offer: positioning })
    : isPublicSectorBody({ company: lead.company, domain: lead.company_domain, offer: positioning }).nonBuyer
  if (publicBody) throw new OutreachError('public_sector_non_buyer')
  try {
    return composeDraftCopy({ ...lead, ...fitSentence(db, tenantId, lead.id, lead.company_domain) }, businessName, r.pitch ?? '')
  } catch (error) {
    if (error instanceof DraftCopyError) throw new OutreachError(error.code)
    throw error
  }
}

interface Msg { id: string; tenant_id: string; lead_id: string; to_email: string; subject: string; body: string; status: string; approved_hash: string | null; attempts: number; claimed_at: number | null; sent_at: number | null; error: string | null; created_at: number; test: number; words_rev: number; sent_manually_at: number | null }
const getMsg = (db: Database.Database, tenantId: string, id: string) =>
  db.prepare('SELECT * FROM outreach_messages WHERE id = ? AND tenant_id = ?').get(id, tenantId) as Msg | undefined

// The editor saw a particular set of words and approval state. Hold the
// write lock from that check through the edit (including sequence steps) or
// approval. An older client can only act on an untouched, unapproved draft.
export function changeReviewedDraft(db: Database.Database, tenantId: string, id: string, revision: unknown,
  status: unknown, change: () => void): void {
  db.transaction(() => {
    const current = getMsg(db, tenantId, id)
    if (!current) throw new OutreachError('not_found')
    const expected = revision === undefined ? 0 : revision
    if (!Number.isSafeInteger(expected) || current.words_rev !== expected ||
        (status !== 'approved' && status !== 'draft') || current.status !== status ||
        (revision === undefined && status !== 'draft')) throw new OutreachError('draft_changed')
    change()
  }).immediate()
}

// #1711. Undo can withdraw a single, unsent manual approval. It cannot
// recall a send, mutate the text, or break a sequence or queued delivery.
// The projection and the conditional update share this exact eligibility rule.
const CAN_UNDO = `status = 'approved' AND claimed_at IS NULL AND sent_at IS NULL
  AND sent_manually_at IS NULL AND hold_reason IS NULL AND hold_until IS NULL
  AND NOT EXISTS (SELECT 1 FROM sequences s WHERE s.tenant_id = outreach_messages.tenant_id AND s.message_id = outreach_messages.id)
  AND NOT EXISTS (SELECT 1 FROM autopilot_work w WHERE w.tenant_id = outreach_messages.tenant_id AND w.message_id = outreach_messages.id)`

export function undoDraftApproval(db: Database.Database, tenantId: string, id: string, revision: number): boolean {
  if (!Number.isSafeInteger(revision) || revision < 0) return false
  // Bumping the version also invalidates old copy-out receipts and stale Undo
  // clicks if someone approves these same words again.
  const undone = db.prepare(`UPDATE outreach_messages SET status = 'draft', approved_hash = NULL, words_rev = words_rev + 1
    WHERE tenant_id = ? AND id = ? AND words_rev = ? AND ${CAN_UNDO}`).run(tenantId, id, revision).changes === 1
  if (undone) clearSignalContext(db, tenantId, id)
  return undone
}

// #1711: the list is the newest 200, so a link that names one email, one lead or one search used to lose an older
// draft once 200 newer messages existed. A caller can now name what its link points at; those rows (this workspace's
// only, at most 200 more) join the list. A search counts only when it is this workspace's own search.
export interface ListWant { messageId?: string; leadId?: string; jobId?: string }
type ListRow = { approval_revision: number; id: string; lead_id: string; to_email: string; subject: string; body: string; status: string; error: string | null; created_at: number; sent_at: number | null; test: number }
const LIST_COLS = 'id, lead_id, to_email, subject, body, status, error, created_at, sent_at, test, words_rev AS approval_revision'

export function listMessages(db: Database.Database, tenantId: string, d: Deps = {}, want: ListWant = {}) {
  reapSending(db, d)
  let rows = db.prepare(`SELECT ${LIST_COLS} FROM outreach_messages WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 200`).all(tenantId) as ListRow[]
  const named: string[] = [], args: string[] = []
  if (want.messageId) { named.push('id = ?'); args.push(want.messageId) }
  if (want.leadId) { named.push('lead_id = ?'); args.push(want.leadId) }
  if (want.jobId && tableExists(db, 'leads')) {
    named.push('lead_id IN (SELECT l.id FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.scan_job_id = ? AND j.user_id = ?)')
    args.push(want.jobId, tenantId)
  }
  if (named.length) {
    const listed = new Set(rows.map(r => r.id))
    const older = (db.prepare(`SELECT ${LIST_COLS} FROM outreach_messages WHERE tenant_id = ? AND (${named.join(' OR ')}) ORDER BY created_at DESC LIMIT 200`)
      .all(tenantId, ...args) as ListRow[]).filter(r => !listed.has(r.id))
    if (older.length) rows = [...rows, ...older].sort((x, y) => y.created_at - x.created_at)
  }
  // The draft list carries the evidence basis so the approval UI can label a human
  // confirmation (never presented as dazl's verification) or a withdrawn one.
  const sender = getSettings(db, tenantId)
  const revision = rows.some(r => r.status === 'approved') && tableExists(db, 'sequences') && tableExists(db, 'autopilot_work')
    ? db.prepare(`SELECT words_rev FROM outreach_messages WHERE tenant_id = ? AND id = ? AND words_rev = ? AND ${CAN_UNDO}`).pluck() : null
  return rows.map(r => {
    const evidence_state = leadEvidenceState(db, tenantId, r.lead_id)
    const currentness_held = !testFixtureSend(db, tenantId, r) && currentnessHeld(db, tenantId, r.lead_id)
    const approval_revision = r.status === 'approved' ? revision?.get(tenantId, r.id, r.approval_revision) ?? null : null
    // Show the same reason as the approval check, even for an already-saved
    // draft whose contact or evidence has changed. The write rechecks it all.
    const approval_hold = r.status !== 'draft' || currentness_held || evidence_state === 'unverified' ? null
      : !recipientAllowed(db, tenantId, r.to_email) ? recipientRefusalCode(tenantId, r.to_email)
        : approveBlockReason(db, tenantId, r.id, { copyOut: true })
    return { ...r, error: displayStopReason(r.error), send_footer: sendFooter(r.body, sender), evidence_state, currentness_held,
      // From the same SELECT as the words. The copy-out projection may
      // re-read a newer revision after awaiting the account settings.
      draft_revision: r.approval_revision, approval_revision, approval_hold, provenance: messageProvenance(db, tenantId, r.lead_id, r.to_email) }
  })
}

const cleanLine = (s: string) => s.replace(/[\r\n\u0000]+/g, ' ').trim()

// Editing anything after approval drops the approval: what was approved is what is sent.
export function editDraft(db: Database.Database, tenantId: string, id: string, edit: { subject: string; body: string }): void {
  const m = getMsg(db, tenantId, id)
  if (!m) throw new OutreachError('not_found')
  if (m.status !== 'draft' && m.status !== 'approved') throw new OutreachError('not_editable')
  const subject = cleanLine(edit.subject)
  const body = edit.body.replace(/\u0000/g, '').trim()
  if (subject.length < 1 || subject.length > 150) throw new OutreachError('bad_subject')
  if (body.length < 20 || body.length > 3000) throw new OutreachError('bad_body')
  if (hasDraftPlaceholder(subject, body)) throw new OutreachError('placeholder')
  db.prepare("UPDATE outreach_messages SET subject = ?, body = ?, words_rev = words_rev + 1, status = 'draft', approved_hash = NULL, error = NULL WHERE id = ? AND tenant_id = ? AND status IN ('draft','approved')").run(subject, body, id, tenantId)
  clearSignalContext(db, tenantId, id)
  if (tableExists(db, 'sequences')) {
    const seq = db.prepare('SELECT id FROM sequences WHERE tenant_id = ? AND message_id = ?').get(tenantId,id) as { id: string } | undefined
    if (seq) {
      db.prepare("UPDATE sequences SET status = 'draft' WHERE id = ? AND tenant_id = ? AND status IN ('draft','approved')").run(seq.id,tenantId)
      db.prepare("UPDATE sequence_steps SET approved_hash = NULL, status = 'draft' WHERE sequence_id = ? AND tenant_id = ? AND status IN ('draft','approved')").run(seq.id,tenantId)
      db.prepare('UPDATE sequence_steps SET subject = ?, body = ? WHERE sequence_id = ? AND tenant_id = ? AND step = 1').run(subject,body,seq.id,tenantId)
    }
  }
}

export function skip(db: Database.Database, tenantId: string, id: string): void {
  const r = db.prepare("UPDATE outreach_messages SET status = 'skipped', approved_hash = NULL WHERE id = ? AND tenant_id = ? AND status IN ('draft','approved')").run(id, tenantId)
  if (r.changes !== 1) throw new OutreachError(getMsg(db, tenantId, id) ? 'not_skippable' : 'not_found')
}

// A mailbox an approved email can go out from now: an active Gmail connection, or the tenant's own SMTP mailbox. The error
// code keeps its name (gmail_not_connected) for every caller and page that already reads it; it means no mailbox.
const mailboxReady = (m: SendingMailbox | null): boolean => m?.kind === 'smtp' || m?.status === 'active'

// Every check approve makes before its write transaction, in the same order. Throws OutreachError on the first refusal.
// copyOut (Refs #2198): the person will send this email themselves from their own email app, so approval does not need a
// connected mailbox. Every other check, the sender details included (the footer and unsubscribe line go into the copied
// email), still runs.
function approveChecks(db: Database.Database, tenantId: string, id: string, sequenceSet: boolean, skipAccount = false, copyOut = false) {
  if (!sequenceSet && tableExists(db, 'sequences') && db.prepare("SELECT 1 FROM sequences WHERE tenant_id = ? AND message_id = ? AND status NOT IN ('stopped','done')").get(tenantId, id)) throw new OutreachError('approve_sequence_set')
  const m = getMsg(db, tenantId, id)
  if (!m) throw new OutreachError('not_found')
  if (m.status !== 'draft') throw new OutreachError('not_a_draft')
  if (hasDraftPlaceholder(m.subject, m.body)) throw new OutreachError('placeholder')
  const excluded = leadExclusionCode(db, tenantId, m.lead_id)
  if (excluded) throw new OutreachError(excluded)
  if (!skipAccount && !getSettings(db, tenantId)) throw new OutreachError('sender_identity_missing')
  if (!skipAccount && !copyOut && !mailboxReady(sendingMailbox(db, tenantId))) throw new OutreachError('gmail_not_connected')
  if (isSuppressed(db, tenantId, m.to_email)) throw new OutreachError('suppressed')
  checkRecipientMailbox(db, tenantId, m)
  if (contactPurposeRestricted(db,tenantId,m.lead_id,m.to_email)) throw new OutreachError('not_sales_contact')

  if (!testFixtureSend(db,tenantId,m) && currentnessHeld(db,tenantId,m.lead_id)) throw new OutreachError('lead_currentness_unconfirmed')
  if (!testFixtureSend(db, tenantId, m) && !leadEvidenceEligible(db, tenantId, m.lead_id)) throw new OutreachError('lead_evidence_withdrawn')
  const held = testFixtureSend(db, tenantId, m) ? null : discoverDraftHold(db, tenantId, m.lead_id)
  if (held) throw new OutreachError(held)
  return m
}

// Read-only: why approve would refuse this message right now (its error code), or null. The same approveChecks plus the
// identity hold approve re-reads under its write lock. skipAccount leaves out only the account-wide checks (sender details,
// Gmail) so a view can tell "fix your setup" apart from a hold on the lead itself; approve never skips them.
export function approveBlockReason(db: Database.Database, tenantId: string, id: string, o: { skipAccount?: boolean; copyOut?: boolean } = {}): string | null {
  try {
    const m = approveChecks(db, tenantId, id, false, !!o.skipAccount, !!o.copyOut)
    if (!testFixtureSend(db, tenantId, m) && domainReviewHeld(db, tenantId, m.lead_id, m.to_email)) return domainHoldCode(db, tenantId, m.lead_id, m.to_email)
    // #855, last: every other hold on the draft, its lead or the account is said before the cooldown.
    return testFixtureSend(db, tenantId, m) ? null : crossPlayCooldown(db, tenantId, m.to_email, m.lead_id)
  } catch (e) { if (e instanceof OutreachError) return e.code; throw e }
}

export function approve(db: Database.Database, tenantId: string, id: string, sequenceSet = false, o: { copyOut?: boolean } = {}): void {
  const m = approveChecks(db, tenantId, id, sequenceSet, false, !!o.copyOut)
  // #855: another play may have contacted this recipient or company after this draft was made. Read here, and again under the write
  // lock below after every other hold (a website review hold is left to that read, so it is said first).
  if (!testFixtureSend(db, tenantId, m) && !domainReviewHeld(db, tenantId, m.lead_id, m.to_email)) requirePlayCooldownClear(db, tenantId, m.to_email, m.lead_id)
  db.transaction(() => {
    const excluded = leadExclusionCode(db, tenantId, m.lead_id)
    if (excluded) throw new OutreachError(excluded)
    checkRecipientMailbox(db, tenantId, m)
    if (!testFixtureSend(db,tenantId,m) && currentnessHeld(db,tenantId,m.lead_id)) throw new OutreachError('lead_currentness_unconfirmed')
    const held = testFixtureSend(db, tenantId, m) ? null : discoverDraftHold(db, tenantId, m.lead_id)
    if (held) throw new OutreachError(held)
    // Read under the write lock, the same lock the identity review action takes, so a withdraw cannot slip in between this check and the update.
    if (!testFixtureSend(db, tenantId, m) && domainReviewHeld(db, tenantId, m.lead_id, m.to_email)) throw new OutreachError(domainHoldCode(db, tenantId, m.lead_id, m.to_email))
    if (!testFixtureSend(db, tenantId, m)) requirePlayCooldownClear(db, tenantId, m.to_email, m.lead_id) // #855, under the write lock
    snapshotSignalContext(db, tenantId, id)
    db.prepare("UPDATE outreach_messages SET status = 'approved', approved_hash = ? WHERE id = ? AND tenant_id = ? AND status = 'draft'").run(hash(m.to_email, m.subject, m.body), id, tenantId)
  }).immediate()
}

// A claim that never finished may or may not have reached Gmail. It is never resent
// automatically: the user decides (resolveUncertain).
export function reapSending(db: Database.Database, d: Deps = {}): void {
  db.prepare("UPDATE outreach_messages SET status = 'uncertain', error = 'send_interrupted' WHERE status = 'sending' AND claimed_at < ?").run(nowS(d) - SENDING_STALE_S)
}

export function resolveUncertain(db: Database.Database, tenantId: string, id: string, as: 'sent' | 'retry', d: Deps = {}): void {
  const m = getMsg(db, tenantId, id)
  if (!m) throw new OutreachError('not_found')
  if (m.status !== 'uncertain') throw new OutreachError('not_uncertain')
  if (as === 'sent') db.prepare("UPDATE outreach_messages SET status = 'sent', sent_at = ?, error = NULL WHERE id = ? AND status = 'uncertain'").run(nowS(d), id)
  else db.prepare("UPDATE outreach_messages SET status = 'approved', smtp_message_id = NULL, error = NULL WHERE id = ? AND status = 'uncertain'").run(id) // approved_hash is still checked at send; a retry names its own Message-ID
}

export function composeBody(body: string, s: Settings, unsubUrl: string): string {
  // The name once (a draft that already signs with it is not signed twice), and the postal address only when one is saved.
  const text = body.trim(), name = s.sender_name.trim(), address = (s.postal_address ?? '').trim()
  const lines = [...(name && text.split('\n').pop()?.trim() !== name ? [name] : []), ...(address ? [address] : [])]
  return `${text}\n\n${lines.length ? `--\n${lines.join('\n')}\n\n` : ''}If you would rather not get emails like this, unsubscribe here: ${unsubUrl}\n`
}

// What the send path appends after the saved words (same composeBody): name, mailing address, unsubscribe line.
// The per-message link is minted at send, so the preview names it instead of showing a fake URL.
export function sendFooter(body: string, s: Settings | undefined): string | null {
  if (!s) return null
  return composeBody(body, s, '[your unsubscribe link, added when sent]').slice(body.trim().length).trim()
}

// #1618: every send and in-flight claim of the account since midnight in the account's own zone (#2054), and the
// cap a person's own sends are held to. These read the raw store synchronously, so the zone is an argument: an
// async caller resolves it with readAccountZone (lib/account-zone.ts) and passes it in; without one the count
// runs on the UTC day.
export const sentToday = (db: Database.Database, tenantId: string, now: number, zone?: string | null): number => accountSendCount(db, tenantId, now, sendDayStart(now, zone))
export const sendCapToday = (db: Database.Database, tenantId: string, now = Math.floor(Date.now() / 1000), zone?: string | null) => ({ cap: manualSendCap(db, tenantId, now), sent_today: sentToday(db, tenantId, now, zone) })

export function sentLast24h(db: Database.Database, tenantId: string, d: Deps = {}): number {
  return (db.prepare("SELECT count(*) AS n FROM outreach_messages WHERE tenant_id = ? AND status IN ('sent','sending','uncertain') AND claimed_at >= ?").get(tenantId, nowS(d) - 86400) as { n: number }).n
}

// At most once. The claim is a single conditional UPDATE, so two concurrent or repeated
// calls cannot both send. Suppression, approval hash, sender identity, account health and
// the daily cap are all re-checked after the claim and before anything leaves.
export async function sendMessage(db: Database.Database, tenantId: string, id: string, d: Deps = {}): Promise<'sent' | 'uncertain'> {
  reapSending(db, d)
  const pre = getMsg(db, tenantId, id)
  if (!pre) throw new OutreachError('not_found')
  if (pre.status === 'sent') return 'sent' // idempotent retry
  if (d.reviewedWords !== undefined && d.reviewedWords !== pre.words_rev) throw new OutreachError('draft_changed')
  // An automatic sender (autopilot, its drain: the only callers that pass an authority) never sends to a likely email.
  if (d.authorize && likelyRecipient(db, tenantId, pre.lead_id, pre.to_email)) throw new OutreachError(LIKELY_NEEDS_CLICK)
  sendPreChecks(db, tenantId, pre)
  // #855, after every other refusal a send can give. An address that opted out or bounced goes on to the claim, where it
  // is refused for good as before; the other account checks the send makes after its claim are read here first.
  const held = contactHoldForSend(db, tenantId, pre, nowS(d))
  if (held && !isSuppressed(db, tenantId, pre.to_email)) throw new OutreachError(sendAccountReason(db, tenantId, pre, nowS(d)) ?? held)
  return sendClaimed(db, tenantId, id, pre, d)
}

type StoredMsg = NonNullable<ReturnType<typeof getMsg>>
// Every check sendMessage makes before it claims the message, in the same order. Throws OutreachError on the first refusal.
function sendPreChecks(db: Database.Database, tenantId: string, pre: StoredMsg): void {
  if (isInboxFixtureAddress(pre.to_email)) throw new OutreachError('fixture_recipient')
  checkRecipientMailbox(db, tenantId, pre)
  if (contactPurposeRestricted(db,tenantId,pre.lead_id,pre.to_email)) throw new OutreachError('not_sales_contact')

  if (!recipientAllowed(db,tenantId,pre.to_email)) throw new OutreachError(recipientRefusalCode(tenantId, pre.to_email))
  if (leadHeld(db, tenantId, pre.lead_id)) throw new OutreachError(leadHoldCode(db, tenantId, pre.lead_id))
  if (!testFixtureSend(db,tenantId,pre) && currentnessHeld(db,tenantId,pre.lead_id)) throw new OutreachError('lead_currentness_unconfirmed')
  if (!testFixtureSend(db, tenantId, pre) && !leadEvidenceEligible(db, tenantId, pre.lead_id)) throw new OutreachError('lead_evidence_withdrawn')
  const held = testFixtureSend(db, tenantId, pre) ? null : discoverDraftHold(db, tenantId, pre.lead_id)
  if (held) throw new OutreachError(held)
  if (!testFixtureSend(db, tenantId, pre) && domainReviewHeld(db, tenantId, pre.lead_id, pre.to_email)) throw new OutreachError(domainHoldCode(db, tenantId, pre.lead_id, pre.to_email))
  if (anyUncertainSend(db, tenantId)) throw new OutreachError('already_uncertain')
  if (tableExists(db, 'autopilot_settings') && (db.prepare('SELECT paused FROM autopilot_settings WHERE tenant_id = ?').get(tenantId) as { paused: number } | undefined)?.paused) throw new OutreachError('paused')
  // #413: never send on stale safety state - an opt-out that reply_sync has not ingested yet is invisible here.
  if (!testFixtureSend(db, tenantId, pre) && replySafetyStale(db, tenantId, pre.to_email)) throw new OutreachError('reply_sync_stale')
  if (pre.status !== 'approved') throw new OutreachError(pre.status === 'sending' || pre.status === 'uncertain' ? `already_${pre.status}` : 'not_approved')
}

// Read-only: why sendMessage would refuse this approved message right now (its error code), or null. The pre-claim checks
// above plus the account checks it makes after claiming (exact words still approved, sender identity, Gmail connected,
// the shared daily cap). Gmail itself can still fail at send time; this never claims or sends.
export function sendBlockReason(db: Database.Database, tenantId: string, id: string, o: { skipAccount?: boolean; now?: number; zone?: string | null } = {}): string | null {
  const now = o.now ?? Math.floor(Date.now() / 1000)
  const m = getMsg(db, tenantId, id)
  if (!m) return 'not_found'
  try { sendPreChecks(db, tenantId, m) } catch (e) { if (e instanceof OutreachError) return e.code; throw e }
  if (isSuppressed(db, tenantId, m.to_email)) return 'suppressed'
  return sendAccountReason(db, tenantId, m, now, o) ?? contactHoldForSend(db, tenantId, m, now)
}
// The checks a send makes after its claim, read without claiming: the exact words still approved, sender details, a
// mailbox, the day's limit. skipAccount skips only the sender and mailbox checks; the shared daily cap is never skipped.
function sendAccountReason(db: Database.Database, tenantId: string, m: StoredMsg, now: number, o: { skipAccount?: boolean; zone?: string | null } = {}): string | null {
  if (m.approved_hash !== hash(m.to_email, m.subject, m.body)) return 'changed_since_approval'
  if (!o.skipAccount && !getSettings(db, tenantId)) return 'sender_identity_missing'
  if (!o.skipAccount && !sendingMailbox(db, tenantId)) return 'gmail_not_connected'
  if (sentToday(db, tenantId, now, o.zone) + 1 > manualSendCap(db, tenantId, now)) return 'daily_cap'
  return null
}
// #855: another play contacted this recipient or company; this email is not sent or offered for copy-out inside the cooldown, nor
// afterwards on an approval older than that contact. Asked LAST, after every other refusal, so an opt-out, a lead hold
// or a setup problem is always the reason given. Only a message still waiting is asked. Recording a send the person
// already made ("I sent it", by email or WhatsApp) never asks: the contact happened, and an unrecorded one would stay
// approved and go again.
function contactHoldForSend(db: Database.Database, tenantId: string, m: StoredMsg, now: number) {
  return (m.status === 'approved' || m.status === 'sending') && !testFixtureSend(db, tenantId, m) ? otherPlayContactHold(db, tenantId, m, now) : null
}

// ---------- copy-out: the person sends an approved email themselves (Refs #2198) ----------
// With no mailbox connected dazl cannot send, so an approved email can be copied out (or opened in the person's own email
// app), sent by them, and then recorded with "I sent it". dazl sends nothing on this path. Every guard a Send runs before
// it would hand the email over still decides whether the email may be copied out and whether it may be recorded: approval
// and the exact approved words, suppression, contact purpose, the lead holds (grading, exclusions, the ready-needs-a-dated-
// reason rule, evidence, website review), an unresolved send, pause, reply freshness for an address emailed before, a
// conversion, the sender details (the footer goes into the copied email) and the day's limit. A message that starts a
// sequence is not copied out: its later steps send from a mailbox on a timer.
function copyOutChecks(db: Database.Database, tenantId: string, m: StoredMsg, now: number, zone?: string | null, recording = false): string | null {
  try { sendPreChecks(db, tenantId, m) } catch (e) { if (e instanceof OutreachError) return e.code; throw e }
  if (isSuppressed(db, tenantId, m.to_email)) return 'suppressed'
  if (m.approved_hash !== hash(m.to_email, m.subject, m.body)) return 'changed_since_approval'
  if (tableExists(db, 'sequences') && db.prepare("SELECT 1 FROM sequences WHERE tenant_id = ? AND message_id = ? AND status NOT IN ('stopped','done')").get(tenantId, m.id)) return 'copy_out_sequence'
  if (!getSettings(db, tenantId)) return 'sender_identity_missing'
  if (!testFixtureSend(db, tenantId, m) && conversionBlockedNow(db, tenantId, m.to_email)) return 'converted'
  if (sentToday(db, tenantId, now, zone) + 1 > manualSendCap(db, tenantId, now)) return 'daily_cap'
  return recording ? null : contactHoldForSend(db, tenantId, m, now) // #855, last
}

// Read-only: why this message may not be copied out and recorded as sent by the person right now (its code), or null.
export function copyOutBlockReason(db: Database.Database, tenantId: string, id: string, o: { now?: number; zone?: string | null } = {}): string | null {
  const m = getMsg(db, tenantId, id)
  if (!m) return 'not_found'
  return copyOutChecks(db, tenantId, m, o.now ?? Math.floor(Date.now() / 1000), o.zone)
}

// The email exactly as a Send would put it in the body: the approved words, then the sender's name, mailing address and the
// message's own unsubscribe link (the same link a Send adds, so an unsubscribe from it is honoured). words_rev names the
// words copied, so "I sent it" records those words and no later edit. null when there is nothing to copy.
export function copyOutEmail(db: Database.Database, tenantId: string, id: string, d: Deps = {}): { to: string; subject: string; body: string; words_rev: number } | null {
  const m = getMsg(db, tenantId, id)
  const s = getSettings(db, tenantId)
  if (!m || !s) return null
  const unsubUrl = `${baseUrl(d)}/api/unsubscribe?t=${unsubToken(m.id, d.master ?? getMasterKey())}`
  return { to: m.to_email, subject: m.subject, body: composeBody(m.body, s, unsubUrl), words_rev: Number(m.words_rev) }
}

// Why this approved email may not go to this number on WhatsApp (a code), or null (contact depth). The copy-out checks run
// first, on the email itself: an address that opted out covers the person's phone too. Then the number: one the company
// publishes on its own website (lead-phones.ts), not opted out, and not a test message.
export function whatsappBlockReason(db: Database.Database, tenantId: string, m: { lead_id: string; to_email: string; test?: number | null }, e164: string, accountCountry: string | null): string | null {
  if (Number(m.test ?? 0) === 1) return 'fixture_recipient'
  if (isSuppressed(db, tenantId, m.to_email)) return 'suppressed'
  if (!leadPhones(db, tenantId, m.lead_id, accountCountry).some(p => p.e164 === e164)) return 'phone_not_published'
  if (phoneOptedOut(db, tenantId, e164)) return 'phone_opted_out'
  return null
}

// "I sent it": records an approved email the person sent from their own email app. The message becomes 'sent' (so the
// lead's state, the counts and the day's limit see the contact) with sent_manually_at set; gmail_id and smtp_message_id
// stay empty, so reply sync never reads it and no automatic follow-up is built on it. Idempotent: a repeat, or a message
// already sent, records nothing and answers already_sent. wordsRev must name the words that were copied: an edit since
// (which also drops the approval) refuses with changed_since_approval. A draft that was never approved is refused
// (not_approved). The checks and the write are one write transaction, so a withdrawal or an edit cannot land between them.
export async function markSentManually(db: Database.Database, tenantId: string, id: string, o: { wordsRev: number; now?: number; whatsapp?: string }): Promise<'recorded' | 'already_sent'> {
  const pre = getMsg(db, tenantId, id)
  if (!pre) throw new OutreachError('not_found')
  if (pre.status === 'sent') return 'already_sent'
  const now = o.now ?? Math.floor(Date.now() / 1000)
  // #2054: the day's limit is counted in the account's own zone, read on the Db layer before the synchronous transaction
  const zone = await readAccountZone(asDb(db), tenantId)
  const country = o.whatsapp === undefined ? null : (await readAccountMarket(asDb(db), tenantId))?.country ?? null
  return db.transaction((): 'recorded' | 'already_sent' => {
    const m = getMsg(db, tenantId, id)
    if (!m) throw new OutreachError('not_found')
    if (m.status === 'sent') return 'already_sent'
    const why = copyOutChecks(db, tenantId, m, now, zone, true) // #855: a send that already happened is recorded, whatever another play did
    if (why) throw new OutreachError(why)
    if (Number(m.words_rev) !== o.wordsRev) throw new OutreachError('changed_since_approval')
    // Sent on WhatsApp instead (contact depth): only to a number the company publishes on its own website, never to one
    // that opted out, and never for a test message.
    let whatsappTo: string | null = null
    if (o.whatsapp !== undefined) {
      const why2 = whatsappBlockReason(db, tenantId, m, o.whatsapp, country)
      if (why2) throw new OutreachError(why2)
      whatsappTo = o.whatsapp
    }
    const r = db.prepare("UPDATE outreach_messages SET status = 'sent', sent_at = ?, claimed_at = ?, sent_manually_at = ?, whatsapp_to = ?, error = NULL WHERE id = ? AND tenant_id = ? AND status = 'approved' AND approved_hash = ? AND words_rev = ?")
      .run(now, now, now, whatsappTo, id, tenantId, m.approved_hash, o.wordsRev)
    if (r.changes !== 1) throw new OutreachError('not_approved')
    return 'recorded'
  }).immediate()
}

async function sendClaimed(db: Database.Database, tenantId: string, id: string, pre: StoredMsg, d: Deps): Promise<'sent' | 'uncertain'> {
  // The identity check and the claim are one write transaction (the same lock the review action takes), so a withdraw cannot land between them.
  const claim = db.transaction(() => {
    checkRecipientMailbox(db, tenantId, pre)
    if (!testFixtureSend(db, tenantId, pre) && domainReviewHeld(db, tenantId, pre.lead_id, pre.to_email)) throw new OutreachError(domainHoldCode(db, tenantId, pre.lead_id, pre.to_email))
    // #417: a converted recipient fails closed AT THE CLAIM, atomically with it: an activated conversion, or a
    // pending one whose address is already verified (a lost activation drain must never allow a send).
    if (!testFixtureSend(db, tenantId, pre) && conversionBlockedNow(db, tenantId, pre.to_email)) throw new OutreachError('converted')
    // #855: read again with the claim, so two plays' emails to one recipient or company cannot both be claimed. An address that
    // opted out or bounced is claimed and then refused for good just below, as before: that reason is never replaced.
    if (!isSuppressed(db, tenantId, pre.to_email)) { const held = contactHoldForSend(db, tenantId, pre, nowS(d)); if (held) throw new OutreachError(held) }
    // A second tab can edit and reapprove between the initial read and
    // the lock. Claim only the revision which passed the checks.
    const changed = db.prepare("UPDATE outreach_messages SET status = 'sending', attempts = attempts + 1, claimed_at = ?, error = NULL WHERE id = ? AND tenant_id = ? AND status = 'approved' AND words_rev = ?").run(nowS(d), id, tenantId, pre.words_rev)
    if (!changed.changes && getMsg(db, tenantId, id)?.words_rev !== pre.words_rev) throw new OutreachError('draft_changed')
    return changed
  }).immediate()
  if (claim.changes !== 1) throw new OutreachError('already_sending')
  // #405: an accepted launch policy and the tenant switches must still be readable at the handoff: a store that
  // vanishes during the token refresh fails the check there, it is never silently skipped.
  const hadLaunch = tableExists(db, 'autopilot_launch_policy') && !!db.prepare('SELECT 1 FROM autopilot_launch_policy WHERE tenant_id = ?').get(tenantId)
  const hadSettings = tableExists(db, 'autopilot_settings') && !!db.prepare('SELECT 1 FROM autopilot_settings WHERE tenant_id = ?').get(tenantId)
  const release = (code: string): never => {
    // A released message did not leave, so it carries no Message-ID: a retry through another transport starts its own thread.
    db.prepare("UPDATE outreach_messages SET status = 'approved', claimed_at = NULL, smtp_message_id = NULL, error = ? WHERE id = ? AND status = 'sending'").run(code, id)
    throw new OutreachError(code)
  }
  const m = getMsg(db, tenantId, id)!
  if (isSuppressed(db, tenantId, m.to_email)) {
    db.prepare("UPDATE outreach_messages SET status = 'skipped', error = 'suppressed', approved_hash = NULL, claimed_at = NULL WHERE id = ?").run(id)
    throw new OutreachError('suppressed')
  }
  if (m.approved_hash !== hash(m.to_email, m.subject, m.body)) release('changed_since_approval')
  if (tableExists(db, 'sequences')) {
    const seq = db.prepare("SELECT id,status FROM sequences WHERE tenant_id = ? AND message_id = ?").get(tenantId,id) as { id: string; status: string } | undefined
    if (seq && (seq.status !== 'approved' || db.prepare("SELECT 1 FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ? AND (status <> 'approved' OR approved_hash IS NULL)").get(tenantId,seq.id))) release('approve_sequence_set')
    if (seq) {
      const steps = db.prepare('SELECT step,subject,body,approved_hash FROM sequence_steps WHERE tenant_id = ? AND sequence_id = ?').all(tenantId,seq.id) as {step:number;subject:string;body:string;approved_hash:string}[]
      // Production sets are always exactly 3 steps. A shorter set passes only for the
      // test-only fixture on the designated test tenant (exact inbox, allowlisted, test = 1);
      // every hash / changed-since-approval check still applies.
      const shortTestSet = testRecipientApproved(db, tenantId, m.to_email) && m.test === 1
      if ((steps.length !== 3 && !shortTestSet) || steps.length < 2 || steps.some(st => st.approved_hash !== hash(m.to_email,st.subject,st.body)) || !steps.some(st => st.step === 1 && st.subject === m.subject && st.body === m.body)) release('changed_since_approval')
    }
  }
  const settings = getSettings(db, tenantId)
  if (!settings) release('sender_identity_missing')
  // #2122: the mailbox this message goes out from, chosen once here (lib/outreach/mailbox.ts): an active Gmail connection,
  // else the tenant's own SMTP mailbox, else a Gmail connection that needs reconnecting. The handoff re-proves it is still
  // that mailbox after every await.
  const via = sendingMailbox(db, tenantId)
  if (!via) release('gmail_not_connected')
  // Written before anything can leave, so an email whose outcome stays unknown still names the mailbox a reply would go to.
  db.prepare("UPDATE outreach_messages SET sent_from = ? WHERE id = ? AND status = 'sending'").run(via!.email, id)
  // This claim counts itself. #1618: a person's own send is held to the cap for the account's age, counted per
  // account day. #2054: the account's zone is resolved here, on the Db layer - this function is async, so the
  // synchronous count below takes it as an argument (an authorized send never reads it: it keeps the fixed
  // rolling-24h cap).
  // A send an automated caller authorizes (d.authorize: autopilot, the first-touch drain) keeps the fixed rolling-24h cap.
  const zone = d.authorize ? null : await readAccountZone(asDb(db), tenantId)
  if (d.authorize ? accountSendCount(db, tenantId, nowS(d)) > DAILY_CAP : sentToday(db, tenantId, nowS(d), zone) > manualSendCap(db, tenantId, nowS(d))) release('daily_cap')

  // The last checks before the message is handed over, run synchronously after every await of the path (the token refresh
  // for Gmail; the relay's DNS lookup for SMTP). A recheck that cannot run (a read fails) is a refusal, not an unknown
  // outcome: nothing has left yet, the message goes back to approved with that reason and the caller decides (fail closed).
  // senderCheck re-proves the sending identity for the transport in use; authority adds that transport's connection
  // generation to the shared recheck (send-authority.ts).
  const handoffRecheck = (senderCheck: () => void, authority: { sender: string; expectRefreshCt?: string; smtpConnectionId?: string }): void => {
    try {
      senderCheck()
      // #413: safety ingest can also fall behind during the await - release and hold, never send.
      if (!testFixtureSend(db, tenantId, m) && replySafetyStale(db, tenantId, m.to_email, nowS(d), m.id)) release('reply_sync_stale')
      // #417: a conversion proven during the refresh stops the send terminally - never released back to approved,
      // where it could linger past an activation that skips only draft/approved rows.
      if (!testFixtureSend(db,tenantId,m) && conversionBlockedNow(db, tenantId, m.to_email)) {
        db.prepare("UPDATE outreach_messages SET status = 'skipped', error = 'converted', claimed_at = NULL WHERE id = ? AND status = 'sending'").run(id)
        throw new OutreachError('converted')
      }
      if (contactPurposeRestricted(db,tenantId,m.lead_id,m.to_email)) release('not_sales_contact')
      const mailboxHold = dispatchMailboxHold(db, tenantId, m.lead_id, m.to_email)
      if (mailboxHold) release(mailboxHold)
      if (!recipientAllowed(db,tenantId,m.to_email)) release(recipientRefusalCode(tenantId, m.to_email))
      if (leadHeld(db,tenantId,m.lead_id)) release(leadHoldCode(db,tenantId,m.lead_id))
      if (!testFixtureSend(db,tenantId,m) && currentnessHeld(db,tenantId,m.lead_id)) release('lead_currentness_unconfirmed')
      if (!testFixtureSend(db,tenantId,m) && !leadEvidenceEligible(db,tenantId,m.lead_id)) release('lead_evidence_withdrawn')
      { const held = testFixtureSend(db, tenantId, m) ? null : discoverDraftHold(db, tenantId, m.lead_id); if (held) release(held) }
      if (!testFixtureSend(db,tenantId,m) && domainReviewHeld(db,tenantId,m.lead_id,m.to_email)) release(domainHoldCode(db,tenantId,m.lead_id,m.to_email))
      if (isSuppressed(db,tenantId,m.to_email)) release('suppressed')
      { const why = recheckSendAuthority(db, tenantId, { to: m.to_email, now: nowS(d), ...authority }); if (why) release(why) } // the shared recheck (send-authority.ts); the first-touch set above stays
      const final = getMsg(db,tenantId,id)!
      if (final.approved_hash !== hash(final.to_email,final.subject,final.body) || final.body !== m.body || final.subject !== m.subject || final.to_email !== m.to_email) release('changed_since_approval')
      if (tableExists(db,'sequences')) {
        const set = db.prepare('SELECT status FROM sequences WHERE tenant_id = ? AND message_id = ?').get(tenantId,id) as {status:string} | undefined
        if (set && set.status !== 'approved') release('approve_sequence_set')
      }
      if (hadSettings && !tableExists(db,'autopilot_settings')) release('stop_check_unavailable')
      if (tableExists(db,'autopilot_settings') && (db.prepare('SELECT paused FROM autopilot_settings WHERE tenant_id = ?').get(tenantId) as {paused:number}|undefined)?.paused) release('paused')
      if (d.authorize) {
        // The caller's own final check is separate from the service's reads above: when it cannot answer the refusal
        // keeps the service's name for an unreadable caller authority.
        let why: string | null
        try { why = d.authorize() } catch (e) { captureError(e, { source: 'worker', where: 'outreach:send:recheck', tenantId }); release('authority_unreadable') }
        if (why!) release(why!)
      }
      // An off-app send can be recorded while this claim is waiting on the provider.
      const cooldown = contactHoldForSend(db, tenantId, final, nowS(d))
      if (cooldown) release(cooldown)
    } catch (e) {
      if (e instanceof OutreachError) throw e
      captureError(e, { source: 'worker', where: 'outreach:send:recheck', tenantId })
      release(hadLaunch ? 'stop_check_unavailable' : 'authority_unreadable')
    }
  }
  // The message may have gone out (a network error, a timeout, a 5xx, a dropped relay connection). Never retried blindly:
  // the person decides (resolveUncertain), and autopilot pauses.
  const uncertain = (): 'uncertain' => {
    db.prepare("UPDATE outreach_messages SET status = 'uncertain', error = 'send_outcome_unknown' WHERE id = ? AND status = 'sending'").run(id)
    if (tableExists(db,'autopilot_settings')) db.prepare("UPDATE autopilot_settings SET paused = 1, pause_reason = 'uncertain_send' WHERE tenant_id = ?").run(tenantId)
    return 'uncertain'
  }
  const unsubscribeUrl = (master: Buffer) => `${baseUrl(d)}/api/unsubscribe?t=${unsubToken(id, master)}`

  if (via!.kind === 'smtp') {
    // #2122: the tenant's own mailbox over SMTP (app password). From and the envelope sender are that mailbox's address;
    // the Message-ID is dazl's own, recorded on the row so a later message can thread under it (In-Reply-To, References).
    const smtp = via!
    const senderCheck = () => {
      const why = smtpSenderStillCurrent(db, tenantId, smtp)
      if (why) release(why)
      if (d.expectSender !== undefined && d.expectSender.toLowerCase() !== smtp.email.toLowerCase()) release('sender_changed')
      // The first email of an approved set leaves only while this mailbox was read recently, as at approval: the set's
      // follow-ups go out on the strength of replies being read.
      if (tableExists(db, 'sequences') && db.prepare("SELECT 1 FROM sequences WHERE tenant_id = ? AND message_id = ? AND status = 'approved'").get(tenantId, id)) {
        const wait = smtpFollowupWait(db, tenantId, smtp.email, nowS(d))
        if (wait) release(wait)
      }
    }
    const master = d.master ?? getMasterKey()
    const unsubUrl = unsubscribeUrl(master)
    let creds: ReturnType<typeof smtpCredentials>
    try { creds = smtpCredentials(db, tenantId, smtp.connectionId, master) } catch (e) {
      captureError(e, { source: 'worker', where: 'outreach:send:smtp_credentials', tenantId })
      return release('smtp_unavailable')
    }
    if (!creds) return release('connection_replaced')
    const messageId = `dazl.${id}@${smtp.email.split('@')[1]}`
    const raw = Buffer.from(buildMime({
      fromName: settings!.sender_name, fromEmail: smtp.email, to: m.to_email, subject: m.subject,
      body: composeBody(m.body, settings!, unsubUrl), messageId, unsubscribeUrl: unsubUrl, date: new Date(nowS(d) * 1000),
    }), 'utf8')
    // Recorded before the handoff, so an attempt whose outcome is never learned (an interrupted worker included) still names
    // the Message-ID its follow-ups would thread under if the person confirms it was delivered.
    db.prepare("UPDATE outreach_messages SET smtp_message_id = ? WHERE id = ? AND status = 'sending'").run(messageId, id)
    try {
      await sendSmtpMessage(creds, { envelope: { from: smtp.email, to: m.to_email }, raw }, {
        ...d.smtp,
        assertAuthorized: () => handoffRecheck(senderCheck, { sender: smtp.email, smtpConnectionId: smtp.connectionId }),
      })
    } catch (e) {
      if (e instanceof OutreachError) throw e // a refusal at the handoff: already released (or stopped), nothing left
      if (e instanceof SmtpDeliveryError && e.outcome === 'sign_in') return release('smtp_sign_in_failed')
      if (e instanceof SmtpDeliveryError && e.outcome === 'not_sent') return release('smtp_rejected')
      if (e instanceof SmtpDeliveryError && e.outcome === 'unreachable') return release('smtp_unavailable')
      return uncertain()
    }
    if (m.test) console.log('outreach TEST MODE send', id, m.to_email)
    db.prepare("UPDATE outreach_messages SET status = 'sent', sent_at = ?, smtp_message_id = ?, error = NULL WHERE id = ? AND status = 'sending'").run(nowS(d), messageId, id)
    return 'sent'
  }

  const acct = { email: via!.email }
  let token: string
  let tokenGen: string
  try {
    { const b = await getAccessTokenBound(db, tenantId, d); token = b.token; tokenGen = b.refreshCt }
  } catch (e) {
    return release(e instanceof GmailError && e.kind === 'reconnect' ? 'gmail_reconnect_needed' : isConnectionReplaced(e, db, tenantId) ? 'connection_replaced' : 'gmail_unavailable')
  }

  const unsubUrl = unsubscribeUrl(d.master ?? getMasterKey())
  const raw = toBase64Url(buildMime({
    fromName: settings!.sender_name, fromEmail: acct.email, to: m.to_email, subject: m.subject,
    body: composeBody(m.body, settings!, unsubUrl), messageId: `dazl.${id}@${acct.email.split('@')[1]}`, unsubscribeUrl: unsubUrl, date: new Date(nowS(d) * 1000),
  }))
  // A refresh can outlive the connection that started it. Keep the final checks outside the transport's
  // error handler so a known refusal never becomes an uncertain send.
  handoffRecheck(() => {
    const sender = db.prepare('SELECT email FROM gmail_accounts WHERE tenant_id = ?').get(tenantId) as { email: string } | undefined
    if (!sender || sender.email.toLowerCase() !== acct.email.toLowerCase() || (d.expectSender !== undefined && d.expectSender.toLowerCase() !== sender.email.toLowerCase())) release('sender_changed')
  }, { sender: acct.email, expectRefreshCt: tokenGen })
  try {
    const out = confirmedSendResult(await (d.sendFn ?? gmailSend)(token, raw, d.fetchImpl))
    if (m.test) console.log('outreach TEST MODE send', id, m.to_email)
    db.prepare("UPDATE outreach_messages SET status = 'sent', sent_at = ?, gmail_id = ?, thread_id = ?, error = NULL WHERE id = ? AND status = 'sending'").run(nowS(d), out.id, (out as { threadId?: string }).threadId ?? null, id)
    return 'sent'
  } catch (e) {
    if (e instanceof GmailSendError) {
      // Gmail refused before accepting the message: safe to put back.
      if (e.status === 401 || e.status === 403) {
        return release(markNeedsReconnectBound(db, tenantId, tokenGen) ? 'gmail_reconnect_needed' : 'connection_replaced')
      }
      if (e.status === 400 || e.status === 404) return release('gmail_rejected')
      if (e.status === 429) return release('gmail_rate_limited')
    }
    // Network error, timeout or 5xx: the message may have gone out. Do not retry blindly.
    return uncertain()
  }
}
