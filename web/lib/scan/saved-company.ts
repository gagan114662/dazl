import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
import { enrichmentsForLeadsDb } from '../connectors/store.ts'
import type { Db } from '../db/client.ts'
import { discoverDateHold, discoverProofHold, discoverSite } from '../discover/card.ts'
import { publicSourceUrl } from '../outreach/provenance.ts'
import { buyerRolesOf, leadPerson } from '../people/lead-person.ts'
import { windowHeld } from '../outreach/currentness.ts'
import { heldState, uncheckableCause } from '../lead-state.ts'
import { companyFirstResults } from './company-first-results.ts'
import { requiredGateHeldForJob, SALES_GATE_HELD } from './held-state.ts'
import { identityOf, type CardLead } from './opportunity.ts'
import { requestedEventMissing } from '../discover/requested-event.ts'
import { heldCandidateReasonText, timingHeadline } from './leads-view.ts'
import { eventDayVerified, timingUnconfirmedReason, TIMING_REQUESTED } from './scoreboard.ts'
import { jobWindowDays } from './window.ts'

interface SavedLead extends Omit<CardLead, 'source_url'> {
  id: string
  job_id: string
  company: string
  company_domain: string
  created_at: number
  dedup_key: string | null
  signal: string
  source_url: string | null
  contact: string | null
  review_reason: string | null
  icp: string | null
  run_budget: string | null
  human_confirmed_from: string | null
  human_confirmed_at: number | null
  source_kind: string | null
  signal_kind: string | null
  event_date: string | null
  event_date_proof: string | null
  timing_note: string | null
  query: string | null
}

export async function readSavedCompany(db: Db, tenantId: string, domain: string) {
  const host = discoverSite(domain)
  if (!host) return []
  const rows = await db.all<SavedLead>(`
    SELECT l.id, j.id AS job_id, l.company, l.company_domain, l.created_at, l.dedup_key, l.signal, l.source_url, l.contact, l.review_reason, l.human_confirmed_from,
      l.source_kind, l.signal_kind, l.event_date, l.event_date_proof, l.timing_note, l.intent, l.human_confirmed_at,
      l.fit, l.evidence_excerpt, l.date_status, l.why, l.icp_match, j.icp, j.query, j.run_budget
    FROM scan_jobs j JOIN leads l ON l.scan_job_id = j.id
    WHERE j.user_id = ? AND lower(trim(l.company_domain)) IN (?, ?)
      AND l.quarantined_at IS NULL AND trim(l.company) <> ''
      AND (l.fit IS NULL OR l.fit > 1)
    ORDER BY l.created_at DESC, l.insert_seq DESC
  `, [tenantId, host, 'www.' + host])
  const companyRows = rows.filter(row => discoverSite(row.company_domain) === host)
  // Use the same visibility verdict as Leads, including for earlier searches of this company.
  const gatedJobs = new Set(companyRows.filter(row => hasCompanyFirstBudget(row.run_budget)).map(row => row.job_id))
  const visibility = new Map<string, ReadonlySet<string> | undefined>()
  for (const jobId of gatedJobs) {
    visibility.set(jobId, (await companyFirstResults(db, tenantId, jobId))?.visibleIds)
  }
  const visibleRows = companyRows.filter(row => !gatedJobs.has(row.job_id) || visibility.get(row.job_id)?.has(row.id))
  const gateHolds = new Map<string, Set<string>>()
  for (const jobId of new Set(visibleRows.map(row => row.job_id))) {
    gateHolds.set(jobId, await requiredGateHeldForJob(db, tenantId, jobId))
  }
  const now = new Date()
  const peopleRows = await enrichmentsForLeadsDb(db, tenantId, visibleRows.map(row => row.id))
  return visibleRows.map(row => {
    const enrichments = peopleRows[row.id] ?? []
    const gate_held = gateHolds.get(row.job_id)?.has(row.id) ?? false
    const window_held = windowHeld(row, now)
    const day_verified = eventDayVerified(row)
    const lead = { ...row, enrichments, gate_held, window_held, day_verified, source_url: row.source_url ?? '' }
    const confirmedHold = uncheckableCause(row.human_confirmed_from) ? row.human_confirmed_from : null
    const windowHold = window_held ? (day_verified ? 'outside_window' : 'outside_window_undated') : null
    let holdReason = confirmedHold ?? windowHold ?? (gate_held ? SALES_GATE_HELD : row.review_reason)
    let holdState: 'review' | 'research' | null = holdReason ? 'research' : null
    let holdNote: string | null = holdReason ? heldCandidateReasonText(holdReason) : null
    if (row.review_reason && !confirmedHold && !window_held && !gate_held && heldState(lead)?.state === 'review') holdState = 'review'

    if (row.source_kind === 'discover' && (!holdReason || windowHold === holdReason)) {
      const discovery = { ...lead, event_missing: requestedEventMissing(lead) }
      const dateHold = discoverDateHold(discovery, now)
      const note = dateHold ?? discoverProofHold(discovery, now)
      if (note) {
        holdReason ??= dateHold ? 'event_timing_unconfirmed' : 'discovery_proof_unconfirmed'
        holdState = 'research'
        holdNote = note
      }
    }
    if (!holdReason && row.source_kind !== 'discover' && row.human_confirmed_at == null) {
      const windowDays = jobWindowDays(row)
      const reason = timingUnconfirmedReason(row, { windowDays, now, timingRequired: windowDays != null || TIMING_REQUESTED.test(row.query ?? '') })
      if (reason) {
        holdReason = 'event_timing_unconfirmed'
        holdState = 'research'
        holdNote = timingHeadline({ timing: 'unconfirmed', reason })
      }
    }
    const person = holdReason ? null : leadPerson(enrichments, buyerRolesOf(row.icp), undefined, identityOf(row, enrichments))
    const isInquiry = row.source_kind === 'first_party' && row.dedup_key?.startsWith('fp:p:') === true
    return { id: row.id, jobId: row.job_id, company: row.company, sourceKind: row.source_kind, createdAt: row.created_at, isInquiry, signal: row.signal, source: publicSourceUrl(row.source_url), person, holdReason, holdState, holdNote }
  })
}
