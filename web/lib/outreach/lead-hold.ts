// The one place that says why a lead is held (or ready) the way Home's "Ready leads" tile and the Leads page do: the hold fields
// exactly as GET /api/leads computes them for this lead (gate verdict, time-window and currentness holds, timing-adjusted intent,
// its enrichments), then lib/journey.ts heldReason. Relative imports only, so scripts (web/scripts/matrix-local.mts) can use it.
import type Database from 'better-sqlite3'
import { requestedEventMissing } from '../discover/requested-event.ts'
import { discoverPublicBodyHeld } from '../discover/card.ts'
import { currentnessHeld, currentnessHeldFromRow, leadEventMissing, leadWindowHeld, qualificationsFor, windowHeld } from './currentness.ts'
import { requiredGateHeld, requiredGatesForRows, SALES_GATE_HELD } from '../scan/held-state.ts'
import { eventDayVerified, surfaceStoredIntent, TIMING_REQUESTED } from '../scan/scoreboard.ts'
import { jobWindowDays } from '../scan/window.ts'
import { heldReason, legacyReadyEmails, publishedMailboxDecision, readLeadWebsite, type LegacyEmailLead, type PreviewLead } from '../journey.ts'
import { checkedMailboxesForLeads } from '../people/email-pattern.ts'
import { isUnconfirmedTimingResearch } from '../lead-state.ts'
import { discoverRecipientRefusal, discoverRecipientRefusals, recipientAllowed, suppressedRecipients } from './service.ts'
import { sqliteDb } from '../db/client.ts'
import { latestLeadSourceReviews } from '../db/lead-source-reviews.ts'
import { leadContactContexts, restrictedContactFromRows } from './contact-purpose-db.ts'
import type { ContactContext } from './contact-context.ts'
import { captureError } from '../ops/errors.ts'
import { tableExists } from './send-budget.ts'
import { timingProofGap, timingProofGapsDb } from '../scan/timing-proof.ts'
import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
import { enrichmentsForLeads, type Enrichment } from '../connectors/store.ts'

export interface TimingOpts { windowDays: number | null; timingRequired: boolean }
export const timingOptsFor = (job: Parameters<typeof jobWindowDays>[0]): TimingOpts => {
  const windowDays = jobWindowDays(job)
  return { windowDays, timingRequired: windowDays != null || TIMING_REQUESTED.test(job.query ?? '') }
}

type MailboxState = { email: string | null; refused: boolean; alternate?: string; unreadable?: true; website: ReturnType<typeof readLeadWebsite> }

// Candidate checks are mailbox facts only. They do not become published contacts.
export function legacyMailboxStates(
  db: Database.Database, tenantId: string, leads: readonly LegacyEmailLead[],
  enrichments: Record<string, PreviewLead['enrichments']>,
): Map<string, MailboxState> {
  const legacy = leads.filter(lead => lead.source_kind !== 'discover')
  if (!legacy.length) return new Map()

  const candidates = checkedMailboxesForLeads(db, tenantId, legacy.map(lead => lead.id))
  const checks: Record<string, NonNullable<PreviewLead['enrichments']>> = {}
  for (const row of candidates) {
    const verdict = row.verification === 'undeliverable' ? 'rejected' : 'accepted'
    ;(checks[row.lead_id] ??= []).push({ connector: 'mailbox-check', kind: 'deliverability',
      value: `${row.address}|${verdict}`, label: null, source_url: '', retrieved_at: row.checked_at })
  }
  const prepared = legacy.map(lead => {
    const facts = enrichments[lead.id] ?? []
    const website = readLeadWebsite({ ...lead, enrichments: facts })
    const withEvidence = { ...lead, enrichments: [...facts, ...(checks[lead.id] ?? [])] }
    const addresses = legacyReadyEmails(withEvidence, website.identity()).filter(address => recipientAllowed(db, tenantId, address))
    return { lead: withEvidence, addresses, website }
  })
  const addresses = [...new Set(prepared.flatMap(row => row.addresses))]
  const directIds = prepared.filter(({ lead, addresses }) => addresses.includes(lead.contact?.trim().toLowerCase() ?? '')).map(({ lead }) => lead.id)
  let blocked: Set<string>
  let contexts: Map<string, ContactContext | null>
  try {
    blocked = suppressedRecipients(db, tenantId, addresses)
    contexts = leadContactContexts(db, tenantId, directIds)
  } catch (error) {
    captureError(error, { source: 'route', where: 'legacyMailboxStates' })
    return new Map(prepared.map(({ lead, addresses, website }) => [lead.id, {
      email: null, refused: publishedMailboxDecision(lead).refused, ...(addresses.length ? { unreadable: true } : {}), website,
    }]))
  }
  return new Map(prepared.map(({ lead, addresses, website }) => {
    const email = addresses.find(address => !blocked.has(address) && !restrictedContactFromRows(lead, address,
      () => contexts.get(lead.id) ?? null, () => lead.enrichments.filter(r => r.connector === 'sitecrawl' && r.kind === 'email'))) ?? null
    const { refused, alternate } = publishedMailboxDecision(lead)
    return [lead.id, { email, refused: !email && refused, ...(alternate ? { alternate } : {}), website }]
  }))
}

