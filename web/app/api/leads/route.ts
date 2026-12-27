import { emailDomainInvalid } from '@/lib/outreach/contact-route'
import { legacyMailboxStates } from '@/lib/outreach/lead-hold'
import { companyFirstResults } from '@/lib/scan/company-first-results'
import { discoverRecipientRefusals } from '@/lib/outreach/service'
import { hasCompanyFirstBudget } from '@/lib/company-first/product-discovery'
import { latestLeadSourceReviews } from '@/lib/db/lead-source-reviews'
import { captureError } from '@/lib/ops/errors'
import { currentnessHeldFromRow, currentnessRowsForJob, windowHeld } from '@/lib/outreach/currentness'
import {requiredGateHeld, requiredGateHeldForJob} from '@/lib/scan/held-state'
import { NextRequest, NextResponse } from 'next/server'
import { companyLineRows } from '@/lib/discover/company-lines'
import { visibleLeadChannels } from '@/lib/outreach/company-phone-visibility'
import { effectiveStatus } from '@/lib/scan/enrichment'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { can } from '@/lib/workspaces'
import { workEmailPageRead } from '@/lib/people/work-email'
import { sqliteLeadsRead } from '@/lib/db/leads-read'
import { rankLeads } from '@/lib/events/prioritize'
import { getDb, sqliteDb } from '@/lib/db/client'
import { learnedPreference, listFeedback, sourceYield, type Learned, type SourceYield } from '@/lib/scan/feedback'
import { gdeltAttribution } from '@/lib/search/news-attribution'
import { readyRepeats, savedGradeWhy } from '@/lib/scan/leads-view'
import { fitRationale } from '@/lib/scan/score'
import { timingProofGap, timingProofGapsDb } from '@/lib/scan/timing-proof'
import { eventDayVerified, surfaceStoredIntent, timingUnconfirmedReason, TIMING_REQUESTED } from '@/lib/scan/scoreboard'
import { jobWindowDays } from '@/lib/scan/window'
import { currentBuyingNeedsForLeads } from '@/lib/scan/need-evidence'
import { leadLookalikeFit, lookalikeOf } from '@/lib/scan/lookalike-discovery'
import { classifyEntityMatch, classifyBoardMatch, qualifyEvent, withinEventWindow } from '@/lib/signals/entity-match'
import { linkedinDraftsOn } from '@/lib/outreach/linkedin-draft'
import { discoverCounts, discoverContactChannel, discoverHeat, discoverHeatRank, discoverHotSignal, discoverPublicBodyHeld, stillResearching } from '@/lib/discover/card'
import { reasonLimitDays } from '@/lib/discover/reason-dates'
import { requestedEventMissing } from '@/lib/discover/requested-event'
import { discoverStatesForDb } from '@/lib/discover/state-db'

