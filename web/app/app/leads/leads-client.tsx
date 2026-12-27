'use client'
import { playAllowance, playConfirmation, previewWatchTime, readPlayPreview } from '@/lib/play-preview'
import { whenOf } from '@/lib/saved-plays'
import { liveProgressLine, type LiveProgress } from '@/lib/scan/live-progress'
import { discoverContact, discoverSite, isDiscoverLead, type DiscoverCounts } from '@/lib/discover/card'
import type { HomeResults } from '@/lib/outreach/home-results'
import type { HomeReady } from '@/lib/outreach/home-ready'
import type { CompanyFirstResultCounts } from '@/lib/scan/company-first-results'
import { CrmPush, type CrmStanding } from './crm-push'
import { FieldSource, PublishedEmailProvenance, ResearchPublishedEmail, WebsiteProvenance, LikelyEmailProvenance, RequestReply } from './field-provenance'
import { hasResearchContact, researchResultContacts, resultContacts } from './result-contacts'
import { CompanyPhones } from './company-phones'
import { discoverRequestReply } from '@/lib/discover/card'
import { windowNotice } from '@/lib/scan/window-notice'
import { saveSearchDraft } from '@/lib/search-draft'
import { SEARCH_FORM_HREF } from '@/lib/search-entry'
import { proNote } from '@/lib/trial-copy'
import { zeroResultReason } from '@/lib/zero-result-reason'
import FailedSearch from './failed-search'
import SignalNotes from './signal-notes'
import RetrySearch from './retry-search'
import StopSearch from './stop-search'
import { interruptedSearch, validProgress } from './search-recovery'
import LeadFacts from './lead-facts'
import LeadQuestion from './lead-question'
import UsefulLead from './useful-lead'
import { plainResearchText } from './plain-research-text'
import { WhyNowLine } from './why-now'
import { sourceQuoteDisplay } from './source-quote-display'
import TrialRefusalNotice, { takeGoogleLinkResult } from '../trial-refusal-notice'
import { acknowledged, count, HttpError, record, requestJson, UnexpectedResponse } from '../request-state'
import { actionFailure } from '../action-failure'
import { planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'
import { Children, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { providerIssueText, type ProviderIssue } from '@/lib/scan/provider-issue-text'
import type { CostPerVerificationPass } from '@/lib/scan/cost-per-verification-pass'
import { WAITING_LIST_COPY } from '@/lib/scan/waiting-list-copy'
import { emptyLeadsMessage, heldCandidateNextStep, heldCandidateReasonText, scanPollMs, statusFailLimit, readyRepeats, reviewListSplit, splitNoEvent, reviewTimingCopy, scanCountTags, scoreLabel, quoteNote, timingHeadline, visibleReadyLeads, type CurrentScanSplit } from '@/lib/scan/leads-view'
import { eventTypeLabel } from '@/lib/events/labels'
import { findContactOffered } from '@/lib/scan/find-contact-eligible'
import { contactsFromEnrichments, onlyNameOnly, peopleSourceText, type RankedPerson } from '@/lib/people/rank'
import { identityOf } from '@/lib/scan/opportunity'
import { leadPerson, personBasis, NO_BUYER, type LeadPerson } from '@/lib/people/lead-person'
import { peopleSearchable } from '@/lib/people/searchable-holds'
import { NAME_ONLY_REASON } from '@/lib/people/company-tie'
import { currencyText, splitByCurrency } from '@/lib/people/currency'
import { ResearchRationale } from './research-rationale'
import { undatedProofProspects } from '@/lib/scan/proof-undated'
import { OpportunityCardView } from './opportunity-card'
import { discoverDateHold, discoverHeat, discoverHeatRank, discoverLikelyReady, discoverRoleUnconfirmed } from '@/lib/discover/card'
import { LeadHeatBadge } from './lead-heat-badge'
import { FREE_SEARCH_NOT_USED, plainRun, SAVE_FAILED_LABEL, SAVE_FAILED_DETAIL } from '@/lib/plain-problem'
import { approveState, cardCounts, leadCardSummary } from '@/lib/scan/lead-card'
import { plannerReadHiring, whyNow } from '@/lib/scan/why-now'
import LeadsTable from './leads-table'
import { rejectOne, pushOne, type BulkResult } from './leads-bulk.ts'
import { presetsFor, rejectReason, feedbackCode } from './reject-reasons.ts'
import { readyRoutes, readyRoutesLine } from './ready-routes.ts'
import { SearchLine } from './search-line'
import { useSearchView } from './search-view'
import { requestDraft, type DraftFeedback } from '@/lib/outreach/draft-feedback'
import { LookalikeExclusions, LookalikeReasons, type LookalikeFit } from './lookalike-fit'
import RejectedLeftOut, { useRejectedLeftOut } from './rejected-left-out'
import CompanyListPanel from './company-list'
import { reviewAction, sourceReadStatus } from '@/lib/scan/review-action'
import { isUnconfirmedTimingResearch, uncheckableCause } from '@/lib/lead-state'
import { recoveryNote } from '@/lib/lead-state'
import { coreSources, usableLabels, enrichmentLabels, type KeyState, type ServerSources } from '@/lib/scan/source-availability'
import { barCopy, leadEmailStates, scanCounts } from '@/lib/outreach/scan-drafts'
import { publishedEmail, displayedEmailSource, emailsInText, emailSourceUrl } from '@/lib/outreach/published-email'
import { domainUnresolvedText } from '@/lib/connectors/domain-unresolved'
import { domainReviewFor } from '@/lib/outreach/domain-review-view'
import SourceReview from './source-review'
import PlayResearch from './play-research'
import HiringFeed from './hiring-feed'
import NewSearchLink from '../new-search-link'
import AppSearchStart from './app-search-start'
import GoLink from '../ui/go-link'
import { useHomeForm } from '../search-entry-context'
import { hiringTimingLine } from '@/lib/signals/hiring-timing-line'
import { newLeaderTimingLine } from '@/lib/signals/new-leader-timing-line'
import QualifyPreview from './qualify-preview'
import EvidenceRecheck from './evidence-recheck'
import PageSignals from './page-signals'
import SourceMetrics from './source-metrics'
import { WarmConnections, WarmPath } from './warm-path'
import { LinkedinDraft } from './linkedin-draft'
import WorkEmail, { type WorkEmailInitial } from './work-email'
import MissingFieldLookups from './missing-field'
import { lookupMessage, type RerunField } from '@/lib/discover/missing-field'
import { siteSettled, targetKey, workEmailOffered, workEmailTargets } from '@/lib/people/work-email-eligible'
import VerificationFixture from './verification-fixture'
import { leadCardDateLine } from '@/lib/scan/date-copy'
import { evidenceOriginLabel, purgedNote } from '@/lib/scan/evidence-origin'
import { historyStatus, runTone, type CampaignRun } from '@/lib/run-status'
import { reviewLaneWorkEmailTargets } from '@/lib/people/work-email-review-lane'
import { scanOutcome, type ScanOutcome } from '@/lib/scan/scan-outcome'
import { doneNotice, type DoneNotice } from '@/lib/scan/done-notice'
import { stillResearching, STILL_RESEARCHING_LINE } from '@/lib/discover/card'
import { PartialMark, ScanDoneNotice } from './scan-done-notice'
import InfoTip from '../ui/info-tip'
import { ContactStatusLine } from './contact-status'
import { EmailSourceLink } from './contact-status'
import { Icon } from '../ui/icons'
import { Avatar, Pill, Stepper, type Tone } from '../ui/bits'
import Caveat from '@/app/app/caveat'
import SourceProgressList from './source-progress'
import type { SourceProgress } from '@/lib/scan/progress'
import { lastActivityNote } from '@/lib/scan/progress'
import { statedOffer } from '@/lib/scan/play-offer-text'
import { runNewLabel } from '@/lib/run-new-label'
import { trackClient } from '@/lib/analytics/track-client'

const NO_GUESSES: unknown[] = [] // a stable empty list: the work-email panel resyncs its guesses when this identity changes
const isRejection = (r: string | null | undefined) => !!r && /^Rejected(:|$)/.test(r)

interface Lead {
  legacy_alternate_email?: string
  lookalike_fit?: LookalikeFit | null; useful_feedback_id?: string | null; signal_kind?: string | null; company_first_published_email?: { address: string; source_url: string; display_only: true } | null; timing?: 'proof_backed' | 'unconfirmed'; timing_reason?: string | null; day_verified?: boolean; window_missed?: boolean; timing_note?: string | null; evidence_copy_id?: string | null; evidence_purged_at?: number | null; evidence_origin?: string | null; own_fetch_failure?: string | null; discovered_via?: string | null; discovered_via_link?: string | null; quarantined_at?: number | null; quarantine_reason?: string | null; source_kind?: string | null; contact_context?: {excerpt:string;source_url:string}|null; currentness_held?: boolean; window_held?: boolean; event_missing?: boolean; gate_held?: boolean; stored_intent?: number | null; stored_why?: string | null; fit_rationale?: string | null; timing_proof_gap?: string | null; source_check?: {fetch_status:string;quote_match:boolean;company_named:boolean;contact_match:boolean;checked_at:number} | null; sequence?: { status: string; step: number; next_due_at: number | null; stop_reason: string | null } | null; id: string; name: string; company: string; contact: string | null; signal: string; source_url: string; score: number; evidence_excerpt: string | null; event_date: string | null; date_status: string | null; confidence: number | null; review_reason: string | null; company_domain: string | null; human_confirmed_at: number | null; human_confirmed_from: string | null; fit: number | null; intent: number | null; action: number | null; why: string | null; signals: string | null; icp_match: string | null; watch_new?: number; seen_before?: number; stage?: string | null; enrichments?: { connector: string; kind: string; value: string; label: string | null; confidence: number | null; source_url: string; source_date: string; retrieved_at?: number; entity_status?: 'heuristic' | 'unconfirmed' | null }[]; events?: { id: string; event_type: string; summary: string; source_url: string; source_published_at: string | null; last_seen_at: number; fresh: boolean; entity_status?: 'heuristic' | 'unconfirmed' | null }[]; priority?: { graded: boolean; fit: number | null; intent: number | null; action: number | null; evidence_score: number; reasons: string[]; uncounted: string[] } | null; lookalike?: { state: 'insufficient' | 'scored'; cohort_size: number; matches: number; matched_on: string[] } | null }
// Reject a malformed page as a whole. Dropping a bad row could make a real result look empty.
function validLeadRow(row: Lead): boolean {
  return typeof row?.id === 'string' && !!row.id && typeof row.company === 'string' &&
    typeof row.name === 'string' && typeof row.signal === 'string' && typeof row.source_url === 'string' &&
    (row.enrichments == null || Array.isArray(row.enrichments)) && (row.events == null || Array.isArray(row.events))
}

interface Icp { summary: string; who: string[]; industries: string[]; sizes: string[]; where: string[]; signals: string[]; exclude: string[]; country?: string; language?: string; window_days?: number; research?: unknown }
interface JobSummary { id: string; status: string; error: string | null; query: string | null; business_name: string; csv_domain: string | null; created_at: number; finished_at: number | null; candidates: number | null; verified: number | null; needs_review: number | null; dropped: number | null; lead_count: number; test_only: boolean }
interface Watch { id: string; query: string; active: boolean; next_run_at: number | null; last_run_at: number | null; paused_reason: string | null; last_job_id: string | null; last_status: string | null; new_leads: number; auto?: boolean }
interface Monitor { id: string; query: string; interval_hours: number; enabled: number; paused_reason: string | null; next_run_at: number | null; last_new_count: number | null; run_count: number }
interface Quality { candidates: number; passed: number | null; needs_review: number | null; dropped: number | null; drop_reasons: Record<string, number> }
interface CsvRow { domain: string; status: 'pending' | 'skipped' | 'queued' | 'running' | 'done' | 'failed'; job_id: string | null; leads: number | null; error: string | null }
interface CsvBatch { batch_id: string; total: number; note: string | null; counts: Record<string, number>; rows: CsvRow[]; quota_stop?: boolean }
interface CommenterRow { profile_url: string; name: string; name_source: 'csv' | 'derived'; title: string | null; company: string | null; lead_id: string | null }
interface CommenterBatch { batch_id: string; context: string; total: number; note: string | null; job_id: string | null; rows: CommenterRow[] }
const CSV_STATUSES = new Set<CsvRow['status']>(['pending', 'skipped', 'queued', 'running', 'done', 'failed'])
const nullableString = (v: unknown): v is string | null => v === null || typeof v === 'string'
const isCsvRow = (v: unknown): v is CsvRow => record(v) && typeof v.domain === 'string'
  && CSV_STATUSES.has(v.status as CsvRow['status']) && nullableString(v.job_id) && (v.leads === null || count(v.leads))
  && nullableString(v.error)
const isCsvBatch = (v: unknown, id: string): v is CsvBatch => record(v) && v.batch_id === id && count(v.total)
  && record(v.counts) && Object.values(v.counts).every(count) && nullableString(v.note)
  && (v.quota_stop === undefined || typeof v.quota_stop === 'boolean') && Array.isArray(v.rows) && v.rows.every(isCsvRow)
const isCommenterRow = (v: unknown): v is CommenterRow => record(v) && typeof v.profile_url === 'string'
  && typeof v.name === 'string' && (v.name_source === 'csv' || v.name_source === 'derived') && nullableString(v.title)
  && nullableString(v.company) && nullableString(v.lead_id)
const isCommenterBatch = (v: unknown, id?: string): v is CommenterBatch => record(v)
  && (id === undefined ? typeof v.batch_id === 'string' && v.batch_id.length > 0 : v.batch_id === id)
  && typeof v.context === 'string' && count(v.total) && nullableString(v.note) && nullableString(v.job_id)
  && Array.isArray(v.rows) && v.rows.every(isCommenterRow)
const importReceipt = (v: unknown): v is Record<string, unknown> & { batch_id: string; accepted: number; overflow: number } =>
  record(v) && typeof v.batch_id === 'string' && v.batch_id.length > 0 && count(v.accepted) && count(v.overflow)
const invalidImportRows = (v: unknown) => Array.isArray(v)
  ? v.filter((r): r is { line: string; reason: string } => record(r) && typeof r.line === 'string' && typeof r.reason === 'string') : []

// #1037: the one person a lead names (lib/people/lead-person.ts), on a ready card and on a held row alike: name, title and a
// LinkedIn or source link with its basis, or plainly "No buyer named yet" (children: what the row offers next to that text).
const onlyNameOnlyRows = (rows: Parameters<typeof contactsFromEnrichments>[0] | undefined, roles: string): boolean => onlyNameOnly(contactsFromEnrichments(rows ?? [], roles))
type PersonLineProps = { p: LeadPerson | null; nameOnly?: boolean; children?: ReactNode }

function PersonLine({ p, nameOnly, children, sourceLink }: PersonLineProps & { sourceLink?: ReactNode }) {
  if (!p) return <div className="text-sm mt-0.5 text-[var(--ink-2)]" data-testid="lead-person" data-empty="true">{nameOnly ? NAME_ONLY_REASON : NO_BUYER}{children}</div>

  const title = p.title?.trim() ?? ''
  const missing = title ? (p.linkedin ? null : 'No LinkedIn profile found')
    : p.linkedin ? 'No job title found' : 'No job title or LinkedIn profile found'
  return <div className="text-sm mt-0.5" data-testid="lead-person">
    <span className="font-medium">{p.name}</span>
    {title && <span className="text-[var(--ink-2)]"> · {title}</span>}
    {p.linkedin && <> · <a className="underline" href={p.linkedin} target="_blank" rel="noopener noreferrer nofollow" data-testid="lead-person-linkedin">LinkedIn</a></>}
    {sourceLink ?? (p.source && <> · <a className="underline" href={p.source} target="_blank" rel="noopener noreferrer nofollow" data-testid="lead-person-source">source</a></>)}
    <span className="text-[var(--ink-3)] text-xs" data-testid="lead-person-basis"> ({personBasis(p)})</span>
    {missing && <span className="block text-[var(--ink-2)]">{missing}</span>}
  </div>
}

function PersonWithProvenance({ signalSource, ...props }: PersonLineProps & { signalSource: string }) {
  // Older discover rows used the signal URL when no contact citation was recorded.
  const { p } = props
  const source = p && !p.current && p.source === signalSource ? null : p?.source
  // No citation of its own: say nothing, rather than "source unavailable" beside a contact whose email carries its own source.
  return <PersonLine {...props} sourceLink={source ? <> · <FieldSource field="Contact" source={source} testId="lead-person-source" /></> : <></>} />
}

// One visible control for each decision. A named person must not hide contact search,
// and checking the site must never silently approve the source, a draft or a send.
function LeadContactActions({ lead: l, visibleRecipient, companyFirst, pending, message, findContact, domainReview, confirmReview, withdrawConfirm }: {
  lead: Lead; visibleRecipient?: string | null; companyFirst: boolean; pending: boolean; message?: string
  findContact: (leadId: string) => void
  domainReview: (leadId: string, action: 'confirm' | 'withdraw', binding?: string) => void
  confirmReview: (leadId: string) => void
  withdrawConfirm: (leadId: string) => void
}) {
  if (l.quarantined_at != null || l.review_reason) return null
  if (isDiscoverLead(l)) return message ? <p role="status" className="text-xs mt-2">{message}</p> : null
  const human = l.human_confirmed_at != null
  const held = l.window_held || l.gate_held
  const canFind = human && !held && findContactOffered(l)
  const review = domainReviewFor(l, l.enrichments)
  const canConfirm = !held && review.state === 'required' && review.binding && visibleRecipient === review.email &&
    publishedEmail(l) === review.email && review.covered?.addresses.some(a => a.email === review.email && a.source_url)
  const canCheckSource = !companyFirst && !human && !!visibleRecipient && l.confidence != null && l.currentness_held &&
    approveState({ ...l, currentness_held: false }).ok
  if (!human && !canConfirm && review.state !== 'confirmed' && !canCheckSource && !message) return null
  return <div className="mt-2 space-y-2 text-xs text-[var(--ink-2)] break-words" data-testid="lead-contact-actions">
    {canConfirm && review.covered && review.binding && <div className="border-l-2 border-black pl-3">
      <p>Check that {review.multi ? 'all these websites and addresses belong' : 'this website belongs'} to {l.company}. This only confirms the company identity.</p>
      <ul className="my-1">
        {review.covered.domains.map((d, i) => <li key={i}>{d.domain} · <FieldSource field="Website" source={d.source_url} /></li>)}
        {review.covered.addresses.map(a => <li key={a.email}>{a.email} · <FieldSource field="Email" source={a.source_url} /></li>)}
      </ul>
      <button type="button" disabled={pending} onClick={() => domainReview(l.id, 'confirm', review.binding!)} className="btn-ghost btn-sm min-h-11">
        {review.multi ? 'Confirm all listed websites and addresses' : 'Confirm company website'}
      </button>
    </div>}
    {review.state === 'confirmed' && <button type="button" disabled={pending} className="btn-ghost btn-sm min-h-11" onClick={() => domainReview(l.id, 'withdraw')}>Withdraw website confirmation</button>}
    {canCheckSource && <button type="button" disabled={pending} className="btn-ghost btn-sm min-h-11" onClick={() => confirmReview(l.id)}>I reviewed the source - use for drafting (not consent)</button>}
    {human && <div className="flex flex-wrap items-center gap-2">
      {canFind && <button type="button" disabled={pending} className="btn-ghost btn-sm min-h-11" onClick={() => findContact(l.id)} data-testid="lead-person-find">Find contact</button>}
      <button type="button" disabled={pending} className="underline min-h-11" onClick={() => withdrawConfirm(l.id)}>Withdraw source confirmation</button>
    </div>}
    {message && <p role="status">{message}</p>}
  </div>
}

function LeadCompanyName({ lead, name }: { lead: Lead; name: string }) {
  const website = lead.company_domain?.trim().toLowerCase()
  if (lead.quarantined_at || (lead.fit != null && lead.fit <= 1) || !website || !discoverSite(website)) return name
  return <Link className="underline" href={'/app/companies/' + website} prefetch={false}>{name}</Link>
}

function ReviewCompanyWebsite({ lead }: { lead: Lead }) {
  const name = lead.company || lead.name
  if (!lead.company || lead.quarantined_at || !peopleSearchable(lead.review_reason)) return <div className="font-medium">{name}</div>
  const domain = lead.company_domain?.trim().toLowerCase().replace(/^www\./, '')
  const checked = domain && lead.enrichments?.some(row => row.connector === 'sitecrawl' && row.kind === 'domain_check' && row.value.toLowerCase() === `${domain}|identity_checked`)
  const unresolved = lead.enrichments?.find(row => row.connector === 'sitecrawl' && row.kind === 'domain_unresolved')
  return <>
    <div className="font-medium">{checked ? <a className="underline" href={`https://${domain}`} target="_blank" rel="noopener noreferrer nofollow" data-testid="review-company-website">{name}</a> : name}</div>
    {!checked && unresolved && <div className="text-xs text-[var(--ink-2)]">No company website confirmed: {domainUnresolvedText(unresolved.label)}.</div>}
  </>
}

// Leads written by other workers can carry anything in signals; never let a bad value crash the page.
function parseSignals(v: string | null): string[] {
  if (!v) return []
  try { const p = JSON.parse(v); return Array.isArray(p) ? p.filter(x => typeof x === 'string') : [] } catch { return [] }
}


const REVIEW: Record<string, string> = { condition_contradicted: 'The evidence appears to contradict a condition in your request. Read the source, and accept the lead if it does fit', public_sector_non_buyer: 'Not a fit for this offer. The organization is a public-sector body', posting_not_specific: 'The source is a report, search or listing page, not one job posting, so it proves no opening and no posting date', job_role_mismatch: 'The posting is for a different role than the one you asked for', research_unverified: 'The event is quoted on the source page, but its day or a named decision-maker is not proven there - read the source before you use it', legacy_currentness_review: 'Legacy research reviewed by you for drafting, not verified current need or consent', event_timing_unconfirmed: 'The quote was found, but its event timing and current need are unconfirmed', event_date_bad_date: 'The claimed event date is invalid - review the source', event_date_stale: 'The claimed event date is outside the freshness window - check the date on the source before you use it', event_date_future_date: 'The claimed event date is in the future - current need unconfirmed',  source_review_required: 'Review the source. We haven’t confirmed what happened, when it happened, whether the company is looking to buy, or whether you have permission to contact them', self_description: 'Text its owner wrote about their own project. This evidence does not establish fit, date or need',  counterparty_signal: 'Names this company as someone else\'s customer - not evidence of its own buying intent', job_closed: 'Source says applications are closed - historical hiring evidence, not an active opening', quote_unconfirmed: 'The saved quote could not be confirmed on the source', location_unconfirmed: 'The source page does not name the place you asked for, so it cannot be tied to a company there - not verified', location_mismatch: 'The source page names a different place than you asked for - possibly a same-name business elsewhere. Not verified', login_required: 'Source requires sign-in - evidence unknown', blocked_by_site: 'The site blocked our check', needs_javascript: 'The page needs JavaScript to show its content', outside_window: 'The event date is older than the time window you asked for - not a current lead', no_event_evidence: 'The request asks for a funding or other event as well as hiring, and the saved quote shows only hiring (a job ad alone does not show that) - check the source for the event before you use it', no_sales_hiring_evidence: 'The request asks for a hiring posting, and no dated posting for the requested role was found on a public job board tied to this company - the other evidence alone is not enough', sales_hiring_check_failed: 'The sales-hiring check could not run, so the lead is not verified. Run the scan again', outside_window_undated: 'No event date was found, so it cannot be placed inside the time window you asked for - research only', trial_budget_reached: 'Found before this free scan reached its spending limit - some checks did not run, so it is not verified', first_party_signal: 'From your own site or form (signed, consent recorded) - an account-level visit does not identify a person; buying need and outreach consent are not verified' }
// Own keys only: a stored reason such as 'constructor' or 'toString' is an unknown reason, never an Object.prototype member rendered as text.
function reviewLabel(reason: string | null | undefined, sourceKind?: string | null): string | undefined {
  if (reason === 'source_review_required') {
    if (sourceKind === 'hiring_feed') return 'Saved from a public job posting - literal source checks do not verify its meaning, date, buying need or consent'
    if (sourceKind !== 'manual_source') return "dazl couldn't confirm the signal on the source page. Review the evidence before using this lead."
  }
  return reason && Object.hasOwn(REVIEW, reason) ? REVIEW[reason] : undefined
}

type ZeroResultScan = {
  status: string
  lead_count?: number | null
  query?: string | null
  error?: string | null
  outcome?: Pick<ScanOutcome, 'kind' | 'label' | 'detail' | 'not_counted' | 'next'> | null
  quality?: { candidates: number; dropped: number | null } | null
  run_report?: {
    discover?: { stop: string; searches: number; returned?: number } | null
    native_web_search?: {
      searches: number | null
      max_searches: number
      evidence_diagnostic?: { result_errors?: { max_uses_exceeded?: number } } | null
    } | null
    stop?: { code: string } | null
  }[] | null
}

function renderZeroResultReason(scan: ZeroResultScan | null, jobId: string | null = null) {
  if (!scan || scan.lead_count !== 0) return null
  const outcome = scan.outcome
  const terminalEmpty = scan.status === 'failed' && scan.error === 'no_candidates' &&
    (outcome?.kind === 'none_extracted' || outcome?.kind === 'zero_match')
  if (scan.status !== 'done' && !terminalEmpty) return null
  const report = scan.run_report?.at(-1)
  const discover = report?.discover
  const nativeSearch = report?.native_web_search
  const discoveryStop = discover?.stop === 'end_turn' ? null : discover?.stop
  const nativeLimit = (nativeSearch?.evidence_diagnostic?.result_errors?.max_uses_exceeded ?? 0) > 0
  const stop = (terminalEmpty ? null : scan.error) ?? report?.stop?.code ?? discoveryStop ?? (nativeLimit ? 'max_uses_exceeded' : null)
  const helper = zeroResultReason({
    stop,
    query: scan.query ?? '',
    offer: statedOffer(scan.query),
    searchesUsed: discover?.searches ?? nativeSearch?.searches ?? 0,
    // Only native search reports record a numeric allowance. An unknown limit cannot establish exhaustion.
    searchAllowance: discover ? Infinity : nativeSearch?.max_searches ?? Infinity,
    candidates: scan.quality?.candidates ?? discover?.returned ?? 0,
    rejected: scan.quality?.dropped ?? 0,
  })
  const trialStop = scan.error === 'trial_budget_reached' && outcome?.kind === 'stopped'
  const zeroMatch = !stop && outcome?.kind === 'zero_match' && helper.code !== 'budget_spent'
  const extractionShortfall = outcome?.kind === 'none_extracted' && helper.code === 'unknown' &&
    (!stop || stop === discoveryStop)
  const reason = trialStop || extractionShortfall ? outcome.label : zeroMatch ? 'Nothing matched this search.' : helper.reason
  const detail = trialStop || extractionShortfall ? outcome.detail : null
  const next = trialStop || zeroMatch ? outcome.next : null
  return (
    <div className="p-10 text-center text-sm text-gray-500" data-testid="zero-result-reason">
      <p>{reason}</p>
      {detail && <p className="mt-1">{detail}</p>}
      {outcome?.not_counted && <p className="mt-1" data-testid="search-not-counted">{outcome.not_counted}</p>}
      {next ? (next.rerun && jobId ? <RetrySearch jobId={jobId} label={next.text} className="btn-ghost btn-sm mt-3" wrap="" /> : <a href={next.href} className="btn-ghost btn-sm mt-3">{next.text}</a>)
        : <p className="mt-1">{helper.nextStep}</p>}
      {!next && helper.action && <a href={helper.action.href} className="btn-ghost btn-sm mt-3">{helper.action.label}</a>}
    </div>
  )
}

// What the server recorded for the last CRM push of each of these leads (GET /api/crm?leads=, 100 ids a request).
async function fetchCrmStates(ids: readonly string[]): Promise<Record<string, CrmStanding>> {
  let found: Record<string, CrmStanding> = {}
  for (let i = 0; i < ids.length; i += 100) {
    const j = await fetch(`/api/crm?leads=${ids.slice(i, i + 100).map(encodeURIComponent).join(',')}`).then(r => r.ok ? r.json() : null).catch(() => null)
    if (j?.leads) found = { ...found, ...j.leads }
  }
  return found
}

export default function LeadsClient() {
  const homeForm = useHomeForm()
  const [query, setQuery] = useState('')
  // #1095: a free-trial refusal shown as words with the way forward, and the result of a Google link started here.
  const [trialRefused, setTrialRefused] = useState<{ reason: unknown } | null>(null)
  const [linkNote, setLinkNote] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => {
    const linked = takeGoogleLinkResult()
    if (!linked) return
    // a failed link: the refusal is back with its way forward (Link Google again, or the password first)
    queueMicrotask(() => { setLinkNote(linked); if (!linked.ok) setTrialRefused({ reason: 'google_required' }) })
    // #1319: the note belongs to this one return from Google. Moving back/forward in history drops it, so it never
    // sticks on a Leads page whose address no longer carries ?google=.
    const drop = () => setLinkNote(null)
    window.addEventListener('popstate', drop)
    return () => window.removeEventListener('popstate', drop)
  }, [])
  // The request text of the job being VIEWED (history / deep link): the input must not keep the last typed or restored query
  // of another scan while showing this scan's profile and results (live acceptance run: NYC results under the London query).
  const queryShownFor = useRef<string | null>(null)
  // The job being viewed, readable from async callbacks: a slow "restore the last profile" response must never replace the
  // query or profile of a scan the user is looking at (whichever response arrives first). Synced on every render.
  const viewedJob = useRef('')
  // The profile shown as "Profile used", with the sentence it was used for (null when unknown).
  const [icp, setIcp] = useState<{ icp: Icp; source: string; query?: string | null; websiteReview?: boolean } | null>(null)
  const [jobId, setJobId] = useState<string | null>(null)
  // The editable search box and latest-profile restore can describe a different job.
  const [submitted, setSubmitted] = useState<{ job: string; audience: string; readHiring: boolean | null; profile?: { who?: unknown; industries?: unknown; sizes?: unknown; where?: unknown } } | null>(null)
  const audience = submitted?.job === jobId ? submitted.audience : null
  useSearchView(jobId, 'view')
  const [retryOf, setRetryOf] = useState<string | null>(null)
  // Synced in a layout effect, which runs after every render and before any effect or callback can read it.
  useLayoutEffect(() => { viewedJob.current = jobId ?? '' })
  const [status, setStatus] = useState<string>('')
  const [zeroResultStatus, setZeroResultStatus] = useState<{ jobId: string; scan: ZeroResultScan } | null>(null)
  const [leadsSoFar, setLeadsSoFar] = useState(0)
  // Live per-source progress from the status poll; null when the response had none (older server or a failed read).
  const [progress, setProgress] = useState<SourceProgress[] | null>(null)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [lastProgressAt, setLastProgressAt] = useState<number | null>(null)
  const [live, setLive] = useState<LiveProgress | null>(null)
  const [createdAt, setCreatedAt] = useState<number | null>(null)
  const [attempt, setAttempt] = useState<[number, number] | null>(null)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  const [leadRows, setLeads] = useState<Lead[]>([])
  // #1082: the run was limited by the platform's share of the search budget (from the status read)
  // keyed to the job it was read for: a previous run's note never shows under another job
  const [marketNotice, setMarketNotice] = useState<{ job: string; text: string } | null>(null)
  const [capacityNote, setCapacityNote] = useState<{ job: string; text: string } | null>(null)
  const [quality, setQuality] = useState<Quality | null>(null)
  const [heldView, setHeldView] = useState<{ jobId: string; items: { id: string; company: string; source_url: string; signal: string | null; event_date: string | null; hold_reason: string }[] } | null>(null)
  // a new scan never shows the previous scan's held candidates: the list is tied to the job it was read for
  const heldCandidates = heldView?.jobId === jobId ? heldView.items : []
  const [resultView, setResultView] = useState<{ jobId: string; showHidden: boolean; partial: boolean; workspace: string | null; counts: CompanyFirstResultCounts | null; marked: boolean; discover?: DiscoverCounts | null } | null>(null)
  const currentView = resultView?.jobId === jobId ? resultView : null
  const leads = currentView ? leadRows : []
  const [, setCost] = useState<{ estimate: { total: { min: number; max: number }; trial_cap_line?: string | null }; actual: { summary: string; model_usd: number | null; within: string } | null; per_verification_pass?: CostPerVerificationPass; model_scope?: string } | null>(null)
  // Provider failures during THIS scan (rejected/rate-limited key etc.). null = audit store unreadable: not recorded, never read as 'no issues'.
  const [providerIssues, setProviderIssues] = useState<ProviderIssue[] | null>(null)
  const [providerIssuesUnknown, setProviderIssuesUnknown] = useState(false) // API said null: record unreadable - not an all-clear
  // #1862 #1727 #2084: what the open search's outcome says beside its result: a failed free search given back, signals to reword
  const [outcomeNotes, setOutcomeNotes] = useState<{ job: string; freeSearchKept: boolean; wordings: ScanOutcome['wordings'] | null } | null>(null)
  const [clarification, setClarification] = useState<{ job: string; query: string } | null>(null)
  const [stopReason, setJobError] = useState('')

  const [spendLimit, setSpendLimit] = useState(false) // the search stopped at the account's own spending limit
  const [failedRefusal, setFailedRefusal] = useState<ScanOutcome['refusal'] | null>(null) // dazl-qa#48: a refusal that used nothing, and what the person can do about it
  const [doneNote, setDoneNotice] = useState<DoneNotice | null>(null) // Finished scans with visible leads show this below the table, linked from the filters.
  const [enrichInterrupted, setEnrichInterrupted] = useState(false) // enrichment started but never ended (crash/restart): contacts and fit may be incomplete
  const [, setEmptyReason] = useState<string | null>(null) // why a scan that read pages still extracted nothing (counts only)
  const [, setStopRefusalReason] = useState<string | null>(null) // the recorded stop provenance; null = no reason kept (legacy), so budget words stay neutral
  const [statusError, setStatusError] = useState<'not_found' | 'unavailable' | null>(null)
  // A broken link must not stop polling a running search recovered from this workspace.
  const [invalidSearchLink, setInvalidSearchLink] = useState(false)
  const statusFails = useRef(0)
  // Polling resumes a pending scan (a retry or a job reaped after a restart is only picked up by the status poll), so an adopted job is polled normally. ?passive=1 on the URL is the explicit no-kick QA mode: it never starts the runner, but a stale job may still be reaped to pending (not read-only).
  const passiveJob = useRef(false)

  const [drafted, setDrafted] = useState<Record<string, DraftFeedback>>({})
  const [crmOn, setCrmOn] = useState(false)
  // what the last CRM push of each listed lead did (#365), as the server recorded it: shown on the card after a reload
  const [crmStates, setCrmStates] = useState<Record<string, CrmStanding>>({})
  const loadCrmStates = useCallback((ids: readonly string[]) => { void fetchCrmStates(ids).then(found => setCrmStates(s => ({ ...s, ...found }))) }, [])
  const crmLeadIds = leadRows.map(l => l.id).join(',')
  useEffect(() => { if (crmOn && crmLeadIds) loadCrmStates(crmLeadIds.split(',')) }, [crmOn, crmLeadIds, loadCrmStates])
  const [, setWatches] = useState<Watch[]>([])
  const [savedPlayInterval, setSavedPlayInterval] = useState<number | null>(null)
  const [checkingRepeat, setCheckingRepeat] = useState(false)
  const savedPlayDaily = savedPlayInterval === 86400
  const [watchNote, setWatchNote] = useState('')
  const [monitors, setMonitors] = useState<Monitor[]>([])
  const [monError, setMonError] = useState('')
  // #902: monitor reads and mutations report failure. A failed list read keeps the last confirmed list and says so;
  // pause/resume/delete show an error on non-2xx or network failure (a reload is not proof the change happened) and
  // are never retried automatically.
  const [monLoadError, setMonLoadError] = useState('')
  const loadMonitors = async () => {
    try {
      const r = await fetch('/api/monitors')
      if (!r.ok) return setMonLoadError(`Could not load your monitors (error ${r.status}).`)
      const j = await r.json().catch(() => null)
      if (!j || !Array.isArray(j.monitors)) return setMonLoadError('Could not load your monitors (unexpected response).')
      setMonitors(j.monitors); setMonLoadError('')
    } catch { setMonLoadError('Could not load your monitors. Check your connection.') }
  }
  useEffect(() => { void Promise.resolve().then(loadMonitors) }, [])
  const [monBusy, setMonBusy] = useState(false)
  const [monCreated, setMonCreated] = useState('')
  const addMonitor = async (): Promise<boolean> => { if (query.trim().length < 3) return false; setMonError(''); let r: Response; try { r = await fetch('/api/monitors', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: query.trim(), ...(icp ? { icp: icp.icp } : {}) }) }) } catch { setMonError('Connection lost. We could not tell whether the monitor was created. Check the monitor list below before trying again.'); return false } const j = await r.json().catch(() => ({})); if (!r.ok) { setMonError(j.error === 'monitor_limit' ? `Your plan allows ${j.limit} monitors.` : j.error === 'interval_too_short' ? `The shortest interval on your plan is ${j.min} hours.` : j.error || 'Could not create the monitor'); return false } if (j.id === undefined || j.id === null || j.id === '') { setMonError('The server answered but did not confirm the monitor. Check the monitor list below before trying again.'); void loadMonitors(); return false } void loadMonitors(); return true }
  // "Monitor this search": saves the current search as a continuous monitor (POST /api/monitors), shown with the list below.
  const createMonitorFromSearch = async () => { if (monBusy) return; setMonBusy(true); setMonCreated(''); try { const ok = await addMonitor(); if (ok) setMonCreated(query.trim()) } finally { setMonBusy(false) } }
  const mutateMonitor = async (id: string, init: RequestInit, what: string) => {
    setMonError('')
    try {
      const r = await fetch(`/api/monitors/${id}`, init)
      if (!r.ok) { const j = await r.json().catch(() => ({})); setMonError(`Could not ${what} the monitor: ${j.error || `error ${r.status}`}. Try again.`) }
    } catch { setMonError(`Could not reach dazl, so the monitor may not have been ${what === 'delete' ? 'deleted' : 'changed'}. The list shows the confirmed state.`) }
    void loadMonitors()
  }
  const toggleMonitor = (id: string, enabled: boolean) => mutateMonitor(id, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) }, enabled ? 'resume' : 'pause')
  const removeMonitor = (id: string) => mutateMonitor(id, { method: 'DELETE' }, 'delete')
  const [csvBatch, setCsvBatch] = useState<CsvBatch | null>(null)
  const [csvNote, setCsvNote] = useState('')
  const [csvResumeError, setCsvResumeError] = useState('')
  const [csvInvalid, setCsvInvalid] = useState<ReturnType<typeof invalidImportRows>>([])
  const [csvBusy, setCsvBusy] = useState(false)
  const csvInput = useRef<HTMLInputElement>(null)
  const [csvRetry, setCsvRetry] = useState<File | null>(null)
  async function importCsv(file: File) {
    if (csvBusy) return
    setCsvNote(''); setCsvResumeError(''); setCsvInvalid([]); setCsvBusy(true)
    try {
      const text = await file.text().catch(() => null)
      if (text === null) { setCsvRetry(file); setCsvNote('Could not read the file. Try again or choose another file.'); return }
      const r = await fetch('/api/scan/csv', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ csv: text }) })
      const j: unknown = await r.json().catch(() => null)
      if (!r.ok) {
        const e = new HttpError(r.status, j)
        const note = e.message === 'waiting_list' ? WAITING_LIST_COPY : e.message === 'pro_only' ? `Bulk import is a Pro feature. ${proNote(billing)}` : e.message === 'no_api_key' ? 'Bulk import is not available right now. Try again later.' : e.message === 'No valid domains found' ? 'No valid domains found - enter one company domain per line.' : actionFailure('the file was imported', e)
        setCsvRetry(file)
        setCsvNote(note)
        if (record(j)) setCsvInvalid(invalidImportRows(j.invalid))
        return
      }
      if (!importReceipt(j) || (j.overflow && !count(j.max_domains))) throw new UnexpectedResponse()
      setCsvRetry(null)
      if (csvInput.current) csvInput.current.value = ''
      setCsvInvalid(invalidImportRows(j.invalid))
      setCsvNote(`${j.accepted} domain${j.accepted === 1 ? '' : 's'} imported${j.overflow ? `, first ${j.max_domains} only` : ''}. Each runs as one scan and counts toward your monthly scans.${typeof j.message === 'string' && j.message ? ` ${j.message}.` : ''}`)
      void pollCsv(j.batch_id)
    } catch (e) {
      setCsvRetry(file)
      setCsvNote(actionFailure('the file was imported', e))
    } finally { setCsvBusy(false) }
  }
  async function pollCsv(batchId: string) {
    const r = await fetch(`/api/scan/csv/${batchId}`).catch(() => null)
    const j: unknown = r?.ok ? await r.json().catch(() => null) : null
    if (isCsvBatch(j, batchId)) setCsvBatch(j)
  }
  const [cmtBatch, setCmtBatch] = useState<CommenterBatch | null>(null)
  const [cmtNote, setCmtNote] = useState('')
  const [cmtDeleteError, setCmtDeleteError] = useState('')
  const [cmtInvalid, setCmtInvalid] = useState<ReturnType<typeof invalidImportRows>>([])
  const [cmtBusy, setCmtBusy] = useState(false)
  const [cmtText, setCmtText] = useState('')
  const [cmtContext, setCmtContext] = useState('')
  async function importCommenters() {
    if (cmtBusy) return
    setCmtNote(''); setCmtDeleteError(''); setCmtInvalid([]); setCmtBusy(true)
    try {
      const r = await fetch('/api/scan/commenters', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ csv: cmtText, context: cmtContext }) })
      const j: unknown = await r.json().catch(() => null)
      if (!r.ok) {
        const e = new HttpError(r.status, j)
        setCmtNote(e.message === 'pro_only' ? `Commenter import is a Pro feature. ${proNote(billing)}` : actionFailure('the commenters were imported', e))
        if (record(j)) setCmtInvalid(invalidImportRows(j.invalid))
        return
      }
      if (!importReceipt(j) || (j.overflow && !count(j.max_profiles))) throw new UnexpectedResponse()
      setCmtInvalid(invalidImportRows(j.invalid))
      setCmtNote(`${j.accepted} ${j.accepted === 1 ? 'person' : 'people'} imported${j.overflow ? `, first ${j.max_profiles} only` : ''}. They are in the table below; company enrichment runs in the background.${j.mode === 'urls' ? ' Names guessed from the link are marked derived.' : ''}`)
      setCmtText(current => current === cmtText ? '' : current)
      void pollCommenters(j.batch_id)
    } catch (e) {
      setCmtNote(actionFailure('the commenters were imported', e))
    } finally { setCmtBusy(false) }
  }
  async function pollCommenters(batchId: string) {
    const r = await fetch(`/api/scan/commenters/${batchId}`).catch(() => null)
    const j: unknown = r?.ok ? await r.json().catch(() => null) : null
    if (isCommenterBatch(j, batchId)) setCmtBatch(j)
  }
  async function deleteCommenters() {
    if (!cmtBatch || cmtBusy) return
    setCmtBusy(true); setCmtDeleteError('')
    try {
      await requestJson(`/api/scan/commenters/${cmtBatch.batch_id}`, acknowledged, { method: 'DELETE', headers: { 'content-type': 'application/json' } })
      setCmtBatch(null); setCmtNote('Batch deleted - its leads and enrichments are gone.')
    } catch (e) {
      if (e instanceof HttpError && e.status === 404 && e.message === 'Not found') {
        setCmtBatch(current => current?.batch_id === cmtBatch.batch_id ? null : current)
        setCmtNote('That batch is no longer available in this workspace.')
      } else setCmtDeleteError(actionFailure('the batch was deleted', e))
    } finally { setCmtBusy(false) }
  }
  useEffect(() => { void fetch('/api/scan/commenters').then(r => r.ok ? r.json() : null).then((j: unknown) => {
    if (record(j) && isCommenterBatch(j.batch)) setCmtBatch(j.batch)
  }).catch(() => {}) }, [])

  async function resumeCsv() {
    if (!csvBatch || csvBusy) return
    setCsvBusy(true); setCsvResumeError('')
    try {
      const r = await fetch(`/api/scan/csv/${csvBatch.batch_id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      const body: unknown = await r.json().catch(() => null)
      if (!r.ok) {
        const j = record(body) ? { error: body.error, message: typeof body.message === 'string' ? body.message : '' } : {}
        setCsvResumeError(j.error === 'waiting_list' ? WAITING_LIST_COPY : j.error === 'quota_exceeded' ? 'Monthly scans are used up.' : j.error === 'batch_budget_unknown' ? (j.message || 'This batch cannot be resumed. Re-import the file to run the remaining domains.')
          : j.error === 'pro_only' ? `Bulk import is a Pro feature. ${proNote(billing)}` : j.error === 'no_api_key' ? 'Bulk import is not available right now. Try again later.'
            : actionFailure('the import resumed', new HttpError(r.status, body)))
        return
      }
      if (!isCsvBatch(body, csvBatch.batch_id)) throw new UnexpectedResponse()
      setCsvBatch(body)
    } catch (e) {
      setCsvResumeError(actionFailure('the import resumed', e))
    } finally { setCsvBusy(false) }
  }
  // The cards open on what is left to decide; a card moves to Approved once its email is approved in Outreach (#2611: a
  // written draft stays to decide) and a rejected one to Rejected (it leaves the list), with a one-line result above it.
  type LeadTab = 'review' | 'approved' | 'rejected' | 'research'
  const [selectedTab, selectTab] = useState<{ job: string | null; tab: LeadTab } | null>(null)
  // #1038: the list defaults to a dense table; the choice survives reloads like the sort does.
  // The lead opened beside the list (a link can carry it as ?lead=<id>); Escape closes it.
  const [openLead, setOpenLead] = useState<string | null>(() => { try { return typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('lead') : null } catch { return null } })
  const [visibleIds, setVisibleIds] = useState<string[]>([])
  const openLeadPanel = useCallback((id: string | null) => {
    setOpenLead(id)
    try { const u = new URL(window.location.href); if (id) u.searchParams.set('lead', id); else u.searchParams.delete('lead'); window.history.replaceState(null, '', u) } catch { /* the address just does not follow */ }
  }, [])
  const closeDetails = useCallback(() => {
    if (!openLead) return
    openLeadPanel(null)
    const row = document.querySelector<HTMLElement>(`[data-lead-id="${CSS.escape(openLead)}"] [data-testid="open-lead"]`)
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest' })
  }, [openLead, openLeadPanel])
  useEffect(() => {
    if (!openLead) return
    const esc = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return
      if (e.key === 'Escape') closeDetails()
    }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [openLead, closeDetails])
  const [cardResult, setCardResult] = useState<{ kind: 'approved' | 'rejected'; id: string; company: string; reason?: string } | null>(null)
  const [otherActiveJobId, setOtherActiveJobId] = useState<string | null>(null)
  const [otherActiveReadFailed, setOtherActiveReadFailed] = useState(false)
  const csvActive = !!csvBatch && ((csvBatch.counts.queued ?? 0) + (csvBatch.counts.running ?? 0) > 0)
  const activeBatchId = csvActive ? csvBatch?.batch_id : null
  useEffect(() => {
    if (!activeBatchId) return
    const t = setInterval(() => void pollCsv(activeBatchId), 5000)
    return () => clearInterval(t)
  }, [activeBatchId])

  const [hiddenCount, setHiddenCount] = useState(0)
  // The page's stored Find work email answers, read once with the leads (#1182): no per-lead GET on load.
  const [workEmailPage, setWorkEmailPage] = useState<{ providers: WorkEmailInitial['providers']; providers_by_lead?: Record<string, WorkEmailInitial['providers']>; lookups: Record<string, WorkEmailInitial['lookups']>; guesses?: Record<string, unknown> } | null>(null)
  // One empty list per page read: stable across re-renders, new on every refresh, so the panel keeps a click only until the next read
  // (shownWorkEmails, #1036 / #1250).
  const noLookups = useMemo<unknown[]>(() => (workEmailPage ? [] : []), [workEmailPage])
  const workEmailInitial = (leadId: string): WorkEmailInitial | undefined => workEmailPage ? { providers: workEmailPage.providers_by_lead?.[leadId] ?? workEmailPage.providers, lookups: workEmailPage.lookups[leadId] ?? noLookups, guesses: workEmailPage.guesses?.[leadId] ?? NO_GUESSES } : undefined
  const [showHidden, setShowHidden] = useState(false)
  const [showSeen, setShowSeen] = useState(false)
  const [contactMsg, setContactMsg] = useState<Record<string, string>>({})
  const [contactPending, setContactPending] = useState<Record<string, boolean>>({})
  const contactRequests = useRef(new Set<string>())
  async function contactAction(id: string, progress: string, action: () => Promise<string>) {
    if (contactRequests.current.has(id) || approvingRef.current.has(id)) return
    contactRequests.current.add(id)
    setContactPending(prev => ({ ...prev, [id]: true }))
    setContactMsg(prev => ({ ...prev, [id]: progress }))
    let message = 'Could not confirm the result. Refresh the lead and try again.'
    try { message = await action() } catch { /* Never report an uncertain action as successful. */ }
    finally {
      contactRequests.current.delete(id)
      setContactPending(prev => ({ ...prev, [id]: false }))
      setContactMsg(prev => ({ ...prev, [id]: message }))
    }
  }
  const decisionUpdates = useRef(new Map<string, Partial<Lead>>())
  // A poll started before a successful decision can still be in flight.
  // Preserve just the changed fields for that read. The next read is authoritative.
  function applyLeadDecision(leadId: string, change: Partial<Lead>) {
    if (jobIdRef.current !== jobId) return
    const updates = decisionUpdates.current
    updates.set(leadId, { ...updates.get(leadId), ...change })
    setLeads(rows => rows.map(l => l.id === leadId ? { ...l, ...change } : l))
  }
  function confirmReview(leadId: string) {
    return contactAction(leadId, 'Saving source confirmation…', async () => {
      const l = leads.find(row => row.id === leadId)
      if (!l || l.quarantined_at || currentView?.marked) return 'Refresh your list to check this lead.'
      const r = await fetch(`/api/leads/${leadId}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20000) })
      if (!r.ok || (await r.json())?.confirmed !== true) return 'Could not update your source confirmation. Refresh the lead and try again.'
      applyLeadDecision(leadId, { human_confirmed_at: Math.floor(Date.now() / 1000), human_confirmed_from: l.review_reason ?? 'legacy_currentness_review', review_reason: null, currentness_held: !!l.window_held || !!l.gate_held || !!uncheckableCause(l.review_reason) })
      return 'Source confirmed by you.'
    })
  }
  function withdrawConfirm(leadId: string) {
    return contactAction(leadId, 'Withdrawing source confirmation…', async () => {
      const l = leads.find(row => row.id === leadId)
      if (!l || l.quarantined_at) return 'Refresh your list to check this lead.'
      const r = await fetch(`/api/leads/${leadId}/confirm`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20000) })
      if (!r.ok || (await r.json())?.confirmed !== false) return 'Could not update your source confirmation. Refresh the lead and try again.'
      applyLeadDecision(leadId, { review_reason: l.human_confirmed_from === 'legacy_currentness_review' ? null : l.human_confirmed_from, human_confirmed_at: null, human_confirmed_from: null, currentness_held: l.confidence !== null || !!l.window_held || !!l.gate_held })
      return 'Source confirmation withdrawn.'
    })
  }
  // Quarantine (wrong company / wrong contact details): kept with its evidence, never drafted, sent or exported. Reversible.
  // The lead whose Reject was clicked: its optional reason row is open until confirmed or cancelled.
  const [rejecting, setRejecting] = useState<{ id: string; why: string } | null>(null)
  // #2591 row 6: whether the server offers LinkedIn drafts (off unless DAZL_LINKEDIN_DRAFTS=1), and the lead whose draft is open.
  const [linkedinDrafts, setLinkedinDrafts] = useState(false)
  const [linkedinDraftOpen, setLinkedinDraftOpen] = useState<string | null>(null)
  async function confirmReject() {
    if (!rejecting || contactPending[rejecting.id]) return
    const { id, why } = rejecting
    const lead = leads.find(l => l.id === id)
    if (await quarantine(id, false, rejectReason(why), lead && peopleSearchable(lead.review_reason) ? feedbackCode(why) : undefined)) {
      setRejecting(active => active?.id === id ? null : active)
      setCardResult({ kind: 'rejected', id, company: leads.find(l => l.id === id)?.company ?? 'This lead', reason: why.trim() || undefined })
    }
  }
  async function quarantine(leadId: string, release = false, reason = 'Wrong company or wrong contact details', feedbackReason?: string) {
    let saved = false
    await contactAction(leadId, release ? 'Restoring lead…' : 'Saving your decision…', async () => {
      const r = await fetch(`/api/leads/${leadId}/quarantine`, {
        method: release ? 'DELETE' : 'POST', headers: { 'content-type': 'application/json' },
        body: release ? '{}' : JSON.stringify(feedbackReason ? { reason, feedback_reason: feedbackReason } : { reason }),
        signal: AbortSignal.timeout(20000),
      })
      if (r.status === 400 && feedbackReason) return 'That reason doesn’t match this lead. Choose another reason or leave it blank.'
      if (r.status === 429) return 'Too many changes at once. Wait a minute and try again.'
      if (!r.ok || (await r.json())?.quarantined !== !release) return 'Couldn’t confirm the change. Refresh the lead before you try again.'
      if (jobIdRef.current !== jobId) return ''
      if (release) setCardResult(c => c?.id === leadId ? null : c)
      applyLeadDecision(leadId, { quarantined_at: release ? null : Math.floor(Date.now() / 1000), quarantine_reason: release ? null : reason })
      saved = true
      return ''
    })
    return saved
  }
  function findContact(leadId: string) {
    return contactAction(leadId, 'Searching the company website…', async () => {
      const r = await fetch(`/api/leads/${leadId}/find-contact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      const j = await r.json()
      if (!r.ok || !Number.isInteger(j?.found) || j.found < 0) {
        if (r.status === 409) return 'Confirm the source before searching for a contact.'
        if (r.status === 422) return 'No company website is available to search.'
        return 'Could not run the contact search. Please try again later.'
      }
      if (!await loadLeads()) return 'Search finished. Refresh the lead to see the result.'
      return j.found > 0 ? `Found ${j.found} published contact${j.found === 1 ? '' : 's'} on the company's own pages.` : 'No new published contact found on the pages checked.'
    })
  }
  // #1402: one missing field looked up again by reading the company's own website. Free; the server says so and charges nothing.
  function lookUpField(leadId: string, field: RerunField) {
    return contactAction(leadId, "Reading the company's own website…", async () => {
      const r = await fetch(`/api/leads/${leadId}/missing-field`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ field }) })
      const j = await r.json().catch(() => ({})) as { status?: string; value?: string | null; error?: string }
      if (r.status === 403) return 'Your role in this workspace cannot run lookups.'
      if (!r.ok) return [409, 422, 429, 503].includes(r.status) && typeof j.error === 'string' ? j.error : 'Could not run the lookup. Please try again later.'
      if (!await loadLeads()) return 'Lookup finished. Refresh the lead to see the result.'
      return lookupMessage(field, j.status, j.value)
    })
  }
  function domainReview(leadId: string, action: 'confirm' | 'withdraw', binding?: string) {
    return contactAction(leadId, 'Saving your website check…', async () => {
      const r = await fetch(`/api/leads/${leadId}/domain-review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, binding }) })
      const j = await r.json()
      if ((r.ok || j?.stale) && !await loadLeads()) return 'Refresh the lead to check the latest website status.'
      if (j?.stale) return 'This lead changed. Check the updated website before confirming.'
      if (!r.ok || j?.status !== (action === 'confirm' ? 'confirmed' : 'withdrawn')) return 'Could not confirm the website change. Refresh the lead and try again.'
      return action === 'confirm' ? 'Website confirmed by you.' : 'Website confirmation withdrawn.'
    })
  }
  // Approve on the card (approveLead, the Write a message button) is the existing Draft email action: it creates a draft
  // for review in Outreach and never sends, nor approves the lead (#2611). The server (createDraft) re-checks every
  // identity, quote, date and contact gate.
  // In flight: one request per click burst; after a failure the button comes back so the user can retry. written: a draft
  // made from this card this session, which keeps the button off while Outreach opens.
  const [approving, setApproving] = useState<Record<string, boolean>>({})
  const [written, setWritten] = useState<Record<string, boolean>>({})
  const approvingRef = useRef<Set<string>>(new Set())
  // Opening the draft is a full page load on purpose (Outreach reads message_id when it loads), so the address is made absolute.
  // likely: the person pressed "Draft to likely email": the draft is addressed to the worked-out address and waits for their review.
  async function approveLead(leadId: string, likely = false) {
    if (approvingRef.current.has(leadId) || contactRequests.current.has(leadId)) return
    approvingRef.current.add(leadId); setApproving(a => ({ ...a, [leadId]: true }))
    try { const id = await makeDraft(leadId, likely); if (id) { setWritten(a => ({ ...a, [leadId]: true })); window.location.assign(new URL(`/app/outreach?${jobId ? `job_id=${encodeURIComponent(jobId)}&` : ''}message_id=${encodeURIComponent(id)}`, window.location.origin).href) } }
    finally { approvingRef.current.delete(leadId); setApproving(a => ({ ...a, [leadId]: false })) }
  }
  // The list's bulk bar (#1038): Reject and Push to CRM only. Approving stays on the lead's own card, beside its proof
  // (owner decision 2026-12-12), so there is no bulk approve. No bulk endpoint: each selected lead goes through the same
  // single-lead request as its card (quarantine, CRM push), so the server checks sign-in, role, workspace and the lead itself every time.
  // A lead with a change already on its way is skipped rather than sent twice.
  async function bulkStep(leadId: string, run: () => Promise<BulkResult>): Promise<BulkResult> {
    if (approvingRef.current.has(leadId) || contactRequests.current.has(leadId)) return { ok: false, text: 'Another change to this lead is still being saved.' }
    contactRequests.current.add(leadId)
    try { return await run() } finally { contactRequests.current.delete(leadId) }
  }
  const bulkActions = {
    reject: (leadId: string, why = '') => bulkStep(leadId, async () => {
      const reason = rejectReason(why)
      const r = await rejectOne(leadId, reason, fetch, feedbackCode(why))
      if (r.ok) applyLeadDecision(leadId, { quarantined_at: Math.floor(Date.now() / 1000), quarantine_reason: reason })
      return { ...r, kind: 'reject' as const }
    }),
    ...(crmOn ? { push: (leadId: string) => bulkStep(leadId, () => pushOne(leadId)).finally(() => loadCrmStates([leadId])) } : {}),
  }
  async function makeDraft(leadId: string, likely = false): Promise<string | null> {
    const result = await requestDraft(leadId, likely)
    setDrafted(d => ({ ...d, [leadId]: result }))
    return result.id
  }

  // The account's plan, for showing only the imports it can use. Unknown (load failed) keeps them visible: the server
  // refuses a free account with pro_only either way.
  const [plan, setPlan] = useState<'free' | 'pro' | null>(null)
  // GetFoolish/dazl-qa#2: whether a plan can be bought (GET /api/usage billing_available); false until known
  const [billing, setBilling] = useState(false)
  // GetFoolish/dazl-qa#2 (owner decision 2026-12-08): whether this account already asked to be told when plans open, and the
  // address the box names, from the same usage read; null until it answers
  const [planInterest, setPlanInterest] = useState<PlanInterestState | null>(null)
  // Source availability (what a scan here can search, and why the rest cannot): operator switches, key state, socials.
  const [serverSrc, setServerSrc] = useState<ServerSources | null>(null)
  const [keyState, setKeyState] = useState<KeyState | null>(null)
  useEffect(() => { void fetch('/api/usage').then(r => r.ok ? r.json() : null).then(j => { if (j?.plan === 'free' || j?.plan === 'pro') setPlan(j.plan); if (j) { setKeyState({ has_key: j.has_key, trial: j.trial }); setBilling(j.billing_available === true); setPlanInterest(planInterestState(j)) } }).catch(() => {}) }, [])
  useEffect(() => { void fetch('/api/scan/sources').then(r => r.ok ? r.json() : null).then(j => { if (j) setServerSrc(j) }).catch(() => {}) }, [])

  useEffect(() => {
    if (!jobId || status === 'done' || status === 'failed' || statusError) return
    let stop = false
    let started = 0, accepted = 0
    const tick = async () => {
      const poll = ++started
      const r = await fetch(`/api/scan/status?job_id=${jobId}${passiveJob.current ? '&passive=1' : ''}`, { signal: AbortSignal.timeout(15000) }).catch(() => null)
      const s = r?.ok ? await r.json().catch(() => null) : null
      if (stop || poll < accepted) return
      // 404: this account cannot see that scan - terminal, say so and stop.
      if (r && r.status === 404) { accepted = poll; setStatusError('not_found'); return }
      // Network/5xx: the scan itself may be fine. Retry a few times, then surface a
      // status-load error with a retry affordance - never mark the scan failed.
      if (!validProgress(s, jobId)) {
        accepted = poll
        statusFails.current += 1
        if (statusFails.current >= statusFailLimit(status)) setStatusError('unavailable')
        return
      }
      accepted = poll
      statusFails.current = 0
      setSubmitted(s.job_id === jobId && typeof s.query === 'string' && s.query.trim()
        ? { job: jobId, audience: s.query, readHiring: plannerReadHiring(s), ...(s.icp && typeof s.icp === 'object' ? { profile: s.icp } : {}) } : null)
      const report = s.run_report?.at(-1)
      const notice = report?.attempt === s.attempts ? report?.market_notice : null
      setMarketNotice(typeof notice === 'string' ? { job: jobId, text: notice } : null)
      if (!stop) setZeroResultStatus((s.status === 'done' || (s.status === 'failed' && s.error === 'no_candidates')) && s.lead_count === 0 ? { jobId, scan: s } : null)
      const said = s.outcome as ScanOutcome | null | undefined
      setOutcomeNotes({ job: jobId, freeSearchKept: s.status === 'failed' && said?.free_search_kept === true, wordings: s.status === 'done' ? said?.wordings ?? null : null })
      setClarification(jobId && s.status === 'failed' && s.error === 'buyer_intent_unresolved' && typeof s.query === 'string'
        ? { job: jobId, query: s.query } : null)
      setStatus(s.status); setLive(s.status === 'running' && s.live && typeof s.live === 'object' ? s.live as LiveProgress : null); setEnrichInterrupted(s.enrichment?.state === 'interrupted'); setEmptyReason(typeof s.empty_reason === 'string' ? s.empty_reason : null); setCapacityNote(typeof s.capacity_note === 'string' ? { job: jobId!, text: s.capacity_note } : null); setStopRefusalReason(typeof s.stop_refusal_reason === 'string' ? s.stop_refusal_reason : null); setJobError(s.error ?? ''); setFailedRefusal(s.status === 'failed' ? (s.outcome as ScanOutcome | null)?.refusal ?? null : null); setSpendLimit(s.status === 'failed' && (s.outcome as ScanOutcome | null)?.spend_limit === true); setDoneNotice(doneNotice(s)); setLeadsSoFar(s.lead_count ?? 0); setProgress(Array.isArray(s.progress) ? s.progress : null); setStartedAt(typeof s.running_since === 'number' ? s.running_since : null); setLastProgressAt(typeof s.last_progress_at === 'number' ? s.last_progress_at : null); setCreatedAt(s.created_at ?? null); setAttempt(s.attempts ? [s.attempts, s.max_attempts ?? 3] : null); setNow(Math.floor(Date.now() / 1000))
      setQuality(s.quality ?? null); setCost(s.cost ?? null); setProviderIssues(Array.isArray(s.provider_issues) ? s.provider_issues : null); setProviderIssuesUnknown(s.provider_issues === null)
      if (s.icp) setIcp({ icp: s.icp, source: s.icp_source, websiteReview:s.website_profile_review === 'confirmed', query: typeof s.query === 'string' ? s.query : null })
      // #1095: a search restored after linking Google stays in the box even when the open job has its own query
      if (typeof s.query === 'string' && s.query && queryShownFor.current !== jobId) { queryShownFor.current = jobId; setQuery(s.query) } // only the first job load after a restore keeps the restored search
    }
    void tick() // immediate first check: a done deep link must not sit on a loading state for a full interval
    const t = setInterval(tick, scanPollMs(status))
    return () => { stop = true; clearInterval(t) }
  }, [jobId, status, statusError])

  const leadIdsRef = useRef<string[]>([])
  const jobIdRef = useRef<string | null>(null)
  useLayoutEffect(() => { jobIdRef.current = jobId; leadIdsRef.current = leads.map(l => l.id) })
  // One request per job and filter, including the final poll, manual retries and
  // post-action refreshes. A stale response must never replace another job’s rows.
  const leadRead = useRef<{
    jobId: string; showHidden: boolean; controller: AbortController
    pending?: Promise<boolean>; outcome?: 'partial' | 'complete' | 'error'; finished?: boolean
  } | null>(null)
  const [leadReadError, setLeadReadError] = useState<{ jobId: string; showHidden: boolean; retrying: boolean } | null>(null)
  useLayoutEffect(() => {
    if (!jobId) return
    const controller = new AbortController()
    leadRead.current = { jobId, showHidden, controller }
    return () => { controller.abort(); leadRead.current = null }
  }, [jobId, showHidden])

  const loadLeads = useCallback(async (reason: 'initial' | 'poll' | 'final' | 'retry' | 'change' = 'change'): Promise<boolean> => {
    const read = leadRead.current
    if (!jobId || read?.jobId !== jobId || read.showHidden !== showHidden) return false
    const { signal } = read.controller
    // A read that started before a contact change cannot confirm that change.
    if (reason === 'change' && read.pending) await read.pending
    if (signal.aborted) return false
    if (read.pending) return read.pending
    decisionUpdates.current = new Map()
    const fetchRows = async () => {
      try {
        const response = await fetch(`/api/leads?job_id=${jobId}${showHidden ? '&all=1' : ''}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        })
        if (!response.ok) throw new Error('lead read failed')
        const j = await response.json()
        if (signal.aborted) return false
        if (j?.job_id !== jobId || !Array.isArray(j.leads) || !j.leads.every(validLeadRow) ||
            (j.status != null && !['pending', 'running', 'enriching', 'done', 'failed'].includes(j.status)) ||
            (j.hidden_count != null && (!Number.isInteger(j.hidden_count) || j.hidden_count < 0)) ||
            (j.held != null && (!Array.isArray(j.held) || !j.held.every((row: { id?: unknown }) => typeof row?.id === 'string'))) ||
            (j.work_email != null && !j.work_email.lookups)) throw new Error('invalid lead results')
        const partial = j.status != null && j.status !== 'done' && j.status !== 'failed'
        if (partial && (reason === 'final' || (read.finished && (reason === 'retry' || reason === 'change')))) {
          throw new Error('incomplete lead results')
        }
        read.outcome = partial ? 'partial' : 'complete'
        setLeadReadError(null)
        const decisions = decisionUpdates.current
        setLeads(decisions.size ? j.leads.map((l: Lead) => ({ ...l, ...decisions.get(l.id) })) : j.leads)
        setHeldView({ jobId, items: j.held ?? [] }); setHiddenCount(j.hidden_count ?? 0); setWorkEmailPage(j.work_email ?? null); setLinkedinDrafts(j.linkedin_drafts === true)
        setResultView({ jobId, showHidden, partial, workspace: typeof j.workspace_id === 'string' ? j.workspace_id : null, counts: j.company_first_counts ?? null, marked: j.company_first === true || j.company_first_counts != null, discover: j.discover_counts ?? null })
        trackClient('leads_shown', { count: j.leads.length, job_id: jobId })
        return true
      } catch {
        if (!signal.aborted) {
          read.outcome = reason === 'poll' ? 'partial' : 'error'
          setLeadReadError({ jobId, showHidden, retrying: false })
        }
        return false
      }
    }
    read.pending = fetchRows().finally(() => { read.pending = undefined })
    return read.pending
  }, [jobId, showHidden])

  useEffect(() => {
    const read = leadRead.current
    if (!read) return
    if (status === 'done' || status === 'failed') {
      read.finished = true
      // A deep link reads status and leads together. Reuse a complete response
      // and fetch again only if the first read was still an in-progress snapshot.
      const finish = async () => {
        if (read.pending) await read.pending
        if (!read.controller.signal.aborted && (!read.outcome || read.outcome === 'partial')) await loadLeads('final')
      }
      void finish()
      return
    }
    const tick = () => { void loadLeads(status === 'loading' ? 'initial' : 'poll') }
    tick()
    const timer = setInterval(tick, scanPollMs(status))
    return () => clearInterval(timer)
  }, [status, loadLeads])
  // Interrupted enrichment lookups (a rate limit or crash left the outcome unknown): nothing retried itself, so a
  // lookup that may have been charged is never re-billed on its own. The owner retries each one explicitly, with
  // the cost and limits stated next to the button (GET /api/enrich/held -> costText).
  const [heldEnrich, setHeldEnrich] = useState<{ leadId: string; company: string; provider: 'apollo' | 'pdl'; step: 'org' | 'people' | 'legacy'; since: number; costText: string; retryable?: boolean }[]>([])
  const [retryingEnrich, setRetryingEnrich] = useState<string | null>(null)
  const loadHeldEnrich = () => fetch('/api/enrich/held').then(r => r.ok ? r.json() : null).then(j => { if (j) setHeldEnrich(j.held ?? []) }).catch(() => {})
  useEffect(() => { void loadHeldEnrich() }, [])
  // One button per held item: the action is scoped to exactly that provider+step, whose cost/limits are the
  // costText shown beside it - retrying Apollo never releases or runs a PDL lookup.
  const retryEnrich = async (h: { leadId: string; provider: 'apollo' | 'pdl'; step: 'org' | 'people' | 'legacy' }) => {
    const k = `${h.leadId}:${h.provider}:${h.step}`
    setRetryingEnrich(k)
    const r = await fetch(`/api/leads/${h.leadId}/enrich-retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: h.provider, step: h.step }) }).catch(() => null)
    setRetryingEnrich(null)
    if (r?.ok) { void loadHeldEnrich(); void loadLeads() }
  }
  // The Review drafts bar: this scan's unsent emails by state (drafts to review, approved not sent), read back from
  // Outreach so it survives a reload and counts drafts made with Draft email too. Read-only; null when it could not load.
  const [scanDrafts, setScanDrafts] = useState<{ drafts: number; approved: number } | null>(null)
  // Leads of this scan whose email was approved in Outreach (the Approved tab and count) and those with only a draft (#2611);
  // null when this scan's emails could not be read.
  const [scanEmails, setScanEmails] = useState<{ drafted: Set<string>; approved: Set<string> } | null>(null)
  // Read from this scan's campaign record (GET /api/campaigns/<job>: every email made from this scan's leads, no cap),
  // not the account-wide Outreach list, which holds only the newest 200 and can miss an older scan's drafts.
  const loadScanDrafts = async () => {
    const id = jobIdRef.current
    const r = id ? await fetch(`/api/campaigns/${id}`).catch(() => null) : null
    const j = r?.ok ? await r.json().catch(() => null) : null
    setScanDrafts(j?.messages ? scanCounts(j.messages, leadIdsRef.current) : null)
    setScanEmails(Array.isArray(j?.messages) ? leadEmailStates(j.messages, leadIdsRef.current) : null)
  }
  const leadKey = leads.map(l => l.id).join(',')
  useEffect(() => { if (leadKey) void loadScanDrafts() }, [leadKey])
  useEffect(() => { fetch('/api/crm').then(r => r.ok ? r.json() : null).then(j => setCrmOn(!!j?.configured)).catch(() => {}) }, [])
  const loadWatches = async () => {
    const r = await fetch('/api/watch', { signal: AbortSignal.timeout(10_000) }).catch(() => null)
    const j = r?.ok ? await r.json().catch(() => null) : null
    if (!j) return null
    setWatches(j.watches ?? [])
    const interval = Number.isSafeInteger(j.saved_play_interval_s) && j.saved_play_interval_s > 0 ? j.saved_play_interval_s : null
    setSavedPlayInterval(interval)
    return interval
  }
  useEffect(() => { queueMicrotask(() => { void loadWatches() }) }, [status])
  // Deep link: /app/leads?job_id=... (watch cards link here to show a past watch run).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const id = params.get('job_id')
    if (id !== null && !/^[a-f0-9]{24}$/.test(id)) {
      queueMicrotask(() => { setInvalidSearchLink(true); setOpenLead(null) })
      return
    }
    if (id && /^[a-f0-9]{24}$/.test(id)) {
      const previous = params.get('retry_of')
      passiveJob.current = params.get('passive') === '1'
      queueMicrotask(() => {
        setJobId(id); setStatus('loading')
        if (params.has('lead')) setShowSeen(true)
        // #1711: a link followed inside the app (a row on the ready list) renders this page before the router writes the
        // new address, so openLead's first read saw the old one. Here, after mount, the address is the link's.
        const lead = params.get('lead')
        if (lead) setOpenLead(lead)
        if (previous && previous !== id && /^[a-f0-9]{24}$/.test(previous)) setRetryOf(previous)
      })
    }
  }, [])
  // The address bar names the job on screen. A fresh scan started from an older scan's URL used to leave that old
  // job_id in the bar, so a refresh, copy or reopen showed the old result. Rewrite it in place (no navigation, no
  // fetch) whenever the viewed job changes; 'passive' belongs to the job it was opened with, so it is dropped then.
  useEffect(() => {
    if (!jobId) return
    const url = new URL(window.location.href)
    if (url.searchParams.get('job_id') === jobId) return
    if (invalidSearchLink) {
      url.searchParams.delete('lead')
      url.searchParams.delete('retry_of')
      url.searchParams.delete('latest')
    }
    url.searchParams.set('job_id', jobId); url.searchParams.delete('passive')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  }, [jobId, invalidSearchLink])
  const watchReq = async (body: Record<string, unknown>) => {
    setWatchNote('')
    const r = await fetch('/api/watch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
    const j = r ? await r.json().catch(() => null) : null
    if (!r?.ok) { setWatchNote(j?.error ?? 'Could not update the watch.'); return }
    if (j?.error) setWatchNote(j.error)
    await loadWatches()
  }
  async function saveRepeatingPlay(query: string, profile: unknown) {
    setCheckingRepeat(true)
    setWatchNote('')
    try {
      const [preview, interval] = await Promise.all([readPlayPreview(), savedPlayInterval ?? loadWatches()])
      if (!preview || !interval) {
        setWatchNote('Could not check the next run or search allowance. Try again.')
        return
      }
      const at = previewWatchTime(preview.now, interval)
      const allowance = playAllowance(preview.usage, interval === 86400)
      if (!window.confirm(playConfirmation(query, whenOf(at), allowance, 'Save'))) return
      await watchReq({ query, icp: profile, next_run_at: at })
    } finally { setCheckingRepeat(false) }
  }
  const [ready, setReady] = useState<HomeReady | 'failed' | null>(null)
  const [, setLeadRowTotal] = useState<{ count: number; days: number } | 'failed' | null>(null)
  const completedSearch = status === 'done' ? jobId : null
  useEffect(() => {
    const request = new AbortController()
    void fetch('/api/home/ready', { signal: AbortSignal.any([request.signal, AbortSignal.timeout(20000)]) })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status))
        const result: HomeReady = await response.json()
        if (!Number.isFinite(result?.ready) || !Number.isFinite(result.judged) ||
          !Number.isFinite(result.window_days) || !Array.isArray(result.scans)) throw new Error('shape')
        if (!request.signal.aborted) setReady(result)
      })
      .catch(() => { if (!request.signal.aborted) setReady('failed') })
    void fetch('/api/home/results', { signal: AbortSignal.any([request.signal, AbortSignal.timeout(20000)]) })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status))
        const result: HomeResults = await response.json()
        if (!Number.isFinite(result?.tiles?.leads) || !Number.isFinite(result?.window_days)) throw new Error('shape')
        if (!request.signal.aborted) setLeadRowTotal({ count: result.tiles.leads, days: result.window_days })
      })
      .catch(() => { if (!request.signal.aborted) setLeadRowTotal('failed') })
    return () => request.abort()
  }, [completedSearch])
  const [pastJobs, setPastJobs] = useState<JobSummary[] | null>(null)
  // Past scans list 20 searches a page (GET /api/scan/jobs); olderJobs says whether older ones remain and how their read went.
  const [olderJobs, setOlderJobs] = useState<'none' | 'more' | 'loading' | 'failed'>('none')
  // The current split of the searches older pages added, read with them (GET /api/campaigns?view=history&before=); null = that
  // read failed, so the card says it is as recorded without claiming Campaigns does not list it.
  const [olderRuns, setOlderRuns] = useState<Map<string, CampaignRun | null>>(new Map())
  // Bumped by every first-page read: an older page asked for the list before it is dropped, never appended to the new one.
  const historyRead = useRef(0)
  const olderReading = useRef(false)
  // #1136: each past scan's current status (the Campaigns card's: leads as they stand now), by scan id; 'failed' = the read
  // failed, so the cards say their counts are as recorded when the scan finished
  const [currentRuns, setCurrentRuns] = useState<Map<string, CampaignRun> | 'failed' | null>(null)
  // History: a returning user picks a past scan explicitly - nothing autoselects, so an
  // older job or a test fixture can never silently become the default view.
  useEffect(() => {
    if (jobId) return
    historyRead.current += 1
    // a read that hangs is a failed read (the cards then say they are as recorded), never a page stuck on "checking"
    void fetch('/api/campaigns?view=history', { signal: AbortSignal.timeout(20000) }).then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then(j => { if (!Array.isArray(j?.campaigns)) throw new Error('shape'); setCurrentRuns(new Map((j.campaigns as CampaignRun[]).map(c => [c.id, c]))) })
      .catch(() => setCurrentRuns('failed'))
    void fetch('/api/scan/jobs').then(r => r.ok ? r.json() : null).then(j => { if (j) {
      const jobs: JobSummary[] = j.jobs ?? []
      setPastJobs(jobs)
      setOlderRuns(new Map())
      setOlderJobs(j.more === true ? 'more' : 'none')
      // A scan that is still queued/running is the one exception to "nothing autoselects": a reload or a
      // return from Home must show its progress and Stop control, not an enabled Find leads button.
      const active = jobs.find(x => !x.csv_domain && (x.status === 'pending' || x.status === 'running' || x.status === 'enriching'))
      const params = new URLSearchParams(window.location.search)
      // The jobs request can resolve after the requested job has opened.
      const requested = params.get('job_id') ?? ''
      const viewing = viewedJob.current || (/^[a-f0-9]{24}$/.test(requested) ? requested : '')
      if (viewing) {
        setOtherActiveJobId(active && active.id !== viewing ? active.id : null)
        return
      }
      if (active) { passiveJob.current = params.get('passive') === '1'; setJobId(active.id); setStatus(active.status) }
      // The sidebar's "Leads" link (?latest=1) is the user explicitly asking for their newest leads: open the newest own,
      // finished, non-test scan that saved any. No such scan => stay on Plays.
      else if (!params.has('job_id') && params.get('latest') === '1') {
        const newest = jobs.find(x => !x.csv_domain && !x.test_only && (x.status === 'done' || x.status === 'failed') && x.lead_count > 0)
        if (newest) window.location.replace(`/app/leads?job_id=${newest.id}`)
      }
    } }).catch(() => {})
  }, [jobId])
  // The page after the last card shown, by its search id, so a search started meanwhile neither repeats nor shifts a card.
  const showOlderJobs = async () => {
    const last = pastJobs?.at(-1)
    if (!last || olderReading.current) return
    olderReading.current = true
    const read = historyRead.current
    setOlderJobs('loading')
    try {
      const before = encodeURIComponent(last.id)
      const [j, runs] = await Promise.all([
        fetch(`/api/scan/jobs?before=${before}`).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch(`/api/campaigns?view=history&before=${before}`, { signal: AbortSignal.timeout(20000) }).then(r => r.ok ? r.json() : null).catch(() => null),
      ])
      // the list reloaded meanwhile: its own read sets the button; one that failed leaves it ready to try again, not loading
      if (read !== historyRead.current) { setOlderJobs(state => state === 'loading' ? 'more' : state); return }
      if (!Array.isArray(j?.jobs)) { setOlderJobs('failed'); return }
      const older = j.jobs as JobSummary[]
      const current = Array.isArray(runs?.campaigns) ? new Map((runs.campaigns as CampaignRun[]).map(c => [c.id, c])) : null
      setOlderRuns(known => {
        const next = new Map(known)
        if (current) for (const [id, run] of current) next.set(id, run)
        else for (const job of older) next.set(job.id, null)
        return next
      })
      setPastJobs(listed => {
        const ids = new Set((listed ?? []).map(job => job.id))
        return [...(listed ?? []), ...older.filter(job => !ids.has(job.id))]
      })
      setOlderJobs(j.more === true ? 'more' : 'none')
    } finally {
      olderReading.current = false
    }
  }
  useEffect(() => {
    if (!otherActiveJobId) return
    const controller = new AbortController()
    const read = (url: string) => fetch(url, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)]),
    }).catch(() => null)
    let reading = false
    const timer = setInterval(async () => {
      if (reading) return
      reading = true
      try {
        const response = await read(`/api/scan/status?job_id=${otherActiveJobId}&readonly=1`)
        let status = response?.ok ? (await response.json().catch(() => null))?.status : null
        if (!status && response?.status !== 404 && !controller.signal.aborted) {
          const history = await read('/api/scan/jobs')
          const jobs = history?.ok ? (await history.json().catch(() => null))?.jobs : null
          status = Array.isArray(jobs) ? jobs.find(job => job.id === otherActiveJobId)?.status : null
        }
        if (controller.signal.aborted) return
        setOtherActiveReadFailed(!status && response?.status !== 404)
        if (response?.status === 404 || status === 'done' || status === 'failed') {
          setOtherActiveJobId(current => current === otherActiveJobId ? null : current)
        }
      } finally {
        reading = false
      }
    }, 5000)
    return () => { clearInterval(timer); controller.abort() }
  }, [otherActiveJobId])
  // Restore the last profile so a reload never loses it (item: ICP persistence).
  useEffect(() => {
    if (viewedJob.current) return
    void fetch('/api/scan/latest').then(r => r.ok ? r.json() : null).then(j => {
      if (!j) return
      // Either order of responses: a job is being viewed (adopted, or named by the URL) => keep ITS query and profile.
      if (viewedJob.current || /^[a-f0-9]{24}$/.test(new URLSearchParams(window.location.search).get('job_id') ?? '')) return
      if (j.query) setQuery(q => q || j.query)
      if (j.icp) setIcp({ icp: j.icp, source: j.icp_source ?? 'user', query: typeof j.query === 'string' ? j.query : null })
    }).catch(() => {})
  }, [])

  const core = coreSources(serverSrc, keyState)

  const readError = leadReadError?.jobId === jobId && leadReadError.showHidden === showHidden ? leadReadError : null
  const saved = leadsSoFar > 0 || leads.length > 0 || (!!currentView && hiddenCount > 0)
  const recovery = interruptedSearch(status, stopReason, saved)
  const finished = status === 'done' || status === 'failed'
  const awaitingResults = !!jobId && statusError !== 'not_found' && (
    !!readError || (finished && (!currentView || currentView.partial || currentView.showHidden !== showHidden))
  )
  const showResultActions = !jobId || (currentView !== null && leads.length > 0) || (!statusError && (status === 'done' || status === 'failed'))
  // #1238/#1062/#1620: an older-engine search's count line is its Campaigns card's split of the leads as they stand now (lib/scan/leads-view.ts
  // scanCountTags), read from the same GET /api/campaigns?view=history as the Leads history. null split = not read: the recorded funnel, marked.
  const [currentSplit, setCurrentSplit] = useState<{ jobId: string; split: CurrentScanSplit | null } | null>(null)
  const splitFor = currentView && !currentView.discover && !currentView.marked && status === 'done' ? jobId : null
  useEffect(() => {
    if (!splitFor) return
    let live = true
    void fetch('/api/campaigns?view=history', { signal: AbortSignal.timeout(20000) }).then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then(j => { const c = Array.isArray(j?.campaigns) ? (j.campaigns as (CurrentScanSplit & { id: string })[]).find(x => x.id === splitFor) : undefined; if (live) setCurrentSplit({ jobId: splitFor, split: c && c.discovery && c.qualification ? c : null }) })
      .catch(() => { if (live) setCurrentSplit({ jobId: splitFor, split: null }) })
    return () => { live = false }
  }, [splitFor])
  const countLine = quality ? scanCountTags(quality, currentSplit?.jobId === jobId ? currentSplit.split : null) : null
  const unconfirmedTiming = leads.filter(isUnconfirmedTimingResearch)
  const unconfirmedIds = new Set(unconfirmedTiming.map(l => l.id))
  const readyCandidates = leads.filter(l => !unconfirmedIds.has(l.id))
  // #1238: repeats are collapsed only when something new remains (lib/scan/leads-view.ts visibleReadyLeads)
  const decisionLeads = visibleReadyLeads(readyCandidates, showSeen).sort((a, b) => discoverHeatRank(a) - discoverHeatRank(b))
  // The READY badge and count require published work email with positive routing; manual routes get their own line.
  const routes = readyRoutes(leads)
  const readyToContact = routes.ready
  const routesLine = readyRoutesLine(routes)
  const roleUnconfirmed = leads.filter(l => !l.quarantined_at && discoverRoleUnconfirmed(l) !== null).length   // a contact, but nothing confirms they buy
  const likelyReady = leads.filter(l => !l.quarantined_at && discoverLikelyReady(l)).length   // counted apart: never added to the verified number
  const zeroResultScan = zeroResultStatus?.jobId === jobId && zeroResultStatus?.scan.status === status ? zeroResultStatus.scan : null
  // A rejected lead leaves whichever list it was in and is found, with Undo, under Rejected: also one that was only research (#2256).
  const kept = (l: Lead) => !l.quarantined_at
  const rejectedHeld = leads.filter(l => !kept(l) && (!!l.review_reason || unconfirmedIds.has(l.id)))
  const reviewSplit = reviewListSplit(leads.filter(kept))
  const researchLeads = [...reviewSplit.research, ...unconfirmedTiming.filter(kept)]
  // A published office contact is useful even without a dated event. Keep
  // these rows out of every approval count, draft path and ready signal.
  const researchContacts = unconfirmedTiming.filter(l => kept(l) && hasResearchContact(l))
  const researchIds = new Set(researchContacts.map(l => l.id))
  const { noEvent, other: remainingResearch } = splitNoEvent(researchLeads.filter(l => !researchIds.has(l.id)))
  const visibleLeads = [...decisionLeads, ...researchContacts, ...rejectedHeld]
  const chosen = selectedTab?.job === jobId ? selectedTab.tab : null
  // A saved search may have office numbers but no ready buyer. Start
  // on those results without ever changing the user's own tab selection.
  const startInResearch = !chosen && !openLead && researchContacts.length > 0 &&
    (!decisionLeads.length || (status === 'done' && !readyToContact && !decisionLeads.some(l => {
      const contact = resultContacts(l)
      return contact.email || contact.lines.length
    })))
  const leadTab: LeadTab = chosen === 'research' || (researchContacts.length > 0 && (researchIds.has(openLead ?? '') ||
    startInResearch)) ? 'research'
    : chosen === 'approved' || chosen === 'rejected' ? chosen : 'review'
  const repeats = readyRepeats(readyCandidates)
  const savedLink = leads.length > 0 || (currentView && hiddenCount > 0)
    ? <a className="btn-ghost btn-sm" href="#saved-leads">Review saved leads</a>
    : null
  function stopped(kept: number) {
    if (jobIdRef.current !== jobId) return
    setStatusError(null)
    setStatus(kept ? 'done' : 'failed')
    setJobError(kept ? 'stopped_early' : 'cancelled')
    setLeadsSoFar(kept)
    if (kept) setDoneNotice({ kind: 'partial', label: 'You stopped this search', detail: `We kept ${kept === 1 ? 'one lead' : `${kept} leads`}. Review the saved results below.` })
  }

  const panelLead = openLead ? visibleLeads.find(l => l.id === openLead) ?? null : null
  function switchTab(tab: LeadTab) {
    // A decision can move the open company to another tab. Keep it open
    // when following that decision, and dismiss it when leaving its list.
    const current = panelLead && (panelLead.quarantined_at ? 'rejected' : researchIds.has(panelLead.id)
      ? 'research' : scanEmails?.approved.has(panelLead.id) ? 'approved' : 'review')
    if (current !== tab) openLeadPanel(null)
    selectTab({ job: jobId, tab })
  }
  const panelId = panelLead?.id
  const panelIndex = panelId ? visibleIds.indexOf(panelId) : -1
  useLayoutEffect(() => {
    if (!panelId) return
    const panel = document.querySelector<HTMLElement>('[data-testid="lead-panel"]')
    if (!panel) return
    panel.scrollTop = 0
    if (!panel.contains(document.activeElement) || document.activeElement?.matches(':disabled')) {
      panel.querySelector<HTMLButtonElement>('[data-testid="lead-panel-close"]')?.focus({ preventScroll: true })
    }
  }, [panelId])
  // The whole of one lead (who, proof, contact, every action). The list shows one line per lead; this opens beside it.
  const leadCard = (l: (typeof visibleLeads)[number]) => (
          <div key={l.id} className="lead-card-row p-4 sm:p-5 text-sm bg-[var(--panel)] hover:bg-white transition-colors">
            {(() => {
              const c = leadCardSummary(l, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '')
              const timing = l.timing === 'proof_backed' ? timingHeadline({ timing: l.timing }) : c.timing
              // #1037: the person to contact, on the row itself (lib/people/lead-person.ts); null = "No buyer named yet".
              const lp = leadPerson(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '', undefined, identityOf({ id: l.id, contact: l.contact }, l.enrichments ?? []))
              const contactLine = l.legacy_alternate_email ? `Published alternate: ${l.legacy_alternate_email}` : lp ? c.contact : c.contactNoPerson
              const email = emailsInText(contactLine ?? '')[0]
              const discovered = discoverContact(l)?.email
              const citedContact = !isDiscoverLead(l) && l.contact_context && publishedEmail(l) === email?.toLowerCase()
                ? { ...l, evidence_excerpt: l.contact_context.excerpt, source_url: l.contact_context.source_url }
                : null
              const emailSource = email && (discovered?.address === email ? discovered.source
                : displayedEmailSource(l, email.toLowerCase()) || (citedContact && displayedEmailSource(citedContact, email.toLowerCase())))
              const visibleLine = email && !emailSource ? contactLine?.slice(0, contactLine.indexOf(email)).replace(/ - $/, '').trim() : contactLine
              const recipient = isDiscoverLead(l) ? discovered?.address : publishedEmail(l)
              const approval = c.approve.ok && (!emailSource || email.toLowerCase() !== recipient?.toLowerCase())
                ? { ok: false as const, reason: l.legacy_alternate_email ? 'The original draft address cannot receive mail.'
                  : 'The recipient needs a visible email source before you can approve.' }
                : !c.approve.ok && l.legacy_alternate_email
                  ? { ...c.approve, reason: c.approve.reason.replace(/^This address /, 'The original draft address ') }
                  : c.approve
              return <div data-testid="lead-card">
                <LeadHeatBadge lead={l} badgeOnly />
                {/* Below sm the actions sit under the identity so the company, contact and any warning get the full width. */}
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex items-start gap-3 min-w-0">
                  <Avatar name={c.company} size={40} />
                  <div className="min-w-0 break-words">
                    <h2 className="lead-company font-semibold text-base leading-tight"><LeadCompanyName lead={l} name={c.company} />{!!l.watch_new && <>{' '}<span className="ml-1"><Pill tone="mint">new</Pill></span></>}{l.quarantined_at && <>{' '}<span className="ml-1"><Pill tone="pink">Rejected</Pill></span></>}{!l.quarantined_at && scanEmails?.approved.has(l.id) && <>{' '}<span className="ml-1"><Pill tone="mint">Approved</Pill></span></>}{!l.quarantined_at && scanEmails?.drafted.has(l.id) && <>{' '}<span className="ml-1"><Pill>Draft written</Pill></span></>}</h2>
                    {/* #1037: the person to contact, on the row itself (name, title, LinkedIn or source), or plainly none yet. */}
                    {/* A public request post has no named buyer or work email to find: the row says how to answer the post instead. */}
                    {discoverRequestReply(l) ? <RequestReply lead={l} /> : <>
                    <PersonWithProvenance p={lp} signalSource={l.source_url} nameOnly={!lp && onlyNameOnlyRows(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '')} />
                    <div className="text-[var(--ink-2)] text-xs mt-0.5">{!lp || visibleLine !== `${lp.name}, ${lp.title}` ? visibleLine || (c.mainLineOnly ? null : stillResearching(l.enrichments) ? STILL_RESEARCHING_LINE : 'No contact found yet') : null}{emailSource ? <> · <EmailSourceLink url={emailSource} /></> : !l.quarantined_at && (l.company_first_published_email?.display_only ? <PublishedEmailProvenance lead={l} /> : <div>Published work email unavailable</div>)}<LikelyEmailProvenance lead={l}/></div>
                    </>}
                  </div>
                  </div>
                  {!l.quarantined_at && <div className="flex flex-wrap gap-2 min-w-0 pl-[52px] sm:pl-0 sm:shrink-0" data-testid="card-actions">
                    {c.approve.ok && <button onClick={() => approveLead(l.id)} disabled={!approval.ok || !!approving[l.id] || !!written[l.id]} title={approval.ok ? 'Creates a draft for you to review in Outreach. Nothing is sent.' : approval.reason} className="btn-primary btn-sm"><Icon name="check" className="w-3.5 h-3.5" />{approving[l.id] ? 'Writing…' : 'Write a message'}</button>}
                    {c.linkedin && (!approval.ok || !discoverHeat(l)) && <a data-testid="reach-linkedin" className="btn-primary btn-sm" href={c.linkedin.profile} target="_blank" rel="noopener noreferrer nofollow" title={`Opens ${c.linkedin.name}'s LinkedIn profile in a new tab. You send the message yourself; dazl sends nothing.`}><Icon name="link" className="w-3.5 h-3.5" />Message on LinkedIn</a>}
                    {c.linkedin && linkedinDrafts && (!approval.ok || !discoverHeat(l)) && <button type="button" data-testid="draft-linkedin" className="btn-ghost btn-sm" aria-expanded={linkedinDraftOpen === l.id} onClick={() => setLinkedinDraftOpen(linkedinDraftOpen === l.id ? null : l.id)} title="Writes a connection note and a message for you to copy. dazl sends nothing on LinkedIn.">Draft for LinkedIn</button>}
                    <button disabled={!!contactPending[l.id]} onClick={() => setRejecting(rejecting?.id === l.id ? null : { id: l.id, why: '' })} aria-expanded={rejecting?.id === l.id} className="btn-ghost btn-sm"><Icon name="x" className="w-3.5 h-3.5" />Reject</button>
                  </div>}
                </div>
                {rejectForm(l)}
                {c.linkedin && linkedinDrafts && linkedinDraftOpen === l.id && <LinkedinDraft leadId={l.id} onClose={() => setLinkedinDraftOpen(null)} />}
                <div className="lead-contact-notes">
                  {/* How far the contact is established (app/app/leads/contact-status.tsx). */}
                  <CompanyPhones lead={l} />
                  <ContactStatusLine status={c.contactStatus} />
                  {/* #384: published where, deliverable or not, and whose route - three separate facts, never one "verified". */}
                  {l.legacy_alternate_email ? <p className="text-xs text-[var(--ink-2)] mt-1">The mail server accepted this alternate. It is not used for drafts.</p>
                    : c.route && <ul data-testid="contact-route" className="text-xs text-[var(--ink-2)] mt-1 space-y-0.5">
                    <li data-testid="contact-provenance">{c.route.provenance.text}</li>
                    <li data-testid="contact-deliverability" className={c.route.emailReadiness === 'blocked' ? 'text-[#111] font-medium' : undefined}>{c.route.deliverability.text}</li>
                    <li data-testid="contact-person-route">{c.route.personRoute.text}</li>
                  </ul>}
                </div>
                <section className="lead-evidence" aria-label="Why this matched">
                  <h3>Why this matched</h3>
                  {/* #2609: what happened, when, the page that proves it and the score lead the section; the rationale follows it. */}
                  <WhyNowLine w={whyNow(l, audience, submitted?.job === jobId ? submitted.readHiring : null)}><WebsiteProvenance lead={l} /></WhyNowLine>
                  {(l.fit_rationale?.trim() || l.why?.trim()) && <p className="mt-2 text-[13px] leading-snug break-words">{plainResearchText(c.why) ?? 'The reason for this match still needs checking.'}</p>}
                  {timing && <p className="text-xs text-[var(--ink-2)] mt-1" data-testid="card-timing">{timing}</p>}
                  {/* #2350: a private file of this lead's sourced statements (app/api/leads/[lead]/brief); a rejected lead has none */}
                  {!l.quarantined_at && <p className="text-xs mt-2 flex flex-wrap gap-2 items-center" data-testid="account-brief">
                    <span className="text-[var(--ink-2)]">Account brief, each statement with its source:</span>
                    <a className="pill pill-plain hover:border-[var(--ink-3)] min-h-11" href={`/api/leads/${l.id}/brief?format=print`}>View printable brief</a>
                    <a className="pill pill-plain hover:border-[var(--ink-3)] min-h-11" href={`/api/leads/${l.id}/brief`}>Download Word</a>
                    <a className="pill pill-plain hover:border-[var(--ink-3)] min-h-11" href={`/api/leads/${l.id}/brief?format=csv`}>Download CSV</a>
                  </p>}
                  <LookalikeReasons fit={l.lookalike_fit} />
                </section>
                {!l.quarantined_at && <LeadQuestion key={l.id} leadId={l.id} />}
                <div className="lead-next">
                  {l.quarantined_at
                    ? <div className="text-xs mt-2 flex items-center gap-2"><span>{isRejection(l.quarantine_reason) ? l.quarantine_reason : 'Not suitable for this search'}<InfoTip>Kept with its evidence; it will not be drafted, sent or exported.</InfoTip></span><button className="btn-ghost btn-sm" disabled={!!contactPending[l.id]} onClick={() => quarantine(l.id, true)}>Undo</button></div>
                    : drafted[l.id] ? <div className="text-xs mt-2 flex flex-wrap items-center gap-2" role="status">
                        <span>{drafted[l.id].text}</span>
                        {drafted[l.id].business
                          ? <a className="btn-primary btn-sm" href="/app/business">Open Business</a>
                          : <a className="btn-ghost btn-sm" href={`/app/outreach?job_id=${jobId}`}>Review drafts</a>}
                      </div>
                    : !approval.ok && discoverLikelyReady(l) ? <div className="text-xs text-[var(--ink-2)] mt-2" data-testid="likely-ready"><LikelyEmailProvenance lead={l}/><p className="mt-1">This address was worked out from the format {c.company}&apos;s website uses. Nobody has confirmed it, so the email may not arrive. dazl will only ever send to it when you press Send yourself.</p><button type="button" className="btn-ghost btn-sm mt-2" data-testid="draft-likely" disabled={!!approving[l.id]} onClick={() => void approveLead(l.id, true)}>Draft to likely email</button></div>
                    : !approval.ok && c.linkedin ? <div className="text-xs text-[var(--ink-2)] mt-2" data-testid="linkedin-ready">Open {c.linkedin.name}&apos;s profile and send the first message yourself. Email draft unavailable. <span>{approval.reason}</span></div>
                    : !approval.ok ? <div className="text-xs text-[var(--ink-2)] mt-2" data-testid="approve-hold">Can&apos;t approve yet. <span>{approval.reason}</span></div> : null}
                  {!!l.quarantined_at && contactMsg[l.id] && <p className="text-xs" role="status">{contactMsg[l.id]}</p>}
                  <LeadContactActions lead={l} visibleRecipient={emailSource && email.toLowerCase() === recipient?.toLowerCase() ? recipient : null}
                    companyFirst={!!currentView?.marked} pending={!!contactPending[l.id]} message={rejecting?.id === l.id ? undefined : contactMsg[l.id]}
                    findContact={findContact} domainReview={domainReview} confirmReview={confirmReview} withdrawConfirm={withdrawConfirm} />
                  <MissingFieldLookups lead={l} pending={!!contactPending[l.id]} lookUp={lookUpField} />
                </div>
                {!l.quarantined_at && l.useful_feedback_id !== undefined &&
                  <UsefulLead leadId={l.id} company={c.company} feedbackId={l.useful_feedback_id}
                    onChange={id => setLeads(rows => rows.map(row => row.id === l.id ? { ...row, useful_feedback_id: id } : row))} />}
              </div>
            })()}
            <details className="mt-2 text-sm">
              <summary className="text-xs text-[#555] cursor-pointer min-h-11 flex items-center">Why we picked them</summary>
              {(() => {
                const picked = leadCardSummary(l, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '')
                const reason = (plainResearchText(picked.why) ?? 'This company matched the search evidence').replace(/[.!?]+$/, '')
                return <p className="mt-2 text-sm leading-relaxed" data-testid="why-picked-reason">{reason} — source: <a className="underline" href={picked.sourceUrl} target="_blank" rel="noopener noreferrer nofollow">{picked.sourceHost}</a>, date: {picked.date}.</p>
              })()}
              {/* Only public, cited website facts. Contact and intent fields go through their own checks. */}
              {l.enrichments && <LeadFacts facts={l.enrichments.filter(f =>
                (f.kind === 'tech' || f.kind === 'industry') && plainResearchText(f.value) && f.value.length <= 100
              )} requireSource />}
              <div className="mt-2 hidden" aria-hidden="true">
            {l.sequence && <p className="text-xs text-[#555] mb-2">Sequence: {l.sequence.step} messages sent{l.sequence.next_due_at ? ` / next due ${new Date(l.sequence.next_due_at * 1000).toLocaleString()}` : ''}{l.sequence.stop_reason ? ` (${'follow-ups stopped'})` : ''}</p>}
            {!l.quarantined_at && <p className="text-xs mb-1"><button className="underline text-[#555]" onClick={() => quarantine(l.id)}>Set aside (wrong company or contact)</button></p>}