// null = ready; otherwise the first failing check's own words.
export function leadHoldReason(db: Database.Database, tenantId: string, lead: Record<string, unknown> & { id: string }, enrichments: unknown[], timing: TimingOpts, at: Date, icp?: string | null): string | null {
  const surfaced = surfaceStoredIntent(lead as never, timing)
  const recipientRefused = lead.source_kind === 'discover' ? discoverRecipientRefusal(db, tenantId, lead.id) : null
  const row = { ...lead, recipient_refused: recipientRefused, stored_intent: lead.intent ?? null, ...surfaced, enrichments, day_verified: eventDayVerified(lead as never, { now: at }),   // #1176: a proven day counts
    window_held: leadWindowHeld(db, tenantId, lead.id, at), event_missing: leadEventMissing(db, tenantId, lead.id), currentness_held: currentnessHeld(db, tenantId, lead.id, at), gate_held: requiredGateHeld(db, tenantId, lead.id) !== null }
  const preview = row as unknown as PreviewLead
  const mailbox = legacyMailboxStates(db, tenantId, [{ ...preview, icp }], { [lead.id]: preview.enrichments }).get(lead.id)
  if (mailbox) {
    preview.work_email_ready = !!mailbox.email
    preview.email_cannot_receive_mail = mailbox.refused
    if (mailbox.unreadable) preview.recipient_refused = 'unreadable'
  }
  return reasonForPreview(preview, surfaced.timing, mailbox?.website)
}

function reasonForPreview(preview: PreviewLead, timing: 'proof_backed' | 'unconfirmed', website?: MailboxState['website']): string | null {
  return heldReason(preview, website) ?? (isUnconfirmedTimingResearch({ ...preview, timing }) ? 'event timing unknown' : null)
}

// #1181 Home selects a bounded page across scans. The raw row carries the
// fields used by the currentness and gate readers. Store-only proof and
// recipient decisions still use their own tenant- and job-scoped readers.
export type HomeLead = PreviewLead & {
  scan_job_id: string; name: string | null; source_kind: string | null; timing_note: string | null
  query: string | null; offer: string | null; seller: string | null; icp: string | null; run_budget: string | null; human_confirmed_at: number | null
  human_confirmed_from: string | null; confidence: number | null; enrichments: Enrichment[]
}