const FINAL_GAP_REASON: Partial<Record<string, string>> = {
  not_actionable: 'no_named_buyer_with_contact_route', domain_unconfirmed: 'company_domain_unconfirmed', no_domain: 'no_company_domain',
  timing_unproven: 'event_date_unproven', unresolved_recency_bound: 'no_date_window', no_record: 'timing_proof_not_recorded',
}
export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const jobId = req.nextUrl.searchParams.get('job_id') ?? ''
  const scanDb = getScanDb()
  const db = sqliteLeadsRead(scanDb)
  const job = /^[a-f0-9]{24}$/.test(jobId) ? await db.getJob(user.tenantId, jobId) : undefined
  if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  // The worker saves the leads before it checks company contact pages. Match
  // /api/scan/status so a poll during that pass cannot be reused as the final list.
  const status = effectiveStatus(job)
  const saved = scanDb.prepare('SELECT run_budget, offer, seller FROM scan_jobs WHERE id = ? AND user_id = ?').get(job.id, user.tenantId) as { run_budget: string | null; offer: string | null; seller: string | null } | undefined
  const companyFirst = hasCompanyFirstBudget(saved?.run_budget)
  const includeHidden = !companyFirst && req.nextUrl.searchParams.get('all') === '1'
  const rows = await db.listLeads(user.tenantId, job.id, 200, includeHidden) as { id: string; quarantined_at?: number | null; name: string | null; source_kind: string | null; source_url: string; company: string; company_domain: string | null; contact: string | null; evidence_excerpt: string | null; event_date: string | null; event_date_proof?: string | null; signal_kind?: string | null; score: number; fit: number | null; intent: number | null; action: number | null; signal: string }[]
  // The standard list for company-first jobs exposes only leads that still
  // pass the machine's existing currentness, targeting and contact proof.
  // Even all=1 cannot expose held hypotheses for these jobs.
  const results = companyFirst ? await companyFirstResults(sqliteDb(scanDb), user.tenantId, job.id) : null
  const heldByGate = await requiredGateHeldForJob(sqliteDb(scanDb), user.tenantId, job.id)
    .catch(() => null)
  // On a batch read error, retain the scalar reader's fail-closed behavior.
  const gateHeld = (id: string) => heldByGate?.has(id) ?? (requiredGateHeld(scanDb, user.tenantId, id) !== null)
  const displayEmails = results?.displayProof ?? {}
  const leads = companyFirst ? rows.filter(l => results?.visibleIds.has(l.id)) : rows
  // Company-first held candidates, read-only: who was found and why it is held. No contact, email or score is exposed, and
  // nothing here can make a held candidate actionable (the hold itself is unchanged).
  // Only once the job's final visibility checks have run, as the SAME snapshot that computed visibleIds says (results.final): before that
  // every row would look held. A separate read of the job could describe another enrichment attempt (Qodo on #1466).
  // The final check that keeps a verified (review_reason-free) candidate off the page, named - the same checks currentnessHeld runs, in its order.
  const heldRows = companyFirst && results?.final ? ((await db.listLeads(user.tenantId, job.id, 2000, true)) as { id: string; company: string; source_url: string; signal?: string | null; event_date: string | null; review_reason?: string | null; quarantined_at?: number | null }[])
    .filter(l => !results.visibleIds.has(l.id) && l.quarantined_at == null) : []
  const timingIds = [...leads.map(l => l.id), ...heldRows.filter(l => l.review_reason == null).map(l => l.id)]
  const now = new Date()
  const timingRows = currentnessRowsForJob(scanDb, user.tenantId, job.id, timingIds)
  const timingGaps = await timingProofGapsDb(sqliteDb(scanDb), user.tenantId, job.id, timingIds, now)
    .catch(() => null)
  const proofGap = (id: string) => timingGaps ? (timingGaps.get(id) ?? null) : timingProofGap(scanDb, user.tenantId, id, now)
  const heldByWindow = (id: string) => {
    const row = timingRows.get(id)
    return !!row && windowHeld(row, now)
  }
  const finalCheckReason = (id: string, eventDate: string | null): string => {
    try {
      if (heldByWindow(id)) return eventDate ? 'outside_requested_window' : 'event_date_unproven'
      if (gateHeld(id)) return 'required_gate_failed'
      const gap = proofGap(id)
      return gap ? (FINAL_GAP_REASON[gap] ?? gap) : 'held_by_final_checks'
    } catch { return 'held_by_final_checks' }
  }
  const held = heldRows.map(l => ({ id: l.id, company: l.company, source_url: l.source_url, signal: l.signal ?? null, event_date: l.event_date, hold_reason: l.review_reason ?? finalCheckReason(l.id, l.event_date) }))
  const sequences = await db.sequenceStatusByLead(user.tenantId)
  const enr = visibleLeadChannels(scanDb, user.tenantId, await db.enrichmentsForLeads(user.tenantId, leads.map(l => l.id)))
  // Keep stale or unverified numbers and their source URLs out of the
  // response itself, even if a client renders the raw facts directly.
  for (const lead of leads) {
    const facts = enr[lead.id]
    if (!facts) continue
    const checked = new Set(companyLineRows({ ...lead, enrichments: facts }).map(({ row }) => row))
    enr[lead.id] = facts.filter(row => row.kind === 'company_phone' ? checked.has(row)
      : row.kind !== 'phone' || lead.quarantined_at == null)
  }
  const mailboxStates = legacyMailboxStates(scanDb, user.tenantId, leads.map(lead => ({ ...lead, icp: job.icp })), enr)
  const evts = await db.eventsForLeads(user.tenantId, leads)
  const pri = await db.leadPriorities(user.tenantId, leads)
  const look = await db.lookalikeSignals(user.tenantId, leads.map(l => ({ id: l.id, signal: l.signal, industry: job.industry, location: job.location })))
  // Read-time only: preserve stored grade/rationale for inspection. Stored intent surfaces only
  // with a recognized, trigger-compatible event-date proof (#377); anything else is held at 0 and
  // labelled unconfirmed. No history is rewritten.
  const windowDays = jobWindowDays({ ...job, run_budget: saved?.run_budget })
  const timingOpts = { windowDays, timingRequired: windowDays != null || TIMING_REQUESTED.test(job.query ?? '') }
  // #386: a lookalike scan labels each lead's fit to the supplied customers from the lead's own evidence, apart from intent:
  // "with event" only when the existing timing proof backs a current event, never from the lookalike fit itself.
  const la = lookalikeOf(job)
  const recipientRefusals = discoverRecipientRefusals(scanDb, user.tenantId, leads.filter(lead => lead.source_kind === 'discover'), enr)
  const safeLeads = leads.map(l => { const t = surfaceStoredIntent(l, timingOpts); const tr = timingUnconfirmedReason(l, timingOpts)
    const mailbox = mailboxStates.get(l.id)
    const alternate = mailbox?.alternate
    return {...l, email_cannot_receive_mail: mailbox?.refused ?? false, work_email_ready: mailbox ? !!mailbox.email : undefined,
    legacy_alternate_email: l.quarantined_at == null && alternate && !emailDomainInvalid(alternate) ? alternate : undefined,
    stored_intent:l.intent, intent:t.intent, timing:t.timing, timing_reason:tr, day_verified:eventDayVerified(l), window_missed:tr === 'out_of_window',
    stored_why:(l as typeof l & {why?:string|null}).why ?? null,
    // #377: the fit / use-case rationale apart from timing status, and the machine timing proof's gap (null = proven).
    fit_rationale:fitRationale((l as typeof l & {why?:string|null}).why, t.timing), timing_proof_gap:proofGap(l.id),
    why:savedGradeWhy(l as typeof l & {why?:string|null}, { timing: t.timing, reason: tr }),
    currentness_held:currentnessHeldFromRow(timingRows.get(l.id), now, () => gateHeld(l.id), () => proofGap(l.id) !== null), window_held:heldByWindow(l.id), public_body_held:discoverPublicBodyHeld({ ...l, enrichments: enr[l.id] ?? [] }, { query: job.query, offer: saved?.offer, seller: saved?.seller }),
    event_missing:!stillResearching(enr[l.id]) && requestedEventMissing({ ...l, query: job.query }), gate_held:gateHeld(l.id), recipient_refused:mailbox?.unreadable ? 'unreadable' : recipientRefusals.get(l.id) ?? null,
    // GetFoolish/dazl-qa#16: the reason-age limit in force, sent with the lead so the page judges age by the server's setting, not a number of its own
    reason_max_age_days:reasonLimitDays(),
    lookalike_fit:la && la !== 'unreadable' && !la.exclusionsOnly ? leadLookalikeFit(la, l as typeof l & {evidence_excerpt?:string|null}, t.timing === 'proof_backed' && !heldByWindow(l.id) && !(l as typeof l & {review_reason?:string|null}).review_reason) : null} })
  // #401/#379: each lead's CURRENT buying-need status, revalidated at read time against the current rubric, plan and
  // domain evidence (lib/scan/need-evidence.ts). Read-only; absent records and drift read unproven, never guessed.
  const needByLead = new Map<string, string>()
  try {
    const adb = await getDb()
    const needs = await currentBuyingNeedsForLeads(adb, user.tenantId, job.id, leads.map(lead => lead.id), {
      windowDays: windowDays ?? undefined,
    })
    for (const [id, need] of needs) needByLead.set(id, need.status === 'unproven' ? need.reason : need.status)
  } catch { /* an older store without the table simply has no buying-need column */ }
  const intentByLead = new Map(safeLeads.map(l => [l.id, l.intent]))
  for (const [id, p] of Object.entries(pri)) if (p) p.intent = intentByLead.get(id) ?? 0
  // #385: the tenant's own explicit verdicts on the same source and signal kind order leads inside a fit lane (shown as
  // `learned`, with why). Ordering only: a store that cannot be read gives no preference, never a drop or a gate.
  let yields: SourceYield[] = []
  let useful: Map<string, string> | undefined
  try {
    const active = await listFeedback(await getDb(), user.tenantId, { activeOnly: true })
    yields = sourceYield(active)
    if (job.status === 'done' && can(user.role, 'operate')) {
      useful = new Map()
      for (const row of active) {
        if (row.job_id === job.id && row.actor_id === user.actorId && row.verdict === 'accept' &&
            row.note === null && row.lead_id && !useful.has(row.lead_id)) useful.set(row.lead_id, row.id)
      }
    }
  } catch { /* No preference or mark control when feedback cannot be read. */ }
  const learned = new Map<string, Learned>(leads.map(l => [l.id, learnedPreference(yields, l)]))
  const ranked = rankLeads(safeLeads, pri, Object.fromEntries([...learned].map(([id, p]) => [id, p.delta]))).sort((a,b) => discoverHeatRank({ ...a, enrichments: enr[a.id] ?? [] }) - discoverHeatRank({ ...b, enrichments: enr[b.id] ?? [] }))
  const sourceReviews = await latestLeadSourceReviews(sqliteDb(scanDb), user.tenantId, job.id, ranked.map(lead => lead.id)).catch(error => {
    captureError(error, { source: 'route', where: 'leads:source-reviews' })
    return null
  })
  const via = gdeltAttribution(getScanDb(), user.tenantId, ranked.map(l => l.id))
  // #1238: every new-engine lead of this search by its ONE state (all of them, also the ones this list hides), and each listed lead's own
  const dStates = (await discoverStatesForDb(sqliteDb(scanDb), user.tenantId, [job.id])).get(job.id)
  return NextResponse.json({ job_id: job.id, workspace_id: user.tenantId, status, linkedin_drafts: linkedinDraftsOn(), company_first: companyFirst, held, company_first_counts: results?.counts ?? null, discover_counts: dStates ? discoverCounts(dStates.values()) : null, hidden_count: includeHidden || companyFirst ? 0 : await db.countHiddenLeads(user.tenantId, job.id), repeat_count: readyRepeats(leads as { review_reason?: string | null; seen_before?: number | null }[]).repeats, work_email: workEmailPageRead(getScanDb(), user.tenantId, leads), leads: ranked.map(l => ({ ...l, discover_state: dStates?.get(l.id) ?? null, contact_channel: discoverContactChannel({ ...l, enrichments: enr[l.id] ?? [] }), ready_tier: discoverHeat({ ...l, enrichments: enr[l.id] ?? [] }), hot_signal: discoverHotSignal({ ...l, enrichments: enr[l.id] ?? [] }), ...(Object.hasOwn(displayEmails, l.id) ? { company_first_published_email: displayEmails[l.id] } : {}), discovered_via: via.get(l.id)?.text ?? null, discovered_via_link: via.get(l.id)?.link ?? null, buying_need: needByLead.get(l.id) ?? null, contact_context: sourceReviews?.get(l.id)?.contactContext ?? null, source_check: sourceReviews?.get(l.id)?.check ?? null, sequence: sequences.get(l.id) ?? null, enrichments: (enr[l.id] ?? []).map(e => ({ ...e, entity_status:
          e.connector === 'signals:sec-edgar'
            ? (() => { const base = classifyEntityMatch(l.company, e.label ?? '')
                return base === 'heuristic' && l.event_date && e.source_date && !withinEventWindow(e.source_date, l.event_date) ? 'unconfirmed' : base })()
          : ['signals:ashby', 'signals:greenhouse', 'signals:lever'].includes(e.connector) ? classifyBoardMatch(l.company_domain, e.source_url ?? '')
          : e.connector === 'signals:funding-round'
            ? (() => { const m = /^(.*) \(reported \d{4}-\d{2}-\d{2}\)$/.exec(e.label ?? '')
                return m ? classifyEntityMatch(l.company, m[1]) : 'unconfirmed' })()
          : null })), events: (evts[l.id] ?? []).map(ev => ({ ...ev, entity_status: qualifyEvent(l.company, l.company_domain, ev, l.event_date ?? null) })), priority: pri[l.id] ?? null, lookalike: look.get(l.id) ?? null, learned: learned.get(l.id) ?? null,
          useful_feedback_id: useful ? useful.get(l.id) ?? null : undefined })) })
}