<div className="font-medium">{l.company_domain ? <a className="underline decoration-white/30 hover:decoration-white" href={`https://${l.company_domain}`} target="_blank" rel="noopener noreferrer nofollow">{l.company || l.name}</a> : (l.company || l.name)} <span className="text-gray-500">{scoreLabel(l.score, l.fit, l.intent, l.source_kind)}</span>
              {!!l.watch_new && <>{' '}<span className="ml-1 text-[10px] uppercase tracking-wide text-green-300 border border-green-300/30 px-1 py-0.5">new</span></>}
              {l.stage === 'booked_call' && <span className="ml-2 text-[10px] uppercase tracking-wide text-blue-300 border border-blue-300/30 px-1 py-0.5">booked call</span>}
            </div>
            <OpportunityCardView lead={l} buyerRoles={icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : ''} />
            <div className="text-gray-400">{plainResearchText(l.signal) ?? 'The event details need checking.'}</div>{hiringTimingLine(l.signal, l.signal_kind) && <div className="text-gray-400 text-xs" data-testid="hiring-not-buying">{hiringTimingLine(l.signal, l.signal_kind)}</div>}{newLeaderTimingLine(l) && <div className="text-gray-400 text-xs" data-testid="new-leader-not-budget">{newLeaderTimingLine(l)}</div>}
            <ResearchRationale why={l.why} />
            {parseSignals(l.signals).length > 0 && (
              <div className="flex flex-wrap gap-1 mt-1">{parseSignals(l.signals).map(sg => <span key={sg} className="text-[10px] uppercase tracking-wide text-gray-500 border border-white/10 px-1 py-0.5">{sg.replace(/_/g, ' ')}</span>)}</div>
            )}
            {l.enrichments && l.enrichments.some(e => e.kind === 'contact' || e.kind === 'person') && (() => {
              // #781: a crawled person is verified current only on the lead's established / user-confirmed website (identityOf)
              const people = contactsFromEnrichments(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '', Date.now(), identityOf({ id: l.id, contact: l.contact }, l.enrichments))
              // #383 criterion 4: two sections, each ordered by title match (lib/people/currency.ts has the owner's definition).
              const { verified, searchOnly } = splitByCurrency(people)
              const row = (p: RankedPerson) => (
                <div key={p.name + (p.title ?? '')} className="text-gray-400">
                  <span className="text-[#111]">{p.name}</span>{p.title ? ` - ${p.title}` : ''}{' '}
                  <span className="text-gray-500">via {peopleSourceText(p)}{p.historical ? ', historical (past filing): not ranked, not a current contact' : p.tier === 'strong' ? `, title matches: ${p.matched.join(', ')}` : p.tier === 'weak' ? `, weak title match: ${p.matched.join(', ')}` : ', no title match'}{p.verified && (p.currency === 'verified_current' || p.verified.reason) ? `; ${currencyText(p.verified, p.connector)}` : ''}</span>{' '}
                  {p.linkedin && <a className="underline text-[#111]" href={p.linkedin} target="_blank" rel="noopener noreferrer nofollow">profile</a>}
                  {p.source && <a className="underline text-[#111]" href={p.source} target="_blank" rel="noopener noreferrer nofollow">source</a>}
                </div>
              )
              return (
                <div className="text-xs mt-1 space-y-0.5">
                  <div className="text-gray-500 uppercase tracking-wide text-[10px]">Right people</div>
                  <div className="text-gray-500 text-[10px]" data-people-section="verified">Verified current</div>
                  {verified.length > 0 ? verified.map(row) : <div className="text-gray-500">None verified as current: no company-website reading in the last 180 days or provider record dated in the last 90 days names them.</div>}
                  <div className="text-gray-500 text-[10px]" data-people-section="search-only">Search result only</div>
                  {searchOnly.length > 0 ? searchOnly.map(row) : <div className="text-gray-500">None.</div>}
                  <div className="text-gray-500">{icp && icp.icp.who.length > 0 ? 'Roles are matched to your search. Check their current role and whether they make buying decisions before contacting them.' : 'People found for this company - verify the person before reaching out.'}</div>
                  {/* #1036: Find work email for the buyer-role people, only on a lead whose website is settled (lib/people/work-email-eligible.ts). */}
                  {!l.quarantined_at && workEmailOffered(l) && (() => {
                    const site = identityOf({ id: l.id, contact: l.contact }, l.enrichments)
                    if (!siteSettled(site)) return null
                    const who = icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : ''
                    return <WorkEmail leadId={l.id} initial={workEmailInitial(l.id)} targets={workEmailTargets(l.enrichments, who, Date.now(), site).map(p => ({ key: targetKey(p), name: p.name, title: p.title }))} />
                  })()}
                </div>
              )
            })()}
            <WarmPath leadId={l.id} company={l.company} signal={l.signal} />
            {l.enrichments && <LeadFacts facts={l.enrichments} />}
            {l.priority && <p className="text-xs mt-2 text-[var(--ink-2)]">{l.priority.graded && l.priority.fit != null ? `Match score: ${l.priority.fit} out of 5.` : 'Match not checked yet.'}</p>}
            {l.events && l.events.length > 0 && (
              <div className="text-xs mt-1 space-y-0.5">
                <div className="text-gray-500 uppercase tracking-wide text-[10px]">Company history</div>
                {l.events.map(ev => (
                  <div key={ev.id} className="text-gray-400">
                    <span className="text-gray-500">{/sec\.gov/.test(ev.source_url) ? 'SEC filing' : eventTypeLabel(ev.event_type)}:</span> <span className="text-[#111]">{ev.summary}</span>{' '}
                    <span className="text-gray-500">{ev.source_published_at ? `dated ${ev.source_published_at}, ` : ''}seen {new Date(ev.last_seen_at * 1000).toISOString().slice(0, 10)}{ev.fresh ? ' (dated filing, not buying need)' : ' (event timing unconfirmed or older)'}{ev.entity_status === 'unconfirmed' ? ' - company match not confirmed' : ev.entity_status === 'heuristic' ? ' - company match not confirmed' : ''}</span>{' '}
                    <a className="underline text-[#111]" href={ev.source_url} target="_blank" rel="noopener noreferrer nofollow">source</a>
                  </div>
                ))}
              </div>
            )}
            {l.evidence_excerpt && <blockquote className="text-gray-500 text-xs border-l border-white/10 pl-3 my-1">{l.human_confirmed_at ? quoteNote(l.source_check?.quote_match).prefix : ''}&ldquo;{sourceQuoteDisplay(l.evidence_excerpt, l.legacy_alternate_email ?? discoverContact(l)?.email?.address ?? publishedEmail(l))}&rdquo;</blockquote>}
            {l.window_held && !isDiscoverLead(l) && <p className="text-xs border-l-2 border-black pl-3 my-2">Outside the time window you asked for, or its date is unknown - research only. It cannot be drafted or sent, even after you review the source. Run a scan with a wider window to include it.</p>}
            {l.gate_held && !isDiscoverLead(l) && <p className="text-xs border-l-2 border-black pl-3 my-2" data-testid="gate-held">A required check (the sales-hiring proof) has not passed. Research only: checking the source cannot change that; only a new scan where the check passes can.</p>}
            {l.currentness_held && !l.window_held && !l.gate_held && !isDiscoverLead(l) && (l.timing === 'proof_backed'
              ? <p className="text-xs border-l-2 border-black pl-3 my-2">Quote-backed research only - the event day is verified against the cited source, but no current buying need was verified. Drafting requires your source review.</p>
              : <p className="text-xs border-l-2 border-black pl-3 my-2">Quote-backed research only - event timing unknown. Fit and contact research can be useful, but no current buying need was verified. Drafting requires your source review.</p>)}
            {l.evidence_origin === 'tinyfish_copy' && <p className="text-xs border-l-2 border-black pl-3 my-2" data-testid="evidence-origin">{evidenceOriginLabel(l.evidence_origin, l.own_fetch_failure)}{l.evidence_purged_at ? purgedNote(l.evidence_purged_at) : l.evidence_copy_id ? <> <a className="underline" href={`/api/leads/evidence?lead_id=${l.id}`} target="_blank" rel="noreferrer">View the exact copied text</a></> : ''}</p>}
            {l.timing_note && !isDiscoverLead(l) && <p className="text-xs border-l-2 border-black pl-3 my-2" data-testid="timing-note">Researched opportunity - {l.timing_note}</p>}
            <span className="text-gray-500 text-xs mr-3">{l.confidence === null ? (l.human_confirmed_at ? quoteNote(l.source_check?.quote_match).confirmed : 'not verified') : `confidence ${l.confidence}`}{`, ${leadCardDateLine(l)}`}</span>
            <a className="underline text-[#111] text-xs" href={l.source_url} target="_blank" rel="noopener noreferrer nofollow">source</a>
            <DiscoveredVia l={l} />
            {crmOn && <CrmPush leadId={l.id} initial={crmStates[l.id]} />}
              </div>
            </details>
          </div>
  )

  const panelHeader = panelLead && (
    <div className="lead-panel-bar">
      <span className="truncate font-semibold">Lead details</span>
      {panelIndex >= 0 && <div className="lead-pager" role="group" aria-label="Browse filtered leads">
        <button type="button" aria-label="Previous lead" disabled={panelIndex === 0} onClick={() => openLeadPanel(visibleIds[panelIndex - 1])}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3-5 5 5 5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
        </button>
        <span role="status" aria-atomic="true"><span className="sr-only">{panelLead.company}, </span>{panelIndex + 1} of {visibleIds.length}</span>
        <button type="button" aria-label="Next lead" disabled={panelIndex + 1 >= visibleIds.length} onClick={() => openLeadPanel(visibleIds[panelIndex + 1])}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
        </button>
      </div>}
      <button type="button" className="btn-ghost btn-sm" data-testid="lead-panel-close" onClick={closeDetails}>Close</button>
    </div>
  )

  const rejectForm = (l: (typeof leads)[number]) => {
    const searchable = peopleSearchable(l.review_reason)
    return rejecting?.id === l.id && !l.quarantined_at ? <div className="mt-2 border-l-2 border-black pl-3 text-xs" data-testid="reject-reason">
                  <fieldset disabled={!!contactPending[l.id]} className="min-w-0">
                  <p className="mb-1.5 font-semibold">Why reject? <span className="font-normal text-[var(--ink-3)]">(optional)</span><InfoTip>Nothing is drafted, sent or exported. Undo restores the lead.</InfoTip></p>
                  {!searchable && <p className="mb-1.5">This rejection does not keep this name out of later searches.</p>}
                  {searchable && <div className="flex flex-wrap gap-1.5 mb-1.5">{presetsFor(l).map(({ label: r }) => <button key={r} type="button" aria-pressed={rejecting.why === r} onClick={() => setRejecting({ id: l.id, why: rejecting.why === r ? '' : r })} className={`border rounded-full px-2 py-0.5 ${rejecting.why === r ? 'border-black bg-black/5' : 'border-black/20'}`}>{r}</button>)}</div>}
                  {/* Escape in the reason box cancels the reject step only; it does not also close the lead panel around it. */}
                  <form className="flex gap-2 items-center" onSubmit={e => { e.preventDefault(); void confirmReject() }}>
                    <input className="field flex-1 text-xs" aria-label="Reason (optional)" placeholder="Reason (optional)" maxLength={120} value={rejecting.why} autoFocus onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setRejecting(null) } }} onChange={e => setRejecting({ id: l.id, why: e.target.value })} />
                    <button className="btn-primary text-xs px-3 py-1.5">Confirm reject</button>
                    <button type="button" className="underline" onClick={() => setRejecting(null)}>Cancel</button>
                  </form>
                  </fieldset>
                  {contactMsg[l.id] && <p className="mt-2" role="status">{contactMsg[l.id]}</p>}
                </div> : null
  }

  const researchDetails = (l: (typeof leads)[number]) => {
    const channels = researchResultContacts(l)
    const proof = emailSourceUrl(l.source_url)
    return <div className="lead-card-row p-5 text-sm" data-testid="research-details" key={l.id}>
      <p className="text-xs mb-2 font-semibold text-[var(--rust)]">Research only</p>
      <h2 className="lead-company font-semibold"><LeadCompanyName lead={l} name={l.company} /></h2>
      <WebsiteProvenance lead={l} />
      <p className="my-4 text-[var(--ink-2)]">{discoverDateHold(l)} This lead stays out of outreach.</p>
      {channels.email && <ResearchPublishedEmail lead={l} />}
      {channels.lines.length > 0 && <CompanyPhones lead={l} />}
      <button type="button" className="btn-ghost btn-sm" disabled={!!contactPending[l.id]} aria-expanded={rejecting?.id === l.id} onClick={() => setRejecting(rejecting?.id === l.id ? null : { id: l.id, why: '' })}>Reject</button>
      {rejectForm(l)}
      <div className="lead-evidence border-t mt-5 pt-4">
        <h3>Source evidence</h3>
        <p className="my-2">{plainResearchText(l.signal) ?? 'The event details need checking.'}</p>
        {proof && <a className="btn-ghost mt-3" href={proof} target="_blank" rel="noopener noreferrer nofollow">Open source</a>}
        {!l.quarantined_at && <LeadQuestion key={l.id} leadId={l.id} />}
      </div>
    </div>
  }

  const draftNotice = jobId && leads.length > 0 && scanDrafts ? barCopy(scanDrafts) : null
  const companyList = jobId && <div key={'companies-' + jobId} className={leads.length ? 'mt-4' : undefined}>
    <CompanyListPanel jobId={jobId} running={status === 'pending' || status === 'running'} folded={leads.length > 0} />
  </div>

  const compactWarnings = !!jobId && status === 'done' && visibleLeads.length > 0
  const rejected = useRejectedLeftOut(currentView && status === 'done' && (quality?.drop_reasons?.previously_rejected ?? 0) > 0 ? jobId : null)
  const noticeContents = <>
    {jobId && status === 'done' && enrichInterrupted && (
      <div className="card p-4 mb-4 text-sm" role="status" data-testid="enrich-interrupted">
        <div>Contacts and fit checks did not finish for this scan.</div>
        <div className="text-[var(--ink-2)] mt-1">{saved ? 'Some details may be missing. Check each lead’s source before reaching out.' : !awaitingResults && 'No leads are shown here yet.'}</div>
      </div>
    )}
    {jobId && recovery && !spendLimit && (
      <section className="card p-4 mb-4 text-sm space-y-2" role="status" data-testid="search-interrupted">
        <h2 className="font-semibold">{recovery === 'storage' ? SAVE_FAILED_LABEL : recovery === 'stopped' ? 'Search stopped' : 'This search ended early'}{saved && ' · Leads saved'}</h2>
        {recovery === 'storage' ? <p>{SAVE_FAILED_DETAIL}</p> : saved && <p>{recovery === 'research' ? 'We couldn’t finish checking every company. ' : 'Some details may be missing. '}You can review saved leads without running the search again.</p>}
        <div className="flex items-center gap-2 flex-wrap">
          {savedLink}
          {recovery !== 'storage' && !awaitingResults && !otherActiveJobId && <RetrySearch key={jobId} jobId={jobId} label="Run search again" previousResults={saved} className="btn-ghost btn-sm" wrap="" />}
        </div>
      </section>
    )}
    {jobId && (!recovery || spendLimit) && status === 'failed' && <FailedSearch key={jobId} jobId={jobId} spendLimit={spendLimit}
      clarify={stopReason === 'buyer_intent_unresolved' && clarification?.job === jobId ? clarification.query : undefined} />}
    {jobId && status === 'failed' && outcomeNotes?.job === jobId && outcomeNotes.freeSearchKept && <p className="text-sm mb-4" role="status" data-testid="free-search-not-used">{FREE_SEARCH_NOT_USED}</p>}

    {jobId && status === 'failed' && failedRefusal === 'own_key' && <p className="text-sm mb-4"><a className="underline" href="/app/settings" data-testid="scan-refused-key">Open Settings</a></p>}
    {jobId && marketNotice?.job === jobId && <p className="card p-3 mb-4 text-sm" role="status">{marketNotice.text}</p>}
    {jobId && capacityNote?.job === jobId && <p className="card p-3 mb-4 text-sm" role="status" data-testid="capacity-note">{capacityNote.text}</p>}
    {jobId && status === 'done' && !awaitingResults && doneNote && (!zeroResultScan || visibleLeads.length > 0) && <ScanDoneNotice notice={doneNote} />}
    {jobId && status === 'done' && outcomeNotes?.job === jobId && Array.isArray(outcomeNotes.wordings) && outcomeNotes.wordings.some(w => typeof w?.note === 'string' && w.note) && <SignalNotes wordings={outcomeNotes.wordings} />}
    {providerIssuesUnknown && status === 'done' && (
      <p className="text-xs text-[var(--ink-2)] mb-3" data-testid="scan-provider-issues-unknown">Provider failures can&apos;t be shown for this scan: the record of provider calls isn&apos;t available. This is not an all-clear.</p>
    )}
    {providerIssues && providerIssues.length > 0 && status === 'done' && (
      <div className="text-xs mb-3 rounded border border-[#e8b04a] bg-[#fff8e6] text-[#8a5a00] px-3 py-2" data-testid="scan-provider-issues" role="status">
        {providerIssues.map((i, k) => <p key={`${i.connector}:${i.status}:${k}`}>{providerIssueText(i)}</p>)}
      </div>
    )}
    {rejected && <RejectedLeftOut key={jobId} list={rejected} />}
  </>
  const notices = Children.toArray(noticeContents.props.children)
  const heldDetails = <>
    {heldCandidates.length > 0 && (
      <section className="card p-4 mb-4 text-sm" aria-label="Held by checks" data-testid="held-candidates">
        <h2 className="font-medium mb-2">Held by checks ({heldCandidates.length})</h2>
        <p className="text-[var(--ink-2)] mb-2">These results are here for reference. Each one says what is missing and what you can do next.</p>
        <ul className="space-y-1">
          {heldCandidates.map(h => (
            <li key={h.id} data-testid="held-candidate">
              <span className="font-medium">{h.company}</span>
              {h.signal ? <span className="text-[var(--ink-2)]"> · {h.signal}</span> : null}
              {h.event_date ? <span className="text-[var(--ink-2)]"> · {h.event_date}</span> : null}
              <span className="ml-1 rounded bg-[var(--bg-2,#f3f3f3)] px-1" data-testid="held-reason">{heldCandidateReasonText(h.hold_reason)}</span>
              {(step => <span className="block text-[var(--ink-2)]" data-testid="held-next-step">{step.text} <a className="underline" href={step.href} {...(step.external ? { target: '_blank', rel: 'noopener noreferrer nofollow' } : {})}>{step.label}</a></span>)(heldCandidateNextStep(h.hold_reason, h.source_url))}
            </li>
          ))}
        </ul>
      </section>
    )}
    {heldEnrich.length > 0 && (
      <section className="card p-4 mb-4 text-sm" aria-label="Contact enrichment needs attention" data-testid="enrich-held">
        <p className="font-semibold mb-1">Contact enrichment needs attention</p>
        <p className="text-[var(--ink-2)] mb-3">A company or contact lookup was interrupted and was not repeated automatically because the first result is unknown.</p>
        <ul className="space-y-3">
          {heldEnrich.map(h => (
            <li key={`${h.leadId}:${h.provider}:${h.step}`} className="flex flex-wrap items-center gap-3">
              <span className="font-semibold">{h.company}</span>
              <span className="text-[var(--ink-3)]">{h.provider === 'apollo' ? 'Apollo' : 'People Data Labs'} &middot; interrupted {new Date(h.since * 1000).toLocaleString()}</span>
              <span className="basis-full text-[var(--ink-2)]" data-testid="enrich-held-cost">{h.costText}</span>
              <button type="button" className="btn-primary btn-sm" disabled={h.retryable !== true || retryingEnrich === `${h.leadId}:${h.provider}:${h.step}`} onClick={() => void retryEnrich(h)} data-testid={`enrich-retry-${h.leadId}-${h.provider}-${h.step}`}>{retryingEnrich === `${h.leadId}:${h.provider}:${h.step}` ? 'Retrying…' : 'Retry lookup'}</button>
            </li>
          ))}
        </ul>
      </section>
    )}
  </>
  const warningSummary = [
    notices.length > 0 && 'Search warnings',
    heldCandidates.length > 0 && `${heldCandidates.length} held by checks`,
    heldEnrich.length > 0 && 'Contact lookups held',
  ].filter(Boolean).join(' · ')

  if (!jobId && invalidSearchLink) return (
    <div className="p-4 sm:p-8 max-w-3xl">
      <h1 className="text-2xl font-semibold mb-2">Search not found</h1>
      <p className="mb-4" role="status" data-testid="scan-status-error">This link does not identify a search in your account.</p>
      <Link className="btn-primary" href="/app/leads" onClick={() => setInvalidSearchLink(false)}>View your searches</Link>
    </div>
  )

  return (
    <div className="leads-screen p-4 sm:p-8 max-w-6xl mx-auto flex flex-col">
      {/* A scan's own page reads like a conversation: its progress and leads first, the next ask at the bottom. */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Leads</h1>
          <p className="text-[var(--ink-2)] text-sm mt-1">{jobId ? 'Open a lead to check the source and choose how to reach out.' : 'Start a new search or return to a previous one.'}<InfoTip>Each lead includes a reason for the match and a source. Check the fit before contacting anyone.</InfoTip></p>
        </div>
        {(showResultActions || draftNotice) && <div className="flex flex-wrap gap-2 items-center">
          {draftNotice && <div className="flex flex-wrap items-center gap-2" data-testid="approved-bar" role="status">
            <span className="max-w-xs text-xs text-[var(--ink-2)]">{draftNotice}</span>
            <a className="btn-primary btn-sm" href={`/app/outreach?job_id=${jobId}`}>{scanDrafts?.drafts ? 'Review drafts' : 'Open in Outreach'}</a>
          </div>}
          {showResultActions && <div className="flex">
            <a className="btn-ghost btn-sm" href={jobId ? `/api/leads/export?job_id=${jobId}` : '/api/leads/export'}>Download CSV</a>
          </div>}
        </div>}
      </div>
      {audience && !statusError && <SearchLine query={audience} profile={submitted?.profile} />}
      {invalidSearchLink && jobId && <p role="status" className="text-sm mb-4 rounded-md border border-black/20 px-3 py-2">
        Search not found. This link was invalid, so we opened the search you had in progress.
      </p>}
      {ready && !jobId && (
        <p className="mb-3 text-sm font-semibold" data-testid="leads-overall-total">
          {ready === 'failed' ? 'Could not check workspace lead totals. Refresh to retry.' : <>
            {ready.ready}{ready.capped ? ' or more' : ''} {ready.ready === 1 ? 'lead' : 'leads'} ready to contact
          </>}
        </p>
      )}
      {retryOf && pastJobs?.some(j => j.id === retryOf && j.status === 'failed' && j.lead_count > 0 && !j.test_only) && (
        <p className="text-sm mb-4">Leads from your earlier search are saved separately. <a className="underline" href={`/app/leads?job_id=${retryOf}`}>View earlier results</a></p>
      )}
      {otherActiveJobId && <p role="status" className="text-sm mb-4 rounded-md border border-black/20 px-3 py-2">
        A search is running. <a className="underline" href={`/app/leads?job_id=${otherActiveJobId}`}>View progress</a>
        {otherActiveReadFailed && ' Progress is temporarily unavailable. Retrying.'}
      </p>}
      {/* Back from Google (#1095): how the link went, and after a failure its way forward, above the search, on screen
          at any width (below the card it sat off screen at 390). */}
      {linkNote && <p role="status" data-testid="google-link-note" className="text-sm mb-4 rounded-md border border-black/20 px-3 py-2">{linkNote.text} <button type="button" className="underline ml-1" data-testid="google-link-note-dismiss" onClick={() => setLinkNote(null)}>Dismiss</button></p>}
      {linkNote && trialRefused && <div className="mb-4" data-testid="trial-refusal"><TrialRefusalNotice reason={trialRefused.reason} billing={billing} planInterest={planInterest} onPlanInterest={setPlanInterest} /></div>}
      {/* GetFoolish/dazl-qa#6 (owner decision 2026-12-08): a search is typed on the home page's form only. This page shows
          results; where it had its own search box it offers the one link to that form. */}
      <div className={jobId ? 'card p-5 mb-4 order-last mt-6 flex flex-wrap items-center justify-between gap-3' : 'card px-5 py-8 mb-5 flex flex-wrap items-center justify-between gap-3'} data-testid="new-search-box">
        {homeForm
          ? <NewSearchLink />
          : <AppSearchStart billing={billing} planInterest={planInterest} onPlanInterest={setPlanInterest} />}
      </div>
      {/* #1038: the results list owns the top of a finished scan (the dense table needs 15 rows on a
          1440x900 screen); saved research moves below the list with the play box and settings. */}
      {jobId && status === 'done' && <div className="order-last"><PlayResearch key={jobId} jobId={jobId} /></div>}
      {/* Less-used search settings stay in one drawer, closed by default. */}
      <details className={`drawer card ${jobId ? 'order-last' : 'mb-6'}`} data-testid="play-settings">
        <summary><span className="flex items-center gap-2"><Icon name="sliders" className="w-4 h-4" />Settings for this search</span><span className="ml-auto text-xs font-normal text-[var(--ink-3)] hidden sm:inline">Imports, source results, people you know</span></summary>
        <div className="px-5 pb-5 space-y-4 text-sm border-t border-[var(--line)] pt-4">
          <details className="mb-4 text-sm" data-testid="more-sources">
            <summary className="cursor-pointer text-[#555]">More sources</summary>
            <div className="mt-3 space-y-4 border-l border-black/10 pl-4">
              <SourceReview />
              <HiringFeed />
              {plan === 'free'
                ? <p className="text-xs text-[#555]" data-testid="pro-sources-note">Bulk domain import and post-commenter import are on the Pro plan. {billing ? <a className="underline" href="/app/settings#plan">{proNote(billing)}</a> : proNote(billing)}</p>
                : <>
              <details className="mb-4 text-sm">
                <summary className="cursor-pointer text-gray-400">Bulk import company domains (Pro)</summary>
                <div className="card p-4 mt-2">
                  <p className="text-gray-500 text-xs mb-2">A CSV or text file with one company domain per line, up to 50. Each domain runs as its own scan - contacts and signals land in the table below. Blank rows are skipped; bad rows are flagged.</p>
                  {/* Browsers omit change when the same file is picked again. Keep the retry file separately. */}
                  <input ref={csvInput} type="file" accept=".csv,.txt,text/csv,text/plain" disabled={csvBusy} onClick={e => { e.currentTarget.value = '' }} onChange={e => { const f = e.target.files?.[0]; if (f) void importCsv(f) }} className="text-xs text-gray-300 file:mr-3 file:font-mono file:uppercase file:text-xs file:border file:border-black file:px-2 file:py-1 file:bg-transparent file:text-white hover:file:bg-black" />
                  {csvNote && <p role="status" className="text-xs text-[var(--ink-2)] mt-2">{csvNote}</p>}
                  {csvRetry && <button className="underline mt-2" disabled={csvBusy} onClick={() => void importCsv(csvRetry)}>Retry import</button>}
                  {csvInvalid.length > 0 && (
                    <div className="mt-2">
                      <p className="text-xs text-yellow-500">Skipped {csvInvalid.length} invalid row{csvInvalid.length === 1 ? '' : 's'}:</p>
                      <ul className="text-xs text-gray-500 ml-4 list-disc">{csvInvalid.slice(0, 10).map(r => <li key={r.line}>{r.line} - {r.reason}</li>)}</ul>
                      {csvInvalid.length > 10 && <p className="text-xs text-gray-600">and {csvInvalid.length - 10} more</p>}
                    </div>
                  )}
                  {csvBatch && (
                    <div className="mt-3">
                      <div className="flex items-center gap-3 text-xs text-gray-400 mb-1">
                        <span>{csvBatch.total} domains: {(['done','running','queued','failed','pending'] as const).filter(k => csvBatch.counts[k]).map(k => `${csvBatch.counts[k]} ${k === 'pending' ? 'waiting' : k}`).join(', ')}</span>
                        {(csvBatch.counts.pending ?? 0) > 0 && !csvActive && <button onClick={() => void resumeCsv()} disabled={csvBusy} className="font-mono text-xs uppercase border border-black px-2 py-1 hover:bg-black hover:text-white">Resume</button>}
                      </div>
                      {csvResumeError && <p role="alert" className="text-xs text-dazl-alert mb-1">{csvResumeError}</p>}
                      {csvBatch.note && <p className="text-xs text-yellow-500 mb-1">{csvBatch.note}</p>}
                      <div className="divide-y divide-white/5 border-t border-white/5">
                        {csvBatch.rows.map(r => (
                          <div key={r.domain} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-xs">
                            <span className="text-gray-200 min-w-0 flex-1 truncate">{r.domain}</span>
                            <span className={r.status === 'failed' ? 'text-red-400' : r.status === 'done' ? 'text-green-300' : 'text-gray-500'}>
                              {r.status === 'queued' ? 'queued' : r.status === 'running' ? 'scanning' : r.status === 'pending' ? 'waiting - quota reached' : r.status === 'failed' ? `failed${r.error === 'budget_stopped' ? ' - stopped by run budget' : r.error === 'accounting_failed' ? ' - cost could not be recorded, not retried' : r.error === 'accounting_uncertain' ? ' - interrupted, not re-run' : r.error === 'provider_rate_limited' ? ' - provider rate limit, not retried' : r.error === 'provider_rejected' ? ' - provider refused a request, not retried' : r.error === 'no_candidates' ? ' - nothing found' : ''}` : 'done'}
                            </span>
                            {r.status === 'done' && r.job_id && <a className="underline text-[#111]" href={`/app/leads?job_id=${r.job_id}`}>{r.leads ?? 0} lead{(r.leads ?? 0) === 1 ? '' : 's'}</a>}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </details>
              <details className="mb-4 text-sm">
                <summary className="cursor-pointer text-gray-400">Import post commenters (Pro)</summary>
                <div className="card p-4 mt-2">
                  <Caveat className="text-gray-500 text-xs mb-2" summary="Import people who engaged with a post from a CSV or LinkedIn profile links (up to 100); the links are never opened.">People who engaged with a post, imported as leads. Upload a CSV with profile URL, name, title and company columns, or paste LinkedIn profile links (linkedin.com/in/...) one per line, up to 100. Links are never opened - no scraping. Names guessed from a link are marked derived; your CSV names win. Only your Apollo/PDL key (org lookup, 1 credit per company, max 50) and free sources enrich them.</Caveat>
                  <input value={cmtContext} onChange={e => setCmtContext(e.target.value)} maxLength={500} placeholder="Context: what they engaged with, e.g. Commented on my post about CRM switching costs" className="field w-full mb-2 text-xs" />
                  <textarea value={cmtText} onChange={e => setCmtText(e.target.value)} rows={4} placeholder={'profile_url,name,title,company\nhttps://www.linkedin.com/in/jane-doe,Jane Doe,VP Sales,Acme'} className="field w-full mb-2 text-xs font-mono" />
                  <div className="flex items-center gap-3">
                    <button onClick={() => void importCommenters()} disabled={cmtBusy || !cmtText.trim() || !cmtContext.trim()} className="font-mono text-xs uppercase border border-black px-2 py-1 hover:bg-black hover:text-white disabled:opacity-40">Import</button>
                    {/* A cost is never behind a click: enrichment starts on its own after Import when a connector key is on. */}
                    <span className="text-gray-500 text-xs" data-testid="import-cost">Paid enrichment: if an Apollo or People Data Labs key is enabled in Settings, Import uses it automatically - 1 credit per company, up to 50 companies, plus a people search per company that your provider may also bill. With no key enabled, only free sources are used.</span>
                    <label className="text-xs text-gray-400 underline cursor-pointer">or upload a file<input type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void f.text().then(t => setCmtText(t)); e.target.value = '' }} /></label>
                  </div>
                  {cmtNote && <p role="status" className="text-xs text-[var(--ink-2)] mt-2">{cmtNote}</p>}
                  {cmtInvalid.length > 0 && (
                    <div className="mt-2">
                      <p className="text-xs text-yellow-500">Skipped {cmtInvalid.length} invalid row{cmtInvalid.length === 1 ? '' : 's'}:</p>
                      <ul className="text-xs text-gray-500 ml-4 list-disc">{cmtInvalid.slice(0, 10).map(r => <li key={r.line}>{r.line} - {r.reason}</li>)}</ul>
                      {cmtInvalid.length > 10 && <p className="text-xs text-gray-600">and {cmtInvalid.length - 10} more</p>}
                    </div>
                  )}
                  {cmtBatch && (
                    <div className="mt-3">
                      <div className="flex items-center gap-3 text-xs text-gray-400 mb-1">
                        <span>{cmtBatch.total} imported: {cmtBatch.context}</span>
                        <button onClick={() => void deleteCommenters()} disabled={cmtBusy} className="font-mono text-xs uppercase border border-red-900 text-red-400 px-2 py-1 hover:bg-red-900 hover:text-white">Delete batch</button>
                      </div>
                      {cmtDeleteError && <p role="alert" className="text-xs text-dazl-alert mb-1">{cmtDeleteError}</p>}
                      <div className="divide-y divide-white/5 border-t border-white/5">
                        {cmtBatch.rows.map(r => (
                          <div key={r.profile_url} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-xs">
                            <span className="text-gray-200 min-w-0 flex-1 truncate">{r.name}{r.title ? ` - ${r.title}` : ''}{r.company ? `, ${r.company}` : ''}</span>
                            {r.name_source === 'derived' && <span className="text-yellow-500">name derived from link</span>}
                            {r.lead_id && <a className="underline text-[#111]" href={`/app/leads?job_id=${cmtBatch.job_id}`}>in leads</a>}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </details>
                </>}
            </div>
          </details>
          <SourceMetrics />
          <WarmConnections />
        </div>
      </details>
      {/* Outside the collapsed profile details: a closed <details> hid the notice and its button. */}
      {icp && (<>
        {/* Owner direction (#204): when the user's own constraint excluded results, say so and offer to widen it explicitly - never relax it quietly. */}
        {(() => {
          const wn = windowNotice(leads, icp.icp.window_days, new Date(), icp.query)
          if (!wn) return null
          const widen = resultView?.jobId === jobId && resultView.workspace ? wn.widen : null
          return (
            <div className="text-xs text-[#555] mb-2" data-testid="window-notice">
              <p>{wn.text}</p>
              {/* GetFoolish/dazl-qa#6: a search starts only from the one search form, so widening opens it with the request filled in. */}
              {widen && <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <a className="btn-ghost btn-sm" href={SEARCH_FORM_HREF} data-testid="widen-window" onClick={() => { try { saveSearchDraft(sessionStorage, resultView?.workspace ?? null, widen.request) } catch { /* storage disabled: the form opens empty */ } }}>{widen.label}</a>
                <span>{widen.note}</span>
              </p>}
            </div>
          )
        })()}
        <details className="text-sm text-gray-400 mb-4">
          {/* #1016: the profile text and its provenance are two wrapping flex items. On one shared row a long profile squeezed the
              provenance into a one-word-wide column on mobile; flex-wrap keeps them side by side only when both fit whole, else
              the provenance takes its own full-width line. Nothing is hidden, truncated or shortened. The {' '} keeps the text and
              accessible name spaced (whitespace between flex items is not rendered); overflow-wrap:anywhere breaks an unbroken
              token (a pasted URL) inside the row instead of overflowing it. */}
          <summary className="cursor-pointer min-h-11 flex flex-wrap items-center content-center gap-x-1"><span className="min-w-0 [overflow-wrap:anywhere]">Profile used: {icp.icp.summary}</span>{' '}<span className="min-w-0 [overflow-wrap:anywhere] text-gray-600">({icp.websiteReview ? 'website draft; review confirmed for this play' : icp.source === 'inferred' ? 'worked out by dazl' : icp.source === 'user' ? 'stored profile; approval not recorded' : icp.source === 'request_only' ? 'request fallback; interpretation not verified' : icp.source === 'carried' ? 'from your saved profile. Approval for this search isn’t recorded' : 'profile origin and approval not recorded'})</span></summary>
          <ul className="mt-2 ml-4 list-disc text-xs">
            {icp.icp.who.length > 0 && <li>Who: {icp.icp.who.join('; ')}</li>}
            {icp.icp.where.length > 0 && <li>Where: {icp.icp.where.join('; ')}</li>}
            {icp.icp.signals.length > 0 && <li>Signals: {icp.icp.signals.join('; ')}</li>}
            {icp.icp.exclude.length > 0 && <li>Skipping: {icp.icp.exclude.join('; ')}</li>}
            {icp.icp.window_days ? <li>Only signals from the last {icp.icp.window_days} days</li> : null}
          </ul>
          {/* A repeat runs only on the account's own AI key (lib/watch.ts pauses it with no_api_key otherwise): never offered where it cannot run. */}
          {keyState?.has_key && <div className="flex items-center gap-3 mt-2">
            <button className="underline text-[#111] text-xs" disabled={checkingRepeat} onClick={() => void saveRepeatingPlay(query.trim(), icp.icp)}>{savedPlayDaily ? 'Repeat this daily' : 'Watch this weekly'}</button>
          </div>}
          {watchNote && <p className="text-xs text-gray-500 mt-1">{watchNote}</p>}
        </details>
      </>)}
      {trialRefused && !linkNote && <div className="mb-4" data-testid="trial-refusal"><TrialRefusalNotice reason={trialRefused.reason} billing={billing} planInterest={planInterest} onPlanInterest={setPlanInterest} /></div>}
      {jobId && status === 'loading' && !statusError && (
        <div className="card p-4 mb-4 flex items-center gap-3">
          <span className="inline-block h-4 w-4 rounded-full border-2 border-gray-500 border-t-white animate-spin" aria-hidden />
          <div className="text-sm text-gray-400">Loading this scan...</div>
        </div>
      )}
      {jobId && !statusError && (status === 'pending' || status === 'running') && (
        <div className="card p-5 mb-4 space-y-4" data-testid="scan-progress">
          <div className="flex items-center justify-between gap-2 flex-wrap text-sm text-[var(--ink-2)]">
            <span>You can leave this page and return to Leads to check progress.</span>
            {savedLink}
          </div>
          {/* The stages are what the scan record can honestly tell apart: queued, running (search + read), finishing (contacts
              + fit checks), done. Below it, each source that has started reports live (progress from the status poll). */}
          <Stepper steps={[
            { label: 'Read your profile and search', state: status === 'pending' ? 'live' : 'done', note: status === 'pending' ? `Queued${createdAt ? ` ${Math.max(0, Math.floor((now - createdAt) / 60))} min` : ''}` : undefined },
            { label: 'Search and read sources', state: status === 'running' ? 'live' : 'todo', note: status === 'running' ? `Searching...${startedAt ? ` ${Math.max(0, Math.floor((now - startedAt) / 60))} min` : ''}${lastActivityNote(now, lastProgressAt) && !lastActivityNote(now, lastProgressAt)!.quiet ? ` - ${lastActivityNote(now, lastProgressAt)!.text.toLowerCase()}` : ''}` : undefined },
            { label: 'Check fit and find contacts', state: status === 'running' && (live?.checking ?? 0) > 0 ? 'live' : 'todo' },
            { label: leadsSoFar > 0 ? `Found ${leadsSoFar} lead${leadsSoFar === 1 ? '' : 's'}` : 'Found leads', state: leadsSoFar > 0 ? 'live' : 'todo', note: leadsSoFar > 0 ? 'so far' : undefined },
          ]} />
          {/* Before the first lead the screen is never blank: what the search has found and is checking, in plain words. The
              names are companies being checked, shown grey; one becomes a lead below only when its research confirms it. */}
          {status === 'running' && liveProgressLine(live) && (
            <div className="space-y-2" data-testid="scan-live-progress" role="status" aria-live="polite">
              <div className="text-sm font-semibold">{liveProgressLine(live)}</div>
              {live!.companies.length > 0 && (
                <ul className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-[var(--ink-3,#9ca3af)]" data-testid="scan-live-companies" tabIndex={0} aria-label="Companies being checked">
                  {live!.companies.map(c => <li key={c.name} className={c.state === 'checking' ? 'text-[var(--ink-2)]' : undefined} data-state={c.state}>{c.name}{c.state === 'checking' ? ' (checking)' : ''}</li>)}
                </ul>
              )}
            </div>
          )}
          <SourceProgressList progress={progress} />
          {status === 'running' && lastActivityNote(now, lastProgressAt)?.quiet && <div className="text-sm text-[var(--ink-2)]" role="status" data-testid="scan-quiet">{lastActivityNote(now, lastProgressAt)!.text}</div>}
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm border-t border-[var(--line)] pt-3">
            <div>
              <span className="font-semibold">{status === 'pending' ? 'Queued - waiting to start.' : 'Scanning - this can take a few minutes.'}</span>
              <InfoTip label="About this scan">
                <span className="block">{leadsSoFar > 0 ? `${leadsSoFar} lead${leadsSoFar === 1 ? '' : 's'} so far` : status === 'pending' ? 'Not started' : 'Running'}{status === 'pending' ? (createdAt ? ` - queued ${Math.max(0, Math.floor((now - createdAt) / 60))} min ago` : '') : startedAt ? ` - running ${Math.max(0, Math.floor((now - startedAt) / 60))} min` : ''}{attempt ? ` - attempt ${attempt[0]} of ${attempt[1]}` : ''}</span>
                <span className="block mt-1" data-testid="run-sources">{core ? `Discovery sources this scan can use: ${usableLabels(core) || 'no usable primary discovery source'}.${enrichmentLabels(core) ? ` After discovery: ${enrichmentLabels(core)} (enrichment only).` : ''}` : 'Could not check which sources this scan can use.'}</span>
                <span className="block mt-1">If the search stalls, dazl checks whether it can safely continue.</span>
              </InfoTip>
            </div>
            <StopSearch key={jobId} jobId={jobId} onStopped={stopped} />
          </div>
        </div>
      )}
      {jobId && !statusError && status === 'enriching' && (
        <div className="card p-5 mb-4 space-y-4" role="status" data-testid="scan-progress">
          <Stepper steps={[
            { label: 'Read your profile and search', state: 'done' },
            { label: 'Search and read sources', state: 'done' },
            { label: 'Check fit and find contacts', state: 'live', note: 'Checking...' },
            { label: leadsSoFar > 0 ? `Found ${leadsSoFar} lead${leadsSoFar === 1 ? '' : 's'}` : 'Found leads', state: leadsSoFar > 0 ? 'live' : 'todo', note: leadsSoFar > 0 ? 'so far' : undefined },
          ]} />
          <div className="text-sm border-t border-[var(--line)] pt-3">
            <span className="font-semibold">Finishing - finding contacts and checking fit.</span>
            <InfoTip>{visibleLeads.length > 0 ? 'The leads below are not final yet. ' : ''}The scan is not done until this ends.</InfoTip>
            <p className="text-[var(--ink-2)] mt-1">You can return to Leads while checks continue.</p>
            {savedLink}
          </div>
        </div>
      )}
      {!compactWarnings && notices}
      {jobId && statusError && (
        <p role="status" className="text-[var(--ink-2)] text-sm mb-4" data-testid="scan-status-error">{statusError === 'not_found'
          ? <>That scan was not found in this account. <Link className="underline text-[#111]" href="/app/leads">View your past scans</Link>.</>
          : <>We couldn’t check progress. This search may still be running. <button type="button" className="btn-ghost btn-sm" onClick={() => { statusFails.current = 0; setStatusError(null) }}>Check progress</button> {savedLink}</>}</p>
      )}
      {awaitingResults && (readError ? (
        <div role="status" className="card p-4 mb-4 flex flex-wrap items-center gap-3 text-sm" data-testid="lead-read-error">
          <p className="flex-1 min-w-[12rem]">{leads.length > 0
            ? 'Couldn’t refresh these leads. Showing the last results we loaded for this search.'
            : status === 'done' ? 'This search finished, but we couldn’t load its leads.' : 'We couldn’t load the saved leads for this search.'} Retrying won’t run the search again.</p>
          <button type="button" className="btn-ghost btn-sm" disabled={readError.retrying} onClick={() => {
            setLeadReadError({ ...readError, retrying: true })
            void loadLeads('retry')
          }}>
            {readError.retrying ? 'Loading…' : 'Retry loading leads'}
          </button>
        </div>
      ) : <p role="status" className="text-sm mb-3">Loading saved leads…</p>)}
      {currentView && status === 'done' && (!awaitingResults || leads.length > 0) && <p className="text-sm font-semibold mb-3" data-testid="lead-total">{readyToContact} {readyToContact === 1 ? 'lead' : 'leads'} ready to contact</p>}
      {/* #1601: how the counted leads are reached, when not all by email. The list's filter counts a published email or phone only. */}
      {currentView && status === 'done' && (!awaitingResults || leads.length > 0) && routesLine && <p className="text-xs text-[var(--ink-2)] -mt-2 mb-3" data-testid="lead-ready-routes">{routesLine}</p>}
      {/* Not ready leads: listed apart, under the one count, never added to it. */}
      {currentView && status === 'done' && (roleUnconfirmed > 0 || likelyReady > 0) && <p className="text-xs text-[var(--ink-2)] -mt-2 mb-3" data-testid="lead-other-contacts">Not counted above: {roleUnconfirmed > 0 && <span data-testid="lead-role-unconfirmed-total">{roleUnconfirmed} with a contact who is not a confirmed buyer</span>}{roleUnconfirmed > 0 && likelyReady > 0 && ' · '}{likelyReady > 0 && <span data-testid="lead-likely-total">{likelyReady} with a likely email (not verified)</span>}</p>}
      {currentView && status === 'done' && <LookalikeExclusions reasons={quality?.drop_reasons} />}
      {/* The keyed panel moves around the results without losing its page when the first lead arrives. */}
      {[!leads.length && companyList, <Fragment key="lead-results">
      {process.env.NEXT_PUBLIC_DAZL_STAGING === '1' && <VerificationFixture />}
      {!jobId && pastJobs && pastJobs.length > 0 && (
        <section className="mb-6" aria-labelledby="your-plays">
          <h2 id="your-plays" className="text-xl font-bold tracking-tight mb-3">Past scans<InfoTip>Pick one to review its leads. Nothing runs until you start a new scan above.</InfoTip></h2>
          {pastJobs.length >= 20 && ready && ready !== 'failed' && (() => {
            const listed = new Set(pastJobs.map(job => job.id))
            const older = ready.scans.filter(scan => !listed.has(scan.job_id))
            return <details className="mb-3 text-sm">
              <summary className="cursor-pointer">Show older searches with ready leads</summary>
              {older.length > 0 ? <ul className="mt-2 space-y-1">
                {older.map((scan, index) => <li key={scan.job_id}>
                  <a className="underline" href={`/app/leads?job_id=${encodeURIComponent(scan.job_id)}`}>Older search {index + 1} · {scan.ready} ready</a>
                </li>)}
              </ul> : <p className="mt-2">No additional searches with ready leads in the Home results.</p>}
            </details>
          })()}
          {/* always mounted, so the failure is announced when it is filled in */}
          <div role="status" className="text-sm">{currentRuns === 'failed' && <p className="mb-3" data-testid="history-recorded">Showing each scan as it was when it finished: its current counts could not be loaded. Refresh to retry.</p>}</div>
          <div className="grid gap-3 md:grid-cols-2">
          {pastJobs.map(j => {
            // What the scan record says it ended as (lib/scan/scan-outcome.ts), with its one next step beside it.
            const o = scanOutcome(j)
            // The run's state in the same words as its Campaigns card, counted from the leads as they stand now (#1136,
            // lib/run-status.ts historyStatus); a scan Campaigns does not list keeps what it recorded
            const olderRun = olderRuns.get(j.id)
            const h0 = historyStatus(j, (currentRuns instanceof Map ? currentRuns.get(j.id) : undefined) ?? olderRun ?? undefined)
            const interrupted = interruptedSearch(j.status, j.error, j.lead_count > 0)
            const plain = plainRun(h0.run)
            const h = interrupted && !h0.run.spend_limit
              ? { ...h0, run: { ...h0.run, tag: j.lead_count > 0 ? 'Partial results' : 'Stopped', label: interrupted === 'storage' ? SAVE_FAILED_LABEL : interrupted === 'stopped' ? 'Search stopped' : 'This search ended early', detail: h0.run.free_search_kept ? FREE_SEARCH_NOT_USED : null }, next: null }
              : h0.run.group === 'technical' ? { ...h0, run: plain, next: plain.next } : h0
            // until the current counts arrive, no verdict at all: never the scan-time "N need your review" for a moment
            const pending = currentRuns === null && o.kind !== 'running' && o.kind !== 'enriching'
            const run = h.run, pill = pending ? 'Checking...' : run.tag
            const tone: Tone = pending ? 'grey' : runTone(run)
            const scanHref = `/app/leads?job_id=${j.id}`
            return (
              <div key={j.id} className="card p-4 sm:p-5 flex flex-col" data-testid="past-scan" data-outcome={o.kind} data-current={pending ? 'pending' : h.current ? 'yes' : 'recorded'}>
                <div className="flex items-start justify-between gap-3 mb-2">
                  <a href={scanHref} className="block min-w-0">
                    <div className="font-semibold leading-snug line-clamp-2" data-testid="past-scan-title">
                      {j.test_only && <span className="text-[var(--ink-3)]">test only · </span>}
                      {j.query ?? (j.csv_domain ? `CSV import: ${j.csv_domain}` : j.business_name)}
                    </div>
                  </a>
                  {o.kind === 'running' || o.kind === 'enriching' ? <span className="live-dot shrink-0 mt-1">{pill}</span> : <span className="shrink-0"><Pill tone={tone}>{pill}</Pill></span>}
                </div>
                <dl className="mb-3">
                  <div className="kv"><dt>Last run</dt><dd>{new Date(j.created_at * 1000).toLocaleString(undefined, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })}</dd></div>
                  <div className="kv"><dt>Leads</dt><dd><span className="font-semibold">{j.lead_count}</span> saved</dd></div>
                  <div className="kv"><dt>Result</dt><dd className="text-[var(--ink-2)]" data-testid="past-scan-result">{pending ? 'Counting its leads as they are now...' : <>{run.label}{run.detail && <InfoTip><span data-testid="outcome-detail">{run.detail}</span></InfoTip>}{!h.current && <span className="block text-xs text-[var(--ink-3)]" data-testid="as-recorded">As recorded when the scan finished{currentRuns instanceof Map && olderRun !== null ? ' (Campaigns does not list this scan)' : ''}.</span>}</>}</dd></div>
                </dl>
                {/* dazl-qa#14: a past scan that was cut short says so on its card, in plain sight, with the cause */}
                {!pending && <PartialMark cause={run.partial} className="mb-3 -mt-1" />}
                <div className="mt-auto flex flex-wrap gap-2">
                  <a className="btn-ghost btn-sm" href={scanHref}>{interrupted && j.lead_count > 0 ? 'Review saved leads' : 'Open'}</a>
                  {/* Leads reads job_id on mount, so opening a saved scan from this page needs a document navigation. */}
                  {!pending && h.next && (h.next.rerun ? <RetrySearch jobId={j.id} label={h.next.text} className="btn-ghost btn-sm" wrap="" testid="next-step" />
                    : h.next.href === scanHref ? <a className="btn-ghost btn-sm" href={scanHref} data-testid="next-step">{h.next.text}</a>
                    : h.next.href ? <GoLink className="btn-ghost btn-sm" href={h.next.href} testid="next-step">{h.next.text}</GoLink>
                    : <span className="text-xs text-[var(--ink-2)] self-center" data-testid="next-step">{h.next.text}</span>)}
                </div>
              </div>
            )
          })}
          </div>
          {olderJobs !== 'none' && <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
            <button type="button" className="btn-ghost btn-sm" disabled={olderJobs === 'loading'} onClick={() => { void showOlderJobs() }}>{olderJobs === 'loading' ? 'Loading older searches…' : 'Show older searches'}</button>
            <span role="status">{olderJobs === 'failed' ? 'Couldn’t load older searches. Try again.' : ''}</span>
          </div>}
        </section>
      )}
      {!compactWarnings && heldDetails}
      {jobId && savedLink && <div id="saved-leads" tabIndex={-1} className="scroll-mt-20" />}
      {jobId && (visibleLeads.length > 0 || chosen === 'research') && (() => {
        const n = cardCounts([...decisionLeads, ...rejectedHeld], scanEmails?.approved ?? null)
        const tabs: LeadTab[] = researchContacts.length || chosen === 'research' ? ['review', 'research', 'approved', 'rejected'] : ['review', 'approved', 'rejected']
        return <div className="flex flex-wrap items-center gap-2 mb-2">
          <div className="decision-tabs" role="tablist" aria-label="Filter leads" data-testid="lead-tabs">
            {tabs.map(t => {
              const label = { review: 'To decide', research: 'Research', approved: 'Approved', rejected: 'Rejected' }[t]
              const count = { review: n.toReview, research: researchContacts.length, approved: n.approved, rejected: n.rejected }[t]
              return <button key={t} type="button" role="tab" aria-selected={leadTab === t}
                onClick={() => switchTab(t)} data-testid={`tab-${t}`}>
                {label} <span>{count ?? <><span aria-hidden="true">?</span><span className="sr-only">Count unavailable</span></>}</span>
              </button>
            })}
          </div>
          <InfoTip label="About these counts"><span data-testid="card-counts-scope">Cards below, not counting Needs your review{!showSeen && repeats.collapsible ? ' or hidden already-seen leads' : ''}. </span>{n.approved === null ? <span data-testid="card-counts-note">Drafts could not be loaded, so Approved is unknown.</span> : <span data-testid="card-counts-note">Write a message makes a draft. A lead moves to Approved once you approve its email in Outreach.</span>}</InfoTip>
          {compactWarnings && warningSummary && <a href="#search-warnings" className="text-xs underline text-[var(--rust)]">{warningSummary}</a>}
        </div>
      })()}
      {jobId && cardResult && leads.some(l => l.id === cardResult.id) && <div className="card px-4 py-3 mb-3 flex flex-wrap items-center gap-3 text-sm" role="status" data-testid="card-result" data-kind={cardResult.kind}>
        {cardResult.kind === 'approved'
          ? <><Pill tone="mint">Approved</Pill><span className="flex-1"><span className="font-semibold">{cardResult.company}</span>: draft created.<InfoTip>Nothing is sent. You review and approve the email in Outreach first.</InfoTip></span><a className="btn-primary btn-sm" href={`/app/outreach?job_id=${jobId}`}>Review draft</a></>
          : <><Pill tone="pink">Rejected</Pill><span className="flex-1"><span className="font-semibold">{cardResult.company}</span>{cardResult.reason ? ` (${cardResult.reason})` : ''} left the list.<InfoTip>Kept with its evidence; it will not be drafted, sent or exported.</InfoTip></span><button type="button" className="btn-ghost btn-sm" disabled={!!contactPending[cardResult.id]} onClick={() => void quarantine(cardResult.id, true)}>Undo</button>
            {contactMsg[cardResult.id] && <span className="text-xs w-full">{contactMsg[cardResult.id]}</span>}</>}
        <button type="button" aria-label="Dismiss" className="text-[var(--ink-3)] hover:text-[var(--ink)]" onClick={() => setCardResult(null)}><Icon name="x" className="w-4 h-4" /></button>
      </div>}
      {leadTab === 'research' && <p className="text-xs text-[var(--ink-2)] mb-3" data-testid="research-contact-note">
        Published contacts with unconfirmed timing. Open a company to review its sources. These leads stay out of outreach.
      </p>}
      <div className={visibleLeads.length ? 'card overflow-hidden divide-y divide-[var(--line)]' : ''}>
        {visibleLeads.length === 0 && leadTab !== 'research' ? (
          // Loading, failed and status-error states have their own truthful copy above.
          // #1579: with no scan open, nothing is said until the past scans have been read ("No leads yet" beside a list of them was false).
          status === 'loading' || status === 'failed' || statusError || awaitingResults ? null
            : !jobId && !pastJobs ? null
            : renderZeroResultReason(zeroResultScan, jobId) ?? <p className="p-10 text-center text-gray-500 text-sm">{noEvent.length > 0
              ? 'No lead here has the event you asked for with a proven date. The companies dazl found are listed under No event found.'
              : unconfirmedTiming.length > 0
              ? 'Leads with unconfirmed timing are listed under Research only.'
              : status === 'done' && currentView?.marked && currentView.counts?.reviewable === 0
              ? 'No leads passed the checks for review.'
              : status === 'done' && currentView?.marked && !currentView.counts
              ? 'Lead results could not be checked. Refresh to try again.'
              : emptyLeadsMessage(status, 0, hiddenCount, currentView && !currentView.marked ? (currentView.discover ? reviewSplit.review.length : countLine?.needsReview) : 0, !showSeen && repeats.collapsible ? repeats.repeats : 0, !jobId && pastJobs ? pastJobs.filter(j => j.lead_count > 0).length : 0, currentView?.discover && !currentView.marked ? researchLeads.length : 0) ?? ''}</p>
        ) : (
          <LeadsTable leads={visibleLeads.filter(l => leadTab === 'rejected' ? !!l.quarantined_at : leadTab === 'research' ? researchIds.has(l.id) : researchIds.has(l.id) ? false : leadTab === 'approved' ? !l.quarantined_at && !!scanEmails?.approved.has(l.id) : !l.quarantined_at && !scanEmails?.approved.has(l.id))} tab={leadTab} jobId={jobId} icpWho={icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : ''} drafted={scanEmails?.drafted ?? null} approved={Object.fromEntries([...scanEmails?.approved ?? []].map(id => [id, true]))} researchIds={researchIds} onVisibleIds={setVisibleIds} bulk={bulkActions} openId={panelLead?.id ?? null} onOpen={openLeadPanel} />
        )}
      </div>
      {compactWarnings && warningSummary && <section className="mt-4" aria-labelledby="search-warnings">
        <h2 id="search-warnings" tabIndex={-1} className="w-fit scroll-mt-20 text-sm font-semibold mb-2">Search warnings and held results</h2>
        {notices}
        {heldDetails}
      </section>}
      {/* #1038: a search with leads gives the top of the page to the list (15 rows at 1440x900); the research kept with no
          date and the folded list of matching companies follow it. */}
      {jobId && (() => {
        const rows=undatedProofProspects([...remainingResearch,...reviewSplit.review]).filter(l=>peopleSearchable(l.review_reason))
        return rows.length>0 ? <details className="mt-4 text-xs text-[var(--ink-2)]" data-testid="proof-undated-prospects">
          <summary className="cursor-pointer">{rows.length} more kept for research, with no date on the source</summary>
          <p className="text-xs my-2">Kept for research, not counted as ready to contact. The source does not show a date for this. No date has been invented; these prospects will not be emailed automatically.</p>
          {rows.map(l=><div key={l.id} className="py-2 border-t"><strong>{l.company}</strong> — {l.name || 'Contact not found'}<span className="ml-2 text-xs">Date not shown on source</span><ResearchPublishedEmail lead={l}/><CompanyPhones lead={l}/><a className="text-xs underline" href={l.source_url} target="_blank" rel="noopener noreferrer nofollow">Open proof</a></div>)}
        </details>:null
      })()}
      </Fragment>, leads.length > 0 && companyList]}
      {/* One lead, opened beside the list: everything about it and every action on it lives here, not on the row. */}
      {panelLead && <aside data-testid="lead-panel" aria-label={`${panelLead.company}: details`} className="lead-panel">
        {panelHeader}
        <LeadHeatBadge lead={panelLead} holdOnly />
        {researchIds.has(panelLead.id)
          ? researchDetails(panelLead)
          : <>{leadCard(panelLead)}</>}
      </aside>}
      {repeats.collapsible && (
        <button onClick={() => setShowSeen(v => !v)} className="text-gray-500 hover:text-white text-xs mt-2 block">
          {showSeen ? 'Hide leads from earlier scans' : `Show ${repeats.repeats} lead${repeats.repeats === 1 ? '' : 's'} seen in your earlier scans`}
        </button>
      )}
      {currentView && (hiddenCount > 0 || showHidden) && (
        <button onClick={() => setShowHidden(v => !v)} className="text-gray-500 hover:text-white text-xs mt-2">
          {showHidden ? 'Hide hidden leads' : `Show ${hiddenCount} hidden lead${hiddenCount === 1 ? '' : 's'} (low fit or ungraded)`}
        </button>
      )}
      {/* The count line's own split (lib/scan/leads-view.ts reviewListSplit): a lead a check can still make usable is listed under "Needs your review",
          every other lead with a reason under "Research only" (#352: that copy never asks the user to check or confirm). A heading shows only with its rows. */}
      {([['review', reviewSplit.review, false], ['research', noEvent, true], ['research', remainingResearch, false]] as const).map(([part, rows, eventMissing]) => rows.length > 0 && (
        <div key={eventMissing ? 'no-event' : part} data-testid={`${eventMissing ? 'no-event' : part}-list`}>
          {part === 'review' ? <>
          <h2 className="text-sm font-semibold mt-8 mb-2">Needs your review</h2>
          <p className="text-gray-500 text-xs mb-3">dazl couldn’t verify these leads and won’t email them. Open the source before confirming a lead. It will appear in your list as confirmed by you. The source remains unverified by dazl.</p>
          </> : eventMissing ? <>
          <h2 className="text-sm font-semibold mt-8 mb-2" data-testid="no-event-heading">No event found ({rows.length})</h2>
          <p className="text-gray-500 text-xs mb-3" data-testid="no-event-intro">You asked for companies with a specific event. dazl found these companies, but no source it read proves that event with a date. They are kept apart from your results and won’t receive emails.</p>
          </> : <>
          <h2 className="text-sm font-semibold mt-8 mb-2" data-testid="research-heading">Research only</h2>
          <p className="text-gray-500 text-xs mb-3" data-testid="research-intro">dazl couldn’t verify a recent event for these companies. They won’t receive emails, and checking their sources does not make them ready. Each lead shows the reason and any other searches dazl tried. Try a different event or source in a new search.</p>
          </>}
          <div className="card divide-y divide-white/5">
            {rows.map(l => (
              <div key={l.id} className="p-4 text-sm" data-testid="review-row">
                <ReviewCompanyWebsite lead={l} />
                <LookalikeReasons fit={l.lookalike_fit} />
                {!l.quarantined_at && peopleSearchable(l.review_reason) && <div className="text-xs"><WebsiteProvenance lead={l} />{part === 'review' && <><PublishedEmailProvenance lead={l} /><CompanyPhones lead={l} /></>}</div>}
                {part === 'research' && !l.quarantined_at && <><ResearchPublishedEmail lead={l} /><CompanyPhones lead={l} /></>}
                <LikelyEmailProvenance lead={l}/>
                <RequestReply lead={l} />
                {/* #1037: a held lead names its person too (a labelled search result or site listing; it does not make the lead ready). No line when the
                    hold puts the company itself in doubt (lib/people/searchable-holds.ts), the lead was rejected or the row has no company: nobody is named for a company that may be the wrong one. */}
                {!!l.company && !l.quarantined_at && peopleSearchable(l.review_reason) && <PersonWithProvenance signalSource={l.source_url} nameOnly={onlyNameOnlyRows(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '')} p={leadPerson(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '', undefined, identityOf({ id: l.id, contact: l.contact }, l.enrichments ?? []))} />}
                <div className="text-gray-400">{plainResearchText(l.signal) ?? 'The event details need checking.'}</div>{hiringTimingLine(l.signal, l.signal_kind) && <div className="text-gray-400 text-xs" data-testid="hiring-not-buying">{hiringTimingLine(l.signal, l.signal_kind)}</div>}{newLeaderTimingLine({ signal: l.signal, signal_kind: l.signal_kind }) && <div className="text-gray-400 text-xs" data-testid="new-leader-not-budget">{newLeaderTimingLine({ signal: l.signal, signal_kind: l.signal_kind })}</div>}
                <span className="text-[#333] text-xs mr-3">{reviewTimingCopy(unconfirmedIds.has(l.id) ? (l.window_held && l.source_kind === 'discover' && discoverDateHold(l)) || 'Event timing and current need are unconfirmed.' : (reviewLabel(l.review_reason, l.source_kind) ?? 'Not verified'), l.timing_note)}</span>
                {(() => { const r = recoveryNote(l); return r && <p className="text-xs text-[#333] my-1" data-testid="review-recovery">{r.text}</p> })()}
                <DiscoveredVia l={l} />
                {/* #1036: the buyer's work email does not wait for the review (lib/people/work-email-review-lane.ts): same targets, same lookup. */}
                {(() => { const t = reviewLaneWorkEmailTargets(l, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : ''); return t.length > 0 ? <div data-testid="review-work-email"><WorkEmail leadId={l.id} initial={workEmailInitial(l.id)} targets={t} /></div> : null })()}
                {l.source_check && <div className="text-xs text-[#333] border-l-2 border-black/30 pl-3 my-2">
                  <p><strong>{sourceReadStatus(l.source_check.fetch_status)}</strong> · <time dateTime={new Date(l.source_check.checked_at * 1000).toISOString()}>{new Date(l.source_check.checked_at * 1000).toLocaleString()}</time></p>
                  {l.source_check.fetch_status === 'fetched' && <p>{l.source_check.quote_match ? (l.source_check.company_named ? 'The quote matched and the page named the company.' : 'The quote matched, but dazl couldn’t confirm the company name.') : 'The exact quote was missing.'} {l.source_check.contact_match ? 'The page listed the supplied email.' : 'No email was supplied or the page didn’t list it.'}</p>}
                  <p>{unconfirmedIds.has(l.id) && !l.day_verified ? 'Event date unconfirmed' : leadCardDateLine(l)}. This check only compares text. It doesn’t verify the claim, fit, buyer, current need or consent.</p>
                </div>}
                <EvidenceRecheck leadId={l.id} />
                {l.source_kind === 'hiring_feed' && <PageSignals leadId={l.id} />}
                <QualifyPreview leadId={l.id} allowRun={l.source_kind === 'hiring_feed'} sourceBlocked={['blocked_by_site','login_required'].includes(l.review_reason ?? '')} />
                {['quote_unconfirmed','source_review_required','event_timing_unconfirmed','event_date_bad_date','event_date_stale','event_date_future_date'].includes(l.review_reason ?? '') && l.evidence_excerpt && (
                  <div className="text-xs text-gray-500 mt-1">{quoteNote(l.source_check?.quote_match).prefix}&quot;{sourceQuoteDisplay(l.evidence_excerpt, discoverContact(l)?.email?.address ?? publishedEmail(l))}&quot;</div>
                )}
                {/* Labelled actions: check the source first, then confirm - worded for what confirming unlocks for this lead. */}
                {(() => {
                  const a = reviewAction(l)
                  const showAction = !l.quarantined_at && !currentView?.marked && !unconfirmedIds.has(l.id) &&
                    (part === 'review' || a.label === 'Keep as research' || a.label === 'Keep this signal')
                  return <div className="mt-3" data-testid="review-actions">
                  <div className="flex flex-wrap gap-2">
                    <a className="btn-ghost text-xs px-3 py-1.5" href={l.source_url} target="_blank" rel="noopener noreferrer nofollow">Open source</a>
                    {!l.quarantined_at && <button type="button" onClick={() => setRejecting(rejecting?.id === l.id ? null : { id: l.id, why: '' })} disabled={!!contactPending[l.id]} aria-expanded={rejecting?.id === l.id} className="btn-ghost text-xs px-3 py-1.5">Reject</button>}
                    {l.quarantined_at && <button type="button" onClick={() => void quarantine(l.id, true)} disabled={!!contactPending[l.id]} className="btn-ghost text-xs px-3 py-1.5">Undo rejection</button>}
                    {showAction && <button onClick={() => confirmReview(l.id)} disabled={!!contactPending[l.id]} className="btn-primary min-h-11 text-xs px-3 py-1.5">{a.label}</button>}
                  </div>
                  {l.quarantined_at && <p className="text-xs mt-2">{l.quarantine_reason || 'Rejected'}</p>}
                  {rejectForm(l)}
                  {rejecting?.id !== l.id && contactMsg[l.id] && <p role="status" className="text-xs mt-2">{contactMsg[l.id]}</p>}
                  {showAction && <p className="text-xs text-[#555] mt-1" data-testid="review-hint">{a.hint}</p>}
                </div> })()}
              </div>
            ))}
          </div>
        </div>
      ))}

      {(monitors.length > 0 || query.trim().length >= 3) && (
        <div className="mt-6" data-testid="monitors">
          <h2 className="text-sm font-semibold mb-2 text-gray-300">Scheduled searches</h2>
          <p className="text-gray-500 text-xs mb-2">Run a search on a schedule to see new companies here.</p>
          {query.trim().length >= 3 && (
            <button type="button" data-testid="create-monitor" onClick={() => void createMonitorFromSearch()} disabled={monBusy}
              className="btn-ghost text-xs px-3 min-h-11 min-w-11 mb-2 disabled:opacity-50">{monBusy ? 'Creating monitor…' : 'Monitor this search'}</button>
          )}
          {monCreated && !monError && <p className="text-green-400 text-xs mb-2" role="status" data-testid="monitor-created">Monitoring &ldquo;{monCreated}&rdquo;. New companies will appear here.</p>}
          <div className="space-y-1">
            {monitors.map(m => (
              <div key={m.id} data-testid="monitor-row" className="flex items-center gap-3 text-xs text-gray-400 bg-white/5 rounded px-3 py-2">
                <span className="flex-1 truncate">{m.query}</span>
                {m.last_new_count != null && <span className="text-green-400">+{runNewLabel('monitor', m.last_new_count)}</span>}
                <span>{m.run_count ?? 0} runs</span>
                <button onClick={() => toggleMonitor(m.id, !m.enabled)} className="hover:text-white">{m.enabled ? 'Pause' : 'Resume'}</button>
                <button onClick={() => removeMonitor(m.id)} className="hover:text-red-400">Delete</button>
              </div>
            ))}
          </div>
        </div>
      )}
      {(monError || monLoadError) && <div className="mt-2" role="alert" data-testid="monitor-error">
        {monError && <p className="text-red-400 text-xs mt-1">{monError}</p>}
        {monLoadError && <p className="text-red-400 text-xs mt-1">{monLoadError} <button className="underline" onClick={() => void loadMonitors()}>Try again</button></p>}
      </div>}
    </div>
  )
}
// GDELT's terms require a citation AND a link wherever its results are shown. Used in BOTH lanes (listed leads and the
// "Needs your review" rows): a stale, undated or blocked row is still displayed data. The publisher link is separate.
function DiscoveredVia({ l }: { l: { discovered_via?: string | null; discovered_via_link?: string | null } }) {
  if (!l.discovered_via || !l.discovered_via_link) return null
  return <span className="text-xs text-[#555] ml-2" data-testid="discovered-via">{l.discovered_via} (<a className="underline" href={l.discovered_via_link} target="_blank" rel="noopener noreferrer">gdeltproject.org</a>)</span>
}