export async function homeHoldBatch(db: Database.Database, tenant: string, ids: string[], at: Date) {
  const store = sqliteDb(db)
  const leads = await store.all<HomeLead>(`SELECT l.id, l.scan_job_id, l.name, l.company, l.company_domain, l.contact, l.signal, l.source_url,
    l.evidence_excerpt, l.event_date, l.event_date_proof, l.event_date_proof_note, l.signal_kind, l.date_status, l.confidence,
    l.review_reason, l.human_confirmed_at, l.human_confirmed_from, l.source_kind, l.quarantined_at, l.timing_note,
    l.fit, l.intent, l.action, l.why, l.signals, l.icp_match, j.query, j.offer, j.seller, j.icp, j.run_budget
    FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
    WHERE j.user_id = ? AND l.id IN (${ids.map(() => '?').join(',')})`, [tenant, ...ids])
  const byId = new Map(leads.map(l => [l.id, l]))
  const facts = enrichmentsForLeads(db, tenant, [...byId.keys()])
  for (const lead of leads) lead.enrichments = facts[lead.id] ?? []
  const discover = leads.filter(l => l.source_kind === 'discover')
  const jobs = (rows: HomeLead[]) => [...new Set(rows.map(l => l.scan_job_id))]
  const refusals = discoverRecipientRefusals(db, tenant, discover, facts)
  const grades = qualificationsFor(db, tenant, discover.map(l => l.id))
  const mailboxes = legacyMailboxStates(db, tenant, leads, facts)
  let gates: Set<string>
  try { gates = requiredGatesForRows(db, tenant, leads, facts) }
  catch { gates = new Set(leads.filter(l => requiredGateHeld(db, tenant, l.id) !== null).map(l => l.id)) }
  const machine = leads.filter(l => l.source_kind !== 'discover' &&
    (hasCompanyFirstBudget(l.run_budget) || (l.human_confirmed_at === null && l.confidence !== null)))
  const gaps = await timingProofGapsDb(store, tenant, jobs(machine), machine.map(l => l.id), at).catch(() => null)
  // A missing review table is an older store. An unreadable one withholds
  // addresses, just as the single-contact detail reader does.
  let reviews: Awaited<ReturnType<typeof latestLeadSourceReviews>> | null = new Map()
  try {
    if (tableExists(db, 'source_reviews')) reviews = await latestLeadSourceReviews(store, tenant, jobs(leads), ids)
  } catch { reviews = null }
  const timing = new Map<string, TimingOpts>()
  // Only judge rows actually visited. A ready company skips later occurrences;
  // another held lead of that company may still improve a previous verdict.
  const why = (l: HomeLead) => {
    const job = l.scan_job_id
    if (!timing.has(job)) timing.set(job, timingOptsFor(l))
    const gate = gates.has(l.id)
    const current = currentnessHeldFromRow({ ...l, qualification: grades.get(l.id) ?? null }, at, () => gate,
      () => gaps ? gaps.get(l.id) !== null : timingProofGap(db, tenant, l.id, at) !== null)
    // listLeads overlays failed markers for display. The gate and currentness
    // readers above take their evidence from the unmodified stored row.
    const overlay = l.review_reason === null && l.enrichments.some(e => e.connector === 'scan:gate' && e.kind === 'gate_failed')
    const surfaced = surfaceStoredIntent(l, timing.get(job))
    const mailbox = mailboxes.get(l.id)
    return reasonForPreview({
      ...l, ...surfaced, ...(overlay ? { review_reason: SALES_GATE_HELD, confidence: null } : {}),
      recipient_refused: mailbox?.unreadable ? 'unreadable' : refusals.get(l.id) ?? null, stored_intent: l.intent ?? null,
      day_verified: eventDayVerified(l, { now: at }), window_held: windowHeld(l, at), event_missing: requestedEventMissing(l),
      public_body_held: discoverPublicBodyHeld({ ...l, qualification: grades.get(l.id) ?? null }, l),
      currentness_held: current, gate_held: gate, email_cannot_receive_mail: mailbox?.refused,
      work_email_ready: mailbox ? !!mailbox.email : undefined,
    } as PreviewLead, surfaced.timing, mailbox?.website)
  }
  return { byId, why, reviews, mailboxes }
}
