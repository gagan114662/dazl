'use client'
import { discoverContact, discoverCountParts, discoverLine, discoverUnconfirmed, isDiscoverLead, type DiscoverCounts } from '@/lib/discover/card'
import { CompanyFirstResultSummary } from '../company-first-result-summary'
import type { HomeResults } from '@/lib/outreach/home-results'
import type { HomeReady } from '@/lib/outreach/home-ready'
import type { CompanyFirstResultCounts } from '@/lib/scan/company-first-results'
import { CrmPush } from './crm-push'
import { FieldSource, PublishedEmailProvenance, ResearchPublishedEmail, WebsiteProvenance } from './field-provenance'
import { windowNotice } from '@/lib/scan/window-notice'
import { KEY_UNREADABLE_COPY } from '@/lib/error-copy'
import { proNote } from '@/lib/trial-copy'
import { zeroResultReason } from '@/lib/zero-result-reason'
import { searchFailureMessage } from '@/lib/scan/source-error-copy'
import RetrySearch from './retry-search'
import TrialRefusalNotice, { takeGoogleLinkResult } from '../trial-refusal-notice'
import { planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { providerIssueText, type ProviderIssue } from '@/lib/scan/provider-issue-text'
import { COST_PER_PASS_SCOPE, costPerShownLead, type CostPerVerificationPass } from '@/lib/scan/cost-per-verification-pass'
import { emptyLeadsMessage, lastRunNewLabel, readyRepeats, repeatingSearchesCopy, reviewListSplit, reviewTimingCopy, scanCountTags, scoreLabel, quoteNote, timingHeadline, visibleReadyLeads, type CurrentScanSplit } from '@/lib/scan/leads-view'
import { eventTypeLabel } from '@/lib/events/labels'
import { companySearchEligible, findContactOffered } from '@/lib/scan/find-contact-eligible'
import { contactsFromEnrichments, onlyNameOnly, peopleSourceText, type RankedPerson } from '@/lib/people/rank'
import { identityOf } from '@/lib/scan/opportunity'
import { leadPerson, personBasis, NO_BUYER, type LeadPerson } from '@/lib/people/lead-person'
import { peopleSearchable } from '@/lib/people/searchable-holds'
import { NAME_ONLY_REASON } from '@/lib/people/company-tie'
import { currencyText, splitByCurrency } from '@/lib/people/currency'
import { ResearchRationale } from './research-rationale'
import { undatedProofProspects } from '@/lib/scan/proof-undated'
import { OpportunityCardView } from './opportunity-card'
import { cardCounts, leadCardSummary } from '@/lib/scan/lead-card'
import LeadsTable from './leads-table'
import { reviewAction } from '@/lib/scan/review-action'
import { isUnconfirmedTimingResearch, uncheckableCause } from '@/lib/lead-state'
import { recoveryNote } from '@/lib/lead-state'
import { coreSources, usableLabels, enrichmentLabels, type KeyState, type ServerSources } from '@/lib/scan/source-availability'
import { barCopy, scanCounts } from '@/lib/outreach/scan-drafts'
import { publishedEmail, publishedContact, displayedEmailSource, emailsInText, contactSearchNote, domainBasisNote, domainBasisText } from '@/lib/outreach/published-email'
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
import QualifyPreview from './qualify-preview'
import EvidenceRecheck from './evidence-recheck'
import PageSignals from './page-signals'
import SourceMetrics from './source-metrics'
import { WarmConnections, WarmPath } from './warm-path'
import WorkEmail, { type WorkEmailInitial } from './work-email'
import { siteSettled, targetKey, workEmailOffered, workEmailTargets } from '@/lib/people/work-email-eligible'
import VerificationFixture from './verification-fixture'
import { leadCardDateLine } from '@/lib/scan/date-copy'
import { evidenceOriginLabel, purgedNote } from '@/lib/scan/evidence-origin'
import { historyStatus, runTone, type CampaignRun } from '@/lib/run-status'
import { reviewLaneWorkEmailTargets } from '@/lib/people/work-email-review-lane'
import { outcomeOwnCopy, scanOutcome, type ScanOutcome } from '@/lib/scan/scan-outcome'
import { doneNotice, type DoneNotice } from '@/lib/scan/done-notice'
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
import { fpTypeLabel } from '@/lib/signals/first-party-labels'
import { runNewLabel } from '@/lib/run-new-label'
import { trackClient } from '@/lib/analytics/track-client'

// Reject on the card is the existing reversible quarantine, with its own reason so the card can say "Rejected".
// Reject asks for an optional reason (a preset or a few words); it is stored as "Rejected" or "Rejected: <reason>".
// A preset is also a structured reason (#385, lib/scan/feedback.ts): later runs do not bring that account, person or
// event back, and Undo resets it. Free text alone only quarantines: nothing is learned from it. Wrong person needs a
// person on the lead, wrong timing a dated event, so they are offered only then.
const NO_GUESSES: unknown[] = [] // a stable empty list: the work-email panel resyncs its guesses when this identity changes
const REJECT_PRESETS: { label: string; code: string; needs?: 'person' | 'date' }[] = [
  { label: 'Wrong industry', code: 'wrong_industry' }, { label: 'Wrong location', code: 'wrong_location' },
  { label: 'Wrong person', code: 'wrong_person', needs: 'person' }, { label: 'Wrong timing', code: 'wrong_timing', needs: 'date' },
  { label: 'Competitor', code: 'competitor' }, { label: 'Already a customer', code: 'existing_relationship' }, { label: 'Not useful', code: 'not_useful' },
]
const presetsFor = (l: { name: string; contact: string | null; event_date: string | null }) =>
  REJECT_PRESETS.filter(p => p.needs === 'person' ? !!(l.name.trim() || l.contact) : p.needs === 'date' ? /^\d{4}-\d{2}-\d{2}$/.test(l.event_date ?? '') : true)
const rejectReason = (why: string) => { const t = why.replace(/\s+/g, ' ').trim().slice(0, 120); return t ? `Rejected: ${t}` : 'Rejected' }
const isRejection = (r: string | null | undefined) => !!r && /^Rejected(:|$)/.test(r)
interface Lead { signal_kind?: string | null; company_first_published_email?: { address: string; source_url: string; display_only: true } | null; timing?: 'proof_backed' | 'unconfirmed'; timing_reason?: string | null; day_verified?: boolean; window_missed?: boolean; timing_note?: string | null; evidence_copy_id?: string | null; evidence_purged_at?: number | null; evidence_origin?: string | null; own_fetch_failure?: string | null; discovered_via?: string | null; discovered_via_link?: string | null; quarantined_at?: number | null; quarantine_reason?: string | null; source_kind?: string | null; contact_context?: {excerpt:string;source_url:string}|null; currentness_held?: boolean; window_held?: boolean; gate_held?: boolean; stored_intent?: number | null; stored_why?: string | null; fit_rationale?: string | null; timing_proof_gap?: string | null; source_check?: {fetch_status:string;quote_match:boolean;company_named:boolean;contact_match:boolean;checked_at:number} | null; sequence?: { status: string; step: number; next_due_at: number | null; stop_reason: string | null } | null; id: string; name: string; company: string; contact: string | null; signal: string; source_url: string; score: number; evidence_excerpt: string | null; event_date: string | null; date_status: string | null; confidence: number | null; review_reason: string | null; company_domain: string | null; human_confirmed_at: number | null; human_confirmed_from: string | null; fit: number | null; intent: number | null; action: number | null; why: string | null; signals: string | null; icp_match: string | null; watch_new?: number; seen_before?: number; stage?: string | null; enrichments?: { connector: string; kind: string; value: string; label: string | null; confidence: number | null; source_url: string; source_date: string; retrieved_at?: number; entity_status?: 'heuristic' | 'unconfirmed' | null }[]; events?: { id: string; event_type: string; summary: string; source_url: string; source_published_at: string | null; last_seen_at: number; fresh: boolean; entity_status?: 'heuristic' | 'unconfirmed' | null }[]; priority?: { graded: boolean; fit: number | null; intent: number | null; action: number | null; evidence_score: number; reasons: string[]; uncounted: string[] } | null; lookalike?: { state: 'insufficient' | 'scored'; cohort_size: number; matches: number; matched_on: string[] } | null }
interface Icp { summary: string; who: string[]; industries: string[]; sizes: string[]; where: string[]; signals: string[]; exclude: string[]; country?: string; language?: string; window_days?: number; research?: unknown }
interface JobSummary { id: string; status: string; error: string | null; query: string | null; business_name: string; csv_domain: string | null; created_at: number; finished_at: number | null; candidates: number | null; verified: number | null; needs_review: number | null; dropped: number | null; lead_count: number; test_only: boolean }
interface Watch { id: string; query: string; active: boolean; next_run_at: number | null; last_run_at: number | null; paused_reason: string | null; last_job_id: string | null; last_status: string | null; new_leads: number; auto?: boolean }
interface Monitor { id: string; query: string; interval_hours: number; enabled: number; paused_reason: string | null; next_run_at: number | null; last_new_count: number | null; run_count: number }
interface Quality { candidates: number; passed: number | null; needs_review: number | null; dropped: number | null; drop_reasons: Record<string, number> }
interface CsvRow { domain: string; status: 'pending' | 'skipped' | 'queued' | 'running' | 'done' | 'failed'; job_id: string | null; leads: number | null; error: string | null }
interface CsvBatch { batch_id: string; total: number; note: string | null; counts: Record<string, number>; rows: CsvRow[]; quota_stop?: boolean }
interface CommenterRow { profile_url: string; name: string; name_source: 'csv' | 'derived'; title: string | null; company: string | null; lead_id: string | null }
interface CommenterBatch { batch_id: string; context: string; total: number; note: string | null; job_id: string | null; rows: CommenterRow[] }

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
  return <PersonLine {...props} sourceLink={<> · <FieldSource field="Contact" source={source} testId="lead-person-source" /></>} />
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

const REASON: Record<string, string> = {
  excerpt_not_on_page: 'quote not on the page', no_excerpt: 'no usable quote', entity_mismatch: 'company not named in the quote', no_company: 'no company name',
  stale: 'older than 12 months', date_conflict: 'page shows an older date', future_date: 'date in the future', bad_date: 'unreadable date', low_confidence: 'low confidence',
  contradicted: 'page contradicts the claim', claim_unclear: 'page does not clearly support the claim', page_unreachable: 'page could not be loaded', page_not_found: 'page no longer exists',
  source_cap: 'over the 3-per-page cap',
  url_refused: 'unsafe or unsupported address', duplicate: 'duplicate company',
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

// Enrichment labels join example titles with '; ' - older rows can repeat one
// title per posting. Show each distinct title once; the count stays untouched.
function dedupeLabel(label: string): string {
  const seen = new Set<string>()
  return label.split('; ').map(t => t.trim()).filter(t => {
    const k = t.toLowerCase()
    if (!t || seen.has(k)) return false
    seen.add(k)
    return true
  }).join('; ')
}

type ZeroResultScan = {
  status: string
  lead_count?: number | null
  query?: string | null
  error?: string | null
  outcome?: Pick<ScanOutcome, 'kind' | 'label' | 'detail' | 'next'> | null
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

function renderZeroResultReason(scan: ZeroResultScan | null) {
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
      {next ? <a href={next.href} className="btn-ghost btn-sm mt-3">{next.text}</a>
        : <p className="mt-1">{helper.nextStep}</p>}
      {!next && helper.action && <a href={helper.action.href} className="btn-ghost btn-sm mt-3">{helper.action.label}</a>}
    </div>
  )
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
  viewedJob.current = jobId ?? ''
  const [status, setStatus] = useState<string>('')
  const [zeroResultStatus, setZeroResultStatus] = useState<{ jobId: string; scan: ZeroResultScan } | null>(null)
  const [leadsSoFar, setLeadsSoFar] = useState(0)
  // Live per-source progress from the status poll; null when the response had none (older server or a failed read).
  const [progress, setProgress] = useState<SourceProgress[] | null>(null)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [lastProgressAt, setLastProgressAt] = useState<number | null>(null)
  const [createdAt, setCreatedAt] = useState<number | null>(null)
  const [attempt, setAttempt] = useState<[number, number] | null>(null)
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  const [cancelNote, setCancelNote] = useState('')
  const [leads, setLeads] = useState<Lead[]>([])
  // #1082: the run was limited by the platform's share of the search budget (from the status read)
  // keyed to the job it was read for: a previous run's note never shows under another job
  const [marketNotice, setMarketNotice] = useState<{ job: string; text: string } | null>(null)
  const [capacityNote, setCapacityNote] = useState<{ job: string; text: string } | null>(null)
  const [quality, setQuality] = useState<Quality | null>(null)
  const [heldView, setHeldView] = useState<{ jobId: string; items: { id: string; company: string; source_url: string; signal: string | null; event_date: string | null; hold_reason: string }[] } | null>(null)
  // a new scan never shows the previous scan's held candidates: the list is tied to the job it was read for
  const heldCandidates = heldView?.jobId === jobId ? heldView.items : []
  const [resultView, setResultView] = useState<{ jobId: string; counts: CompanyFirstResultCounts | null; marked: boolean; discover?: DiscoverCounts | null } | null>(null)
  const [cost, setCost] = useState<{ estimate: { total: { min: number; max: number }; trial_cap_line?: string | null }; actual: { summary: string; model_usd: number | null; within: string } | null; per_verification_pass?: CostPerVerificationPass; model_scope?: string } | null>(null)
  // Provider failures during THIS scan (rejected/rate-limited key etc.). null = audit store unreadable: not recorded, never read as 'no issues'.
  const [providerIssues, setProviderIssues] = useState<ProviderIssue[] | null>(null)
  const [providerIssuesUnknown, setProviderIssuesUnknown] = useState(false) // API said null: record unreadable - not an all-clear
  const [jobError, setJobError] = useState('')
  const [failedOwnCopy, setFailedOwnCopy] = useState<string | null>(null) // #1157: a failed job's own outcome words when they name a source that failed (lib/scan/scan-outcome.ts outcomeOwnCopy)
  const [failedRefusal, setFailedRefusal] = useState<ScanOutcome['refusal'] | null>(null) // dazl-qa#48: a refusal that used nothing, and what the person can do about it
  const [doneNote, setDoneNotice] = useState<DoneNotice | null>(null) // what a finished scan says above its leads: a free scan's spending stop, or a result that is partial and why (lib/scan/done-notice.ts)
  const [enrichInterrupted, setEnrichInterrupted] = useState(false) // enrichment started but never ended (crash/restart): contacts and fit may be incomplete
  const [emptyReason, setEmptyReason] = useState<string | null>(null) // why a scan that read pages still extracted nothing (counts only)
  const [stopRefusalReason, setStopRefusalReason] = useState<string | null>(null) // the recorded stop provenance; null = no reason kept (legacy), so budget words stay neutral
  const [statusError, setStatusError] = useState<'not_found' | 'unavailable' | null>(null)
  const statusFails = useRef(0)
  // Polling resumes a pending scan (a retry or a job reaped after a restart is only picked up by the status poll), so an adopted job is polled normally. ?passive=1 on the URL is the explicit no-kick QA mode: it never starts the runner, but a stale job may still be reaped to pending (not read-only).
  const passiveJob = useRef(false)

  const [drafted, setDrafted] = useState<Record<string, string>>({})
  const [crmOn, setCrmOn] = useState(false)
  const [watches, setWatches] = useState<Watch[]>([])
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
  const [csvInvalid, setCsvInvalid] = useState<{ line: string; reason: string }[]>([])
  const [csvBusy, setCsvBusy] = useState(false)
  async function importCsv(file: File) {
    setCsvNote(''); setCsvInvalid([]); setCsvBusy(true)
    const text = await file.text().catch(() => '')
    const r = await fetch('/api/scan/csv', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ csv: text }) })
    const j = await r.json().catch(() => ({}))
    setCsvBusy(false)
    if (!r.ok) {
      setCsvNote(j.error === 'pro_only' ? `Bulk import is a Pro feature. ${proNote(billing)}` : j.error === 'no_api_key' ? 'Bulk import is not available right now. Try again later.' : j.error === 'No valid domains found' ? 'No valid domains found - one domain per line, like acme.com.' : j.error || 'Could not import the file')
      if (Array.isArray(j.invalid)) setCsvInvalid(j.invalid)
      return
    }
    setCsvInvalid(j.invalid ?? [])
    setCsvNote(`${j.accepted} domain${j.accepted === 1 ? '' : 's'} imported${j.overflow ? `, first ${j.max_domains} only` : ''}. Each runs as one scan and counts toward your monthly scans.${j.message ? ` ${j.message}.` : ''}`)
    void pollCsv(j.batch_id)
  }
  async function pollCsv(batchId: string) {
    const r = await fetch(`/api/scan/csv/${batchId}`).catch(() => null)
    if (r?.ok) setCsvBatch(await r.json())
  }
  const [cmtBatch, setCmtBatch] = useState<CommenterBatch | null>(null)
  const [cmtNote, setCmtNote] = useState('')
  const [cmtInvalid, setCmtInvalid] = useState<{ line: string; reason: string }[]>([])
  const [cmtBusy, setCmtBusy] = useState(false)
  const [cmtText, setCmtText] = useState('')
  const [cmtContext, setCmtContext] = useState('')
  async function importCommenters() {
    setCmtNote(''); setCmtInvalid([]); setCmtBusy(true)
    const r = await fetch('/api/scan/commenters', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ csv: cmtText, context: cmtContext }) })
    const j = await r.json().catch(() => ({}))
    setCmtBusy(false)
    if (!r.ok) {
      setCmtNote(j.error === 'pro_only' ? `Commenter import is a Pro feature. ${proNote(billing)}` : j.error || 'Could not import')
      if (Array.isArray(j.invalid)) setCmtInvalid(j.invalid)
      return
    }
    setCmtInvalid(j.invalid ?? [])
    setCmtNote(`${j.accepted} ${j.accepted === 1 ? 'person' : 'people'} imported${j.overflow ? `, first ${j.max_profiles} only` : ''}. They are in the table below; company enrichment runs in the background.${j.mode === 'urls' ? ' Names guessed from the link are marked derived.' : ''}`)
    setCmtText('')
    void pollCommenters(j.batch_id)
  }
  async function pollCommenters(batchId: string) {
    const r = await fetch(`/api/scan/commenters/${batchId}`).catch(() => null)
    if (r?.ok) setCmtBatch(await r.json())
  }
  async function deleteCommenters() {
    if (!cmtBatch) return
    setCmtBusy(true)
    const r = await fetch(`/api/scan/commenters/${cmtBatch.batch_id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } })
    setCmtBusy(false)
    if (r.ok) { setCmtBatch(null); setCmtNote('Batch deleted - its leads and enrichments are gone.') }
    else setCmtNote('Could not delete the batch')
  }
  useEffect(() => { void fetch('/api/scan/commenters').then(r => r.ok ? r.json() : null).then(j => { if (j?.batch) setCmtBatch(j.batch) }).catch(() => {}) }, [])

  async function resumeCsv() {
    if (!csvBatch) return
    setCsvBusy(true)
    const r = await fetch(`/api/scan/csv/${csvBatch.batch_id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    const j = await r.json().catch(() => ({}))
    setCsvBusy(false)
    if (!r.ok) { setCsvNote(j.error === 'quota_exceeded' ? 'Monthly scans are used up.' : j.error === 'batch_budget_unknown' ? (j.message || 'This batch cannot be resumed. Re-import the file to run the remaining domains.') : j.error || 'Could not resume'); return }
    setCsvBatch(j)
  }
  // The cards open on what is left to decide; an approved card moves to Approved (it became a draft) and a rejected one to
  // Rejected (it leaves the list), each with a one-line result above the list.
  const [leadTab, setLeadTab] = useState<'review' | 'approved' | 'rejected'>('review')
  // #1038: the list defaults to a dense table; the choice survives reloads like the sort does.
  const [leadsView, setLeadsView] = useState<'table' | 'cards'>(() => { try { return typeof localStorage !== 'undefined' && localStorage.getItem('leads-view') === 'cards' ? 'cards' : 'table' } catch { return 'table' } })
  const chooseLeadsView = (v: 'table' | 'cards') => { setLeadsView(v); try { localStorage.setItem('leads-view', v) } catch { /* the choice just will not persist */ } }
  const [cardResult, setCardResult] = useState<{ kind: 'approved' | 'rejected'; id: string; company: string; reason?: string } | null>(null)
  const [otherActiveJobId, setOtherActiveJobId] = useState<string | null>(null)
  const [otherActiveReadFailed, setOtherActiveReadFailed] = useState(false)
  const csvActive = !!csvBatch && ((csvBatch.counts.queued ?? 0) + (csvBatch.counts.running ?? 0) > 0)
  useEffect(() => {
    if (!csvActive || !csvBatch) return
    const t = setInterval(() => void pollCsv(csvBatch.batch_id), 5000)
    return () => clearInterval(t)
  }, [csvActive, csvBatch?.batch_id])

  const [hiddenCount, setHiddenCount] = useState(0)
  // The page's stored Find work email answers, read once with the leads (#1182): no per-lead GET on load.
  const [workEmailPage, setWorkEmailPage] = useState<{ providers: WorkEmailInitial['providers']; providers_by_lead?: Record<string, WorkEmailInitial['providers']>; lookups: Record<string, WorkEmailInitial['lookups']>; guesses?: Record<string, unknown> } | null>(null)
  // One empty list per page read: stable across re-renders, new on every refresh, so the panel keeps a click only until the next read
  // (shownWorkEmails, #1036 / #1250).
  const noLookups = useMemo<unknown[]>(() => (workEmailPage ? [] : []), [workEmailPage])
  const workEmailInitial = (leadId: string): WorkEmailInitial | undefined => workEmailPage ? { providers: workEmailPage.providers_by_lead?.[leadId] ?? workEmailPage.providers, lookups: workEmailPage.lookups[leadId] ?? noLookups, guesses: workEmailPage.guesses?.[leadId] ?? NO_GUESSES } : undefined
  const [showHidden, setShowHidden] = useState(false)
  const [showSeen, setShowSeen] = useState(false)
  async function confirmReview(leadId: string) {
    const r = await fetch(`/api/leads/${leadId}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    if (r.ok) setLeads(ls => ls.map(l => l.id === leadId ? { ...l, human_confirmed_at: Math.floor(Date.now() / 1000), human_confirmed_from: l.review_reason ?? 'legacy_currentness_review', review_reason: null, currentness_held: !!l.window_held || !!l.gate_held || !!uncheckableCause(l.review_reason) } : l))
  }
  async function withdrawConfirm(leadId: string) {
    const r = await fetch(`/api/leads/${leadId}/confirm`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' })
    if (r.ok) setLeads(ls => ls.map(l => l.id === leadId ? { ...l, review_reason: l.human_confirmed_from === 'legacy_currentness_review' ? null : l.human_confirmed_from, human_confirmed_at: null, human_confirmed_from: null, currentness_held: l.confidence !== null || !!l.window_held } : l))
  }
  // Quarantine (wrong company / wrong contact details): kept with its evidence, never drafted, sent or exported. Reversible.
  // The lead whose Reject was clicked: its optional reason row is open until confirmed or cancelled.
  const [rejecting, setRejecting] = useState<{ id: string; why: string } | null>(null)
  async function confirmReject() {
    if (!rejecting) return
    const { id, why } = rejecting
    setRejecting(null)
    if (await quarantine(id, false, rejectReason(why), REJECT_PRESETS.find(p => p.label === why.trim())?.code)) setCardResult({ kind: 'rejected', id, company: leads.find(l => l.id === id)?.company ?? 'This lead', reason: why.trim() || undefined })
  }
  async function quarantine(leadId: string, release = false, reason = 'Wrong company or wrong contact details', feedbackReason?: string) {
    const r = await fetch(`/api/leads/${leadId}/quarantine`, { method: release ? 'DELETE' : 'POST', headers: { 'content-type': 'application/json' }, body: release ? '{}' : JSON.stringify(feedbackReason ? { reason, feedback_reason: feedbackReason } : { reason }) })
    if (r.ok && release) setCardResult(c => c?.id === leadId ? null : c)
    if (!r.ok) return false
    setLeads(ls => ls.map(l => l.id === leadId ? { ...l, quarantined_at: release ? null : Math.floor(Date.now() / 1000), quarantine_reason: release ? null : reason } : l))
    return true
  }
  const [contactMsg, setContactMsg] = useState<Record<string, string>>({})
  async function findContact(leadId: string) {
    setContactMsg(m => ({ ...m, [leadId]: 'Searching the company website...' }))
    let msg = 'Could not run the contact search'
    try {
      const r = await fetch(`/api/leads/${leadId}/find-contact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      const j = await r.json().catch(() => ({}))
      if (r.ok) { msg = j.found > 0 ? `Found ${j.found} published contact${j.found === 1 ? '' : 's'} on the company's own pages.` : 'No published contact found on the pages checked. This does not prove none exists.'; await loadLeads() }
      else if (j?.error) msg = String(j.error)
    } catch { /* keep the generic message */ }
    setContactMsg(m => ({ ...m, [leadId]: msg }))
  }
  const [reviewMsg, setReviewMsg] = useState<Record<string, string>>({})
  async function domainReview(leadId: string, action: 'confirm' | 'withdraw', binding?: string | null) {
    let msg = 'Could not save that check'
    try {
      const r = await fetch(`/api/leads/${leadId}/domain-review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, binding }) })
      const j = await r.json().catch(() => ({}))
      if (r.ok) { msg = ''; await loadLeads() } else { if (j?.stale) await loadLeads(); if (j?.error) msg = String(j.error) }
    } catch { /* keep the generic message */ }
    setReviewMsg(m => ({ ...m, [leadId]: msg }))
  }
  // Approve on the card = the existing Draft email action: it creates a draft for review in Outreach and never sends.
  // The server (createDraft) re-checks every identity, quote, date and contact gate.
  // In flight: one request per click burst; after a failure the button comes back so the user can retry.
  const [approving, setApproving] = useState<Record<string, boolean>>({})
  const [approved, setApproved] = useState<Record<string, boolean>>({})
  const approvingRef = useRef<Set<string>>(new Set())
  async function approveLead(leadId: string) {
    if (approvingRef.current.has(leadId)) return
    approvingRef.current.add(leadId); setApproving(a => ({ ...a, [leadId]: true }))
    try { const id = await makeDraft(leadId); if (id) { setApproved(a => ({ ...a, [leadId]: true })); window.location.assign(`/app/outreach?${jobId ? `job_id=${encodeURIComponent(jobId)}&` : ''}message_id=${encodeURIComponent(id)}`) } }
    finally { approvingRef.current.delete(leadId); setApproving(a => ({ ...a, [leadId]: false })) }
  }
  async function makeDraft(leadId: string): Promise<string | null> {
    // Network failure or a non-JSON body (proxy page, server error) must still show a message, never an unhandled rejection.
    let ok = false
    let messageId: string | null = null
    let message = 'Could not create the draft'
    try {
      const r = await fetch('/api/outreach', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lead_id: leadId }) })
      ok = r.ok
      const j = await r.json().catch(() => null) as { id?: unknown; code?: unknown; error?: unknown } | null
      if (r.ok && typeof j?.id === 'string' && /^[a-f0-9]{24}$/.test(j.id)) messageId = j.id
      if (r.status === 409 && j?.code === 'already_drafted') {
        const existing = await fetch('/api/outreach').then(x => x.ok ? x.json() : null)
        const saved = existing?.messages?.find((m: { lead_id: string; id: string; status: string }) => m.lead_id === leadId && ['draft','approved'].includes(m.status))
        if (saved && /^[a-f0-9]{24}$/.test(saved.id)) { messageId = saved.id; ok = true }
      }
      if (!ok && typeof j?.error === 'string' && j.error) message = j.error
    } catch { /* offline or aborted: keep the fixed message */ }
    setDrafted(d => ({ ...d, [leadId]: ok ? 'Draft created from the free template. Review it in Outreach. You can also choose Rewrite with AI there.' : message }))
    return ok ? messageId : null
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
      const r = await fetch(`/api/scan/status?job_id=${jobId}${passiveJob.current ? '&passive=1' : ''}`).catch(() => null)
      if (stop || poll < accepted) return
      // 404: this account cannot see that scan - terminal, say so and stop.
      if (r && r.status === 404) { accepted = poll; setStatusError('not_found'); return }
      // Network/5xx: the scan itself may be fine. Retry a few times, then surface a
      // status-load error with a retry affordance - never mark the scan failed.
      if (!r || !r.ok) {
        accepted = poll
        statusFails.current += 1
        if (statusFails.current >= 3) setStatusError('unavailable')
        return
      }
      const s = await r.json()
      if (stop || poll < accepted) return
      accepted = poll
      statusFails.current = 0
      const report = s.run_report?.at(-1)
      const notice = report?.attempt === s.attempts ? report?.market_notice : null
      setMarketNotice(typeof notice === 'string' ? { job: jobId, text: notice } : null)
      if (!stop) setZeroResultStatus((s.status === 'done' || (s.status === 'failed' && s.error === 'no_candidates')) && s.lead_count === 0 ? { jobId, scan: s } : null)
      setStatus(s.status); setEnrichInterrupted(s.enrichment?.state === 'interrupted'); setEmptyReason(typeof s.empty_reason === 'string' ? s.empty_reason : null); setCapacityNote(typeof s.capacity_note === 'string' ? { job: jobId!, text: s.capacity_note } : null); setStopRefusalReason(typeof s.stop_refusal_reason === 'string' ? s.stop_refusal_reason : null); setJobError(s.error ?? ''); setFailedOwnCopy(s.status === 'failed' ? outcomeOwnCopy(s.outcome) : null); setFailedRefusal(s.status === 'failed' ? (s.outcome as ScanOutcome | null)?.refusal ?? null : null); setDoneNotice(doneNotice(s)); setLeadsSoFar(s.lead_count ?? 0); setProgress(Array.isArray(s.progress) ? s.progress : null); setStartedAt(typeof s.running_since === 'number' ? s.running_since : null); setLastProgressAt(typeof s.last_progress_at === 'number' ? s.last_progress_at : null); setCreatedAt(s.created_at ?? null); setAttempt(s.attempts ? [s.attempts, s.max_attempts ?? 3] : null); setNow(Math.floor(Date.now() / 1000))
      setQuality(s.quality ?? null); setCost(s.cost ?? null); setProviderIssues(Array.isArray(s.provider_issues) ? s.provider_issues : null); setProviderIssuesUnknown(s.provider_issues === null)
      if (s.icp) setIcp({ icp: s.icp, source: s.icp_source, websiteReview:s.website_profile_review === 'confirmed', query: typeof s.query === 'string' ? s.query : null })
      // #1095: a search restored after linking Google stays in the box even when the open job has its own query
      if (typeof s.query === 'string' && s.query && queryShownFor.current !== jobId) { queryShownFor.current = jobId; setQuery(s.query) } // only the first job load after a restore keeps the restored search
    }
    void tick() // immediate first check: a done deep link must not sit on a loading state for a full interval
    const t = setInterval(tick, 5000)
    return () => { stop = true; clearInterval(t) }
  }, [jobId, status, statusError])

  const loadLeads = async () => {
    if (!jobId) return
    const l = await fetch(`/api/leads?job_id=${jobId}${showHidden ? '&all=1' : ''}`)
    if (l.ok) {
      const j = await l.json()
      if (Array.isArray(j.leads)) trackClient('leads_shown', { count: j.leads.length, job_id: jobId })
      setLeads(j.leads); setHeldView({ jobId: j.job_id, items: Array.isArray(j.held) ? j.held : [] }); setHiddenCount(j.hidden_count ?? 0); setWorkEmailPage(j.work_email ?? null)
      setResultView({ jobId, counts: j.company_first_counts ?? null, marked: j.company_first === true || j.company_first_counts != null, discover: j.discover_counts ?? null })
    }
  }
  useEffect(() => { if (status === 'done' || status === 'enriching') void loadLeads() }, [jobId, status, showHidden])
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
  // Leads of this scan that have an email made from them (any status but skipped): the cards' "Approved" count.
  const [draftedLeads, setDraftedLeads] = useState<Set<string> | null>(null)
  // Read from this scan's campaign record (GET /api/campaigns/<job>: every email made from this scan's leads, no cap),
  // not the account-wide Outreach list, which holds only the newest 200 and can miss an older scan's drafts.
  const loadScanDrafts = async () => {
    const id = jobIdRef.current
    const r = id ? await fetch(`/api/campaigns/${id}`).catch(() => null) : null
    const j = r?.ok ? await r.json().catch(() => null) : null
    setScanDrafts(j?.messages ? scanCounts(j.messages, leadIdsRef.current) : null)
    const ids = new Set(leadIdsRef.current)
    setDraftedLeads(Array.isArray(j?.messages) ? new Set((j.messages as { lead_id: string; status: string }[]).filter(m => ids.has(m.lead_id) && m.status !== 'skipped').map(m => m.lead_id)) : null)
  }
  const leadIdsRef = useRef<string[]>([])
  const jobIdRef = useRef<string | null>(null)
  jobIdRef.current = jobId
  leadIdsRef.current = leads.map(l => l.id)
  const leadKey = leads.map(l => l.id).join(',')
  useEffect(() => { if (leadKey) void loadScanDrafts() }, [leadKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { fetch('/api/crm').then(r => r.ok ? r.json() : null).then(j => setCrmOn(!!j?.configured)).catch(() => {}) }, [])
  const loadWatches = async () => {
    const r = await fetch('/api/watch').catch(() => null)
    if (r?.ok) { const j = await r.json(); setWatches(j.watches ?? []) }
  }
  useEffect(() => { queueMicrotask(() => { void loadWatches() }) }, [status])
  // Deep link: /app/leads?job_id=... (watch cards link here to show a past watch run).
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('job_id')
    if (id && /^[a-f0-9]{24}$/.test(id)) {
      passiveJob.current = new URLSearchParams(window.location.search).get('passive') === '1'
      queueMicrotask(() => { setJobId(id); setStatus('loading') })
    }
  }, [])
  // The address bar names the job on screen. A fresh scan started from an older scan's URL used to leave that old
  // job_id in the bar, so a refresh, copy or reopen showed the old result. Rewrite it in place (no navigation, no
  // fetch) whenever the viewed job changes; 'passive' belongs to the job it was opened with, so it is dropped then.
  useEffect(() => {
    if (!jobId) return
    const url = new URL(window.location.href)
    if (url.searchParams.get('job_id') === jobId) return
    url.searchParams.set('job_id', jobId); url.searchParams.delete('passive')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  }, [jobId])
  const watchReq = async (body: Record<string, unknown>) => {
    setWatchNote('')
    const r = await fetch('/api/watch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
    const j = r ? await r.json().catch(() => null) : null
    if (!r?.ok) { setWatchNote(j?.error ?? 'Could not update the watch.'); return }
    if (j?.error) setWatchNote(j.error)
    await loadWatches()
  }
  const [ready, setReady] = useState<HomeReady | 'failed' | null>(null)
  const [leadRowTotal, setLeadRowTotal] = useState<{ count: number; days: number } | 'failed' | null>(null)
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
  // #1136: each past scan's current status (the Campaigns card's: leads as they stand now), by scan id; 'failed' = the read
  // failed, so the cards say their counts are as recorded when the scan finished
  const [currentRuns, setCurrentRuns] = useState<Map<string, CampaignRun> | 'failed' | null>(null)
  // History: a returning user picks a past scan explicitly - nothing autoselects, so an
  // older job or a test fixture can never silently become the default view.
  useEffect(() => {
    if (jobId) return
    // a read that hangs is a failed read (the cards then say they are as recorded), never a page stuck on "checking"
    void fetch('/api/campaigns?view=history', { signal: AbortSignal.timeout(20000) }).then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then(j => { if (!Array.isArray(j?.campaigns)) throw new Error('shape'); setCurrentRuns(new Map((j.campaigns as CampaignRun[]).map(c => [c.id, c]))) })
      .catch(() => setCurrentRuns('failed'))
    void fetch('/api/scan/jobs').then(r => r.ok ? r.json() : null).then(j => { if (j) {
      const jobs: JobSummary[] = j.jobs ?? []
      setPastJobs(jobs)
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
      else if (params.get('latest') === '1') {
        const newest = jobs.find(x => !x.csv_domain && !x.test_only && x.status === 'done' && x.lead_count > 0)
        if (newest) window.location.replace(`/app/leads?job_id=${newest.id}`)
      }
    } }).catch(() => {})
  }, [jobId])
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
    if (jobId) return
    void fetch('/api/scan/latest').then(r => r.ok ? r.json() : null).then(j => {
      if (!j) return
      // Either order of responses: a job is being viewed (adopted, or named by the URL) => keep ITS query and profile.
      if (viewedJob.current || /^[a-f0-9]{24}$/.test(new URLSearchParams(window.location.search).get('job_id') ?? '')) return
      if (j.query && !query) setQuery(q => q || j.query)
      if (j.icp) setIcp({ icp: j.icp, source: j.icp_source ?? 'user', query: typeof j.query === 'string' ? j.query : null })
    }).catch(() => {})
  }, [])

  const core = coreSources(serverSrc, keyState)

  // #1238: repeats are collapsed only when something new remains (lib/scan/leads-view.ts visibleReadyLeads)
  const currentView = resultView?.jobId === jobId ? resultView : null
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
  const visibleLeads = visibleReadyLeads(readyCandidates, showSeen)
  const zeroResultScan = zeroResultStatus?.jobId === jobId && zeroResultStatus?.scan.status === status ? zeroResultStatus.scan : null
  const reviewSplit = reviewListSplit(leads)
  const researchLeads = [...reviewSplit.research, ...unconfirmedTiming]
  // #1122: the cost line divides by the leads this page shows, never by the scan's verified counter
  // currentView is set only by a successful GET /api/leads for this job: until then there is no per-lead line at all
  const perLead = costPerShownLead({ model_usd: cost?.actual?.model_usd ?? null, scanEnded: status === 'done' || status === 'failed', leads: readyCandidates, showSeen, leadsRead: currentView !== null })
  const repeats = readyRepeats(readyCandidates)

  return (
    <div className="p-4 sm:p-8 max-w-6xl mx-auto flex flex-col">
      {/* A scan's own page reads like a conversation: its progress and leads first, the next ask at the bottom. */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Leads</h1>
          <p className="text-[var(--ink-2)] text-sm mt-1">{jobId ? 'Approve the leads worth an email.' : 'Your searches and their leads.'}<InfoTip>Companies matching your search, with the signal and source for each. Match is a heuristic - review fit yourself.</InfoTip></p>
        </div>
        {showResultActions && <div className="flex gap-2 items-center">
          {/* The scan being viewed as one campaign: its play, every lead's status, drafts and sends. */}
          {jobId && <a className="btn-ghost btn-sm" href={`/app/campaigns/${jobId}`} data-testid="campaign-page-link"><Icon name="campaigns" className="w-4 h-4" />Campaign page</a>}
          <a className="btn-ghost btn-sm" href={jobId ? `/api/leads/export?job_id=${jobId}` : '/api/leads/export'}>Download CSV</a>
        </div>}
      </div>
      {leadRowTotal && <p className="mb-3 text-sm text-[var(--ink-2)]" data-testid="leads-overall-row-total">
        {leadRowTotal === 'failed' ? 'Could not load the total number of lead rows.' : <>
          Across your workspace, last {leadRowTotal.days} days: {leadRowTotal.count} lead {leadRowTotal.count === 1 ? 'row' : 'rows'} found.
        </>}
      </p>}
      {ready && (
        <p className="mb-3 text-sm text-[var(--ink-2)]" data-testid="leads-overall-total">
          {ready === 'failed' ? 'Could not check workspace lead totals. Refresh to retry.' : <>
            Last {ready.window_days} days: {ready.ready}{ready.capped ? ' or more' : ''} ready of {ready.judged} {ready.judged === 1 ? 'company' : 'companies'} checked{ready.scans.length > 0 && `, across ${ready.scans.length} ${ready.scans.length === 1 ? 'search' : 'searches'}`}{ready.capped ? ' so far.' : '.'}
          </>}
        </p>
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
          ? <><p className="text-sm text-[var(--ink-2)]">Searches start on the dazl home page: say what you sell and who buys it there. The results come back to this page.</p><NewSearchLink /></>
          : <AppSearchStart billing={billing} planInterest={planInterest} onPlanInterest={setPlanInterest} />}
      </div>
      {/* #1038: the results list owns the top of a finished scan (the dense table needs 15 rows on a
          1440x900 screen); saved research moves below the list with the play box and settings. */}
      {jobId && status === 'done' && <div className="order-last"><PlayResearch key={jobId} jobId={jobId} /></div>}
      {/* Everything that tunes a play lives in one drawer, closed by default: sources, imports, past source results and
          warm paths. The play box above stays the only thing asking for attention. */}
      <details className={`drawer card ${jobId ? 'order-last' : 'mb-6'}`} data-testid="play-settings">
        <summary><span className="flex items-center gap-2"><Icon name="sliders" className="w-4 h-4" />Settings for this play</span><span className="ml-auto text-xs font-normal text-[var(--ink-3)] hidden sm:inline">Imports, source results, warm paths</span></summary>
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
                  <input type="file" accept=".csv,.txt,text/csv,text/plain" disabled={csvBusy} onChange={e => { const f = e.target.files?.[0]; if (f) void importCsv(f); e.target.value = '' }} className="text-xs text-gray-300 file:mr-3 file:font-mono file:uppercase file:text-xs file:border file:border-black file:px-2 file:py-1 file:bg-transparent file:text-white hover:file:bg-black" />
                  {csvNote && <p className="text-xs text-gray-400 mt-2">{csvNote}</p>}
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
                  {cmtNote && <p className="text-xs text-gray-400 mt-2">{cmtNote}</p>}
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
          const wn = windowNotice(leads, icp.icp.window_days)
          if (!wn) return null
          return (
            <p className="text-xs text-[#555] mb-2">
              {wn.text}
            </p>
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
          <div className="flex items-center gap-3 mt-2">
            <button className="underline text-[#111] text-xs" onClick={() => void watchReq({ query: query.trim(), icp: icp.icp })}>Watch this weekly</button>
          </div>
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
      {jobId && (status === 'pending' || status === 'running') && (
        <div className="card p-5 mb-4 space-y-4" data-testid="scan-progress">
          {/* The stages are what the scan record can honestly tell apart: queued, running (search + read), finishing (contacts
              + fit checks), done. Below it, each source that has started reports live (progress from the status poll). */}
          <Stepper steps={[
            { label: 'Read your profile and play', state: status === 'pending' ? 'live' : 'done', note: status === 'pending' ? `Queued${createdAt ? ` ${Math.max(0, Math.floor((now - createdAt) / 60))} min` : ''}` : undefined },
            { label: 'Search and read sources', state: status === 'running' ? 'live' : 'todo', note: status === 'running' ? `Searching...${startedAt ? ` ${Math.max(0, Math.floor((now - startedAt) / 60))} min` : ''}${lastActivityNote(now, lastProgressAt) && !lastActivityNote(now, lastProgressAt)!.quiet ? ` - ${lastActivityNote(now, lastProgressAt)!.text.toLowerCase()}` : ''}` : undefined },
            { label: 'Check fit and find contacts', state: 'todo' },
            { label: leadsSoFar > 0 ? `Found ${leadsSoFar} lead${leadsSoFar === 1 ? '' : 's'}` : 'Found leads', state: 'todo', note: leadsSoFar > 0 ? 'so far' : undefined },
          ]} />
          <SourceProgressList progress={progress} />
          {status === 'running' && lastActivityNote(now, lastProgressAt)?.quiet && <div className="text-sm text-[var(--ink-2)]" role="status" data-testid="scan-quiet">{lastActivityNote(now, lastProgressAt)!.text}</div>}
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm border-t border-[var(--line)] pt-3">
            <div>
              <span className="font-semibold">{status === 'pending' ? 'Queued - waiting to start.' : 'Scanning - this can take a few minutes.'}</span>
              <InfoTip label="About this scan">
                <span className="block">{leadsSoFar > 0 ? `${leadsSoFar} lead${leadsSoFar === 1 ? '' : 's'} so far` : status === 'pending' ? 'Not started' : 'Running'}{status === 'pending' ? (createdAt ? ` - queued ${Math.max(0, Math.floor((now - createdAt) / 60))} min ago` : '') : startedAt ? ` - running ${Math.max(0, Math.floor((now - startedAt) / 60))} min` : ''}{attempt ? ` - attempt ${attempt[0]} of ${attempt[1]}` : ''}</span>
                <span className="block mt-1" data-testid="run-sources">{core ? `Discovery sources this scan can use: ${usableLabels(core) || 'no usable primary discovery source'}.${enrichmentLabels(core) ? ` After discovery: ${enrichmentLabels(core)} (enrichment only).` : ''}` : 'Could not check which sources this scan can use.'}</span>
                <span className="block mt-1">A scan that stops responding is retried automatically, up to {attempt?.[1] ?? 3} attempts.</span>
              </InfoTip>
            </div>
            <button type="button" className="btn-ghost btn-sm" onClick={async () => { const r = await fetch('/api/scan/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ job_id: jobId }) }); const j = await r.json().catch(() => ({})); setCancelNote(r.ok ? (j.note ?? 'Stop requested.') : 'Could not cancel: ' + (j.error ?? 'try again')); if (r.ok) setStatus('failed'); if (r.ok) setJobError('cancelled') }}>Stop this scan</button>
          </div>
          {cancelNote && <div className="text-[var(--ink-2)] text-xs">{cancelNote}</div>}
        </div>
      )}
      {jobId && status === 'done' && enrichInterrupted && (
        <div className="card p-4 mb-4 text-sm" role="status" data-testid="enrich-interrupted">
          <div>Contacts and fit checks did not finish for this scan.</div>
          <div className="text-gray-400 text-xs">The stage that finds contacts and checks fit stopped before it ended (for example a restart). {visibleLeads.length > 0 ? 'The leads below are real, but some may be missing contacts or fit grades.' : 'No leads are shown here yet.'} You can start a new scan.</div>
        </div>
      )}
      {jobId && status === 'enriching' && (
        <div className="card p-5 mb-4 space-y-4" role="status" data-testid="scan-progress">
          <Stepper steps={[
            { label: 'Read your profile and play', state: 'done' },
            { label: 'Search and read sources', state: 'done' },
            { label: 'Check fit and find contacts', state: 'live', note: 'Checking...' },
            { label: leadsSoFar > 0 ? `Found ${leadsSoFar} lead${leadsSoFar === 1 ? '' : 's'}` : 'Found leads', state: 'todo' },
          ]} />
          <div className="text-sm border-t border-[var(--line)] pt-3">
            <span className="font-semibold">Finishing - finding contacts and checking fit.</span>
            <InfoTip>{visibleLeads.length > 0 ? 'The leads below are not final yet. ' : ''}The scan is not done until this ends.</InfoTip>
          </div>
        </div>
      )}
      {jobId && status === 'failed' && (searchFailureMessage(jobError) ? <p className="text-gray-400 text-sm mb-4" data-testid="scan-failed-copy">{searchFailureMessage(jobError)}</p> : (renderZeroResultReason(zeroResultScan) ?? <p className="text-gray-400 text-sm mb-4" data-testid="scan-failed-copy">{failedOwnCopy ? failedOwnCopy : jobError === 'accounting_uncertain' ? 'This search stopped partway. It may have used part of your allowance, so we have counted it. No leads were saved.' : jobError === 'provider_rate_limited' ? 'The search service was too busy to take this search, and it was not sent again automatically. A request that was refused before it ran used nothing from your allowance; anything that did run has been counted. No leads were saved. Try again in a few minutes.' : jobError === 'provider_rejected' ? 'The AI provider refused a request in this run. dazl did not retry it automatically and does not claim it was free: it stays counted against your limits. Nothing was concluded about whether leads exist. A new scan runs paid steps again and may be charged again; start one only if you want to try again.' : jobError === 'accounting_failed' ? 'This run stopped because the cost of one paid step could not be recorded. dazl did not retry it automatically. That step may have been billed, so its worst-case cost stays counted against your limits. Nothing was concluded about whether leads exist. A new scan runs paid steps again and may be charged again; start one only if you want to search again.' : jobError === 'source_error' ? 'A source this run depends on failed, so the run stopped before it could conclude. This was not a budget stop: raising or removing the budget would not have searched further. Nothing was concluded about whether leads exist. Try again - if it keeps failing, the source may be down.' : jobError === 'no_discovery' ? 'The sources this run was allowed to use searched and found nothing, and broader paid research was out of scope for this run. That is not proof that no matching companies exist. Run again with a broader search or without that scope limit to look further.' : jobError === 'search_allowance_reached' ? 'The web search allowance for today (this account\'s share of the day, or its share of the platform\'s) was used up, so nothing was searched. That is not an empty search and not a budget limit. Try again after the day turns over (UTC).' : jobError === 'no_lead_source' ? 'No source this run may use could search: the free news search did not run (switched off on this server, or the request has no usable profile) and the capped web search was off, not set up or refused before any search, so nothing was searched. Nothing was concluded about whether leads exist.' : jobError === 'unbounded_fallback_hold' ? 'This run could not conclude from its free sources, and the broader paid research step has no price bound, so the run stopped instead of starting it. Raising or removing the budget would not change this. Nothing was concluded about whether leads exist.' : jobError === 'model_unpriced' ? 'This run stopped because the configured model has no known price, so no paid step was allowed. Raising the budget would not help - check the model setup.' : jobError === 'spend_count_failed' ? 'This run stopped because the cost of a paid step could not be estimated in advance, so the step was not sent. Raising the budget would not help.' : jobError === 'spend_accounting_unavailable' ? 'This run stopped because spend accounting could not be written, so no further paid step was allowed. This is a safety stop, not a budget limit: raising the budget would not help. Nothing was concluded about whether leads exist.' : jobError === 'ownership_lost' ? 'This run stopped because it lost ownership of its own job - another process took it over. This was not a budget stop.' : jobError === 'spend_config_invalid' ? 'This run stopped because its spend configuration was invalid, so no paid step ran. Raising the budget would not help.' : jobError === 'spend_refused' ? 'This run stopped because a paid step was refused before it was sent. Nothing was concluded about whether leads exist.' : jobError === 'budget_stopped' ? (stopRefusalReason === 'owner_pool_limit' ? 'This run stopped because the shared account spending limit (its day/month pool) refused the next paid step before it ran. That is a limit stop, not an empty search: nothing was concluded about whether leads exist. The per-scan budget did not cause it - raising or removing that budget would not have searched further.' : stopRefusalReason === 'over_cap' ? 'This run stopped because its recorded spending cap refused the next paid step before it ran. That is a cap stop, not an empty search: nothing was concluded about whether leads exist. That cap may be the run budget or the service per-scan limit; which one was binding was not kept with this stop.' : stopRefusalReason === 'over_limit' ? 'This run stopped because its per-run budget refused the next paid step. That is a budget stop, not an empty search: nothing was concluded about whether leads exist. Run again without that budget control (or with a larger one) to search further.' : stopRefusalReason === 'trial_budget_reached' ? 'This free scan stopped at its spending limit. That is a limit stop, not an empty search: nothing was concluded about whether leads exist. A free scan searches the web only in ways whose cost is fixed in advance.' : 'This run stopped before it could conclude. It was recorded as a budget stop, but its exact reason was not kept: it may not have been a budget limit, so raising or removing the budget may not change anything. Nothing was concluded about whether leads exist.') : jobError === 'cancelled' ? 'Scan stopped. The step that was already running can continue for a while and may still be billed. Its results are discarded and this scan holds its slot for a few minutes.' : jobError === 'scan_timeout' ? 'This scan ran past its time limit and was stopped between steps. Nothing was saved. Steps that already ran may have been billed by your AI provider. Try again with a narrower search.' : jobError === 'no_candidates' ? (emptyReason ? `${emptyReason} This scan did not count toward your monthly scans.` : 'No candidates were extracted for that search. That does not show that no matching companies exist. Try rephrasing or broadening it - this scan did not count toward your monthly scans.') : jobError === 'key_rejected' ? 'The AI provider rejected a request in this scan. Run the scan again later.' : jobError === 'trial_key_invalid' ? 'The scan service is having trouble right now. Try again later - this scan did not count toward your free scans.' : jobError === 'key_unreadable' ? KEY_UNREADABLE_COPY.replace(/\.$/, ', then run the scan again.') : 'Scan failed. Try again.'}</p>))}
      {jobId && status === 'failed' && (jobError === 'source_error' || searchFailureMessage(jobError)) && <RetrySearch key={jobId} jobId={jobId} />}
      {/* A retry reads this tenant's original brief on the server and goes through ordinary admission and spending gates. */}
      {jobId && status === 'failed' && failedRefusal === 'own_key' && <p className="text-sm mb-4"><a className="underline" href="/app/settings" data-testid="scan-refused-key">Open Settings</a></p>}
      {jobId && marketNotice?.job === jobId && <p className="card p-3 mb-4 text-sm" role="status">{marketNotice.text}</p>}
      {jobId && capacityNote?.job === jobId && <p className="card p-3 mb-4 text-sm" role="status" data-testid="capacity-note">{capacityNote.text}</p>}
      {jobId && status === 'done' && doneNote && (!zeroResultScan || visibleLeads.length > 0) && <ScanDoneNotice notice={doneNote} />}
      {jobId && statusError && (
        <p className="text-gray-400 text-sm mb-4">{statusError === 'not_found'
          ? <>That scan was not found in this account. <a className="underline text-[#111]" href="/app/leads">View your past scans</a>.</>
          : <>Could not load the scan status - this may be a connection problem, and the scan itself may still be running. <button className="underline text-[#111]" onClick={() => { statusFails.current = 0; setStatusError(null) }}>Retry</button></>}</p>
      )}
      {watches.length > 0 && (
        <div className="card p-4 mb-4 text-sm">
          <h2 className="text-sm font-semibold mb-1" data-testid="repeating-heading">{repeatingSearchesCopy(!!jobId).heading} <a className="underline font-normal text-xs ml-1" href="/app/plays" data-testid="manage-plays">Manage in Plays</a></h2>
          <p className="text-gray-500 text-xs mb-2">These searches re-run on their own (your first play every day, a search you chose to watch once a week) and only show leads you have not seen.{repeatingSearchesCopy(!!jobId).scope && <span data-testid="repeating-scope"> {repeatingSearchesCopy(!!jobId).scope}</span>}</p>
          {watches.map(w => (
            <div key={w.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 border-t border-white/5 first:border-t-0">
              <span className="text-[#111] min-w-0 flex-1 truncate" title={w.query} data-testid="watch-query">{w.query}</span>
              {!w.active && <span className="text-yellow-500 text-xs">{w.paused_reason === 'no_key' ? 'Paused - the scan service key is missing' : w.paused_reason === 'quota' ? 'Paused - monthly scans are used up' : 'Paused'}</span>}
              {w.active && <span className="text-gray-500 text-xs" data-testid="watch-cadence">{w.auto ? 'every day' : 'weekly'}</span>}
              {w.active && w.next_run_at && <span className="text-gray-500 text-xs">next run {new Date(w.next_run_at * 1000).toLocaleDateString()}</span>}
              {w.last_status === 'running' || w.last_status === 'pending' ? <span className="text-gray-500 text-xs">running now</span> : null}
              {w.last_job_id && w.new_leads > 0 && <a className="underline text-[#111] text-xs" href={`/app/leads?job_id=${w.last_job_id}`} data-testid="watch-new">{lastRunNewLabel(w.new_leads)}</a>}
              {w.last_job_id && w.new_leads === 0 && w.last_status === 'done' && <a className="underline text-gray-500 text-xs" href={`/app/leads?job_id=${w.last_job_id}`}>{lastRunNewLabel(0)}</a>}
              {w.active
                ? <button className="text-gray-500 hover:text-white text-xs" onClick={() => void watchReq({ action: 'pause', id: w.id })}>Pause</button>
                : <button className="text-gray-500 hover:text-white text-xs" onClick={() => void watchReq({ action: 'resume', id: w.id })}>Resume</button>}
              <button className="text-gray-500 hover:text-white text-xs" onClick={() => void watchReq({ action: 'delete', id: w.id })}>Delete</button>
            </div>
          ))}
        </div>
      )}
      {/* GetFoolish/dazl-qa#48: a search the service refused used nothing, so there is no cost line to read */}
      {cost && (status === 'done' || status === 'failed') && !failedRefusal && (
        <p className="text-xs text-[var(--ink-2)] mb-3" data-testid="scan-cost" data-within={cost.actual?.within ?? 'unknown'}>
          Estimated ${cost.estimate.total.min.toFixed(2)} - ${cost.estimate.total.max.toFixed(2)} at start.{cost.estimate.trial_cap_line ? <> <span data-testid="scan-cost-trial-cap">{cost.estimate.trial_cap_line}</span></> : null} {cost.actual ? cost.actual.summary : 'Actual cost not recorded.'}
        </p>
      )}
      {cost?.per_verification_pass && perLead && perLead.unavailable !== 'model cost not recorded' && (status === 'done' || status === 'failed') && (
        <p className="text-xs text-[var(--ink-2)] mb-3" data-testid="scan-cost-per-pass" data-unavailable={perLead.unavailable ?? ''}>
          {perLead.usd_per_lead !== null
            ? <>Model cost per lead: ${perLead.usd_per_lead < 0.01 ? perLead.usd_per_lead.toFixed(4) : perLead.usd_per_lead.toFixed(2)} across {perLead.shown} {perLead.shown === 1 ? 'lead' : 'leads'} shown. {cost.model_scope ?? COST_PER_PASS_SCOPE}</>
            : <>No per-lead cost to show: {perLead.unavailable}.{perLead.model_usd !== null ? ` The model cost ($${perLead.model_usd < 0.01 ? perLead.model_usd.toFixed(4) : perLead.model_usd.toFixed(2)}) is still shown above.` : ''}</>}
        </p>
      )}
      {providerIssuesUnknown && (status === 'done' || status === 'failed') && (
        <p className="text-xs text-[var(--ink-2)] mb-3" data-testid="scan-provider-issues-unknown">Provider failures can&apos;t be shown for this scan: the record of provider calls isn&apos;t available. This is not an all-clear.</p>
      )}
      {providerIssues && providerIssues.length > 0 && (
        <div className="text-xs mb-3 rounded border border-[#e8b04a] bg-[#fff8e6] text-[#8a5a00] px-3 py-2" data-testid="scan-provider-issues" role="status">
          {providerIssues.map((i, k) => <p key={`${i.connector}:${i.status}:${k}`}>{providerIssueText(i)}</p>)}
        </div>
      )}
      {currentView?.counts && status === 'done' && <CompanyFirstResultSummary counts={currentView.counts} />}
      {quality && currentView && !currentView.marked && status === 'done' && (
        <p className="text-xs text-[var(--ink-2)] mb-3 flex flex-wrap items-center gap-1.5" data-testid="scan-quality">
          {/* #1238: a new-engine search is counted from its leads as they are now, each by its one state (lib/discover/card.ts), the same numbers as Home and Campaigns */}
          {currentView.discover
            ? <><span className="tag">{currentView.discover.found} found</span>{discoverCountParts(currentView.discover).map(part => <span key={part} className="tag" data-testid="discover-count">{part}</span>)}</>
            : countLine && <>{countLine.tags.map(t => <span key={t} className="tag" data-testid="scan-count">{t}</span>)}{!countLine.current && currentSplit?.jobId === jobId && <span className="text-[var(--ink-3)]" data-testid="scan-count-recorded">as recorded when the scan finished</span>}</>}{currentView.discover && <span className="tag">{quality.dropped ?? 0} dropped</span>}
          {Object.keys(quality.drop_reasons).length > 0 && <InfoTip label="Why leads were dropped">Dropped: {Object.entries(quality.drop_reasons).map(([k, n]) => `${n} ${REASON[k] ?? k}`).join(', ')}.</InfoTip>}
        </p>
      )}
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
            const h = historyStatus(j, currentRuns instanceof Map ? currentRuns.get(j.id) : undefined)
            // until the current counts arrive, no verdict at all: never the scan-time "N need your review" for a moment
            const pending = currentRuns === null && o.kind !== 'running' && o.kind !== 'enriching'
            const run = h.run, pill = pending ? 'Checking...' : run.tag
            const tone: Tone = pending ? 'grey' : runTone(run)
            return (
              <div key={j.id} className="card p-4 sm:p-5 flex flex-col" data-testid="past-scan" data-outcome={o.kind} data-current={pending ? 'pending' : h.current ? 'yes' : 'recorded'}>
                <div className="flex items-start justify-between gap-3 mb-2">
                  <a href={`/app/leads?job_id=${j.id}`} className="block min-w-0">
                    <span className="text-xs text-[var(--ink-3)]">Play</span>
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
                  <div className="kv"><dt>Result</dt><dd className="text-[var(--ink-2)]" data-testid="past-scan-result">{pending ? 'Counting its leads as they are now...' : <>{run.label}{run.detail && <InfoTip><span data-testid="outcome-detail">{run.detail}</span></InfoTip>}{!h.current && <span className="block text-xs text-[var(--ink-3)]" data-testid="as-recorded">As recorded when the scan finished{currentRuns instanceof Map ? ' (Campaigns does not list this scan)' : ''}.</span>}</>}</dd></div>
                </dl>
                {/* dazl-qa#14: a past scan that was cut short says so on its card, in plain sight, with the cause */}
                {!pending && <PartialMark cause={run.partial} className="mb-3 -mt-1" />}
                <div className="mt-auto flex flex-wrap gap-2">
                  <a className="btn-ghost btn-sm" href={`/app/leads?job_id=${j.id}`}>Open</a>
                  {!pending && h.next && (h.next.href ? <GoLink className="btn-ghost btn-sm" href={h.next.href} testid="next-step">{h.next.text}</GoLink> : <span className="text-xs text-[var(--ink-2)] self-center" data-testid="next-step">{h.next.text}</span>)}
                </div>
              </div>
            )
          })}
          </div>
        </section>
      )}
      {jobId && leads.length > 0 && scanDrafts && barCopy(scanDrafts) && (
        <div className="card p-4 mb-4 flex items-center justify-between gap-3 text-sm" data-testid="approved-bar" role="status">
          <span>{barCopy(scanDrafts)}</span>
          <a className="btn-primary text-xs px-3 py-1.5 shrink-0" href={`/app/outreach?job_id=${jobId}`}>{scanDrafts.drafts > 0 ? 'Review drafts' : 'Open in Outreach'}</a>
        </div>
      )}
      {heldCandidates.length > 0 && (
        <section className="card p-4 mb-4 text-sm" aria-label="Held by checks" data-testid="held-candidates">
          <h2 className="font-medium mb-2">Held by checks ({heldCandidates.length})</h2>
          <p className="text-[var(--ink-2)] mb-2">Found but not shown as leads, and not counted as needing your review. Each is held for the reason given. Read-only.</p>
          <ul className="space-y-1">
            {heldCandidates.map(h => (
              <li key={h.id} data-testid="held-candidate">
                <span className="font-medium">{h.company}</span>
                {h.signal ? <span className="text-[var(--ink-2)]"> · {h.signal}</span> : null}
                {h.event_date ? <span className="text-[var(--ink-2)]"> · {h.event_date}</span> : null}
                <span className="ml-1 rounded bg-[var(--bg-2,#f3f3f3)] px-1" data-testid="held-reason">{h.hold_reason.replace(/_/g, ' ')}</span>
                {/^https:\/\//.test(h.source_url) ? <a className="ml-1 underline" href={h.source_url} target="_blank" rel="noopener noreferrer nofollow">source</a> : null}
              </li>
            ))}
          </ul>
        </section>
      )}
      {heldEnrich.length > 0 && (
        <section className="card p-4 mb-4 text-sm" aria-label="Contact enrichment needs attention" data-testid="enrich-held">
          <p className="font-semibold mb-1">Contact enrichment needs attention</p>
          <p className="text-[var(--ink-2)] mb-3">A company or contact lookup was interrupted (a rate limit or a crash) and was not retried automatically, so a lookup that may have been charged is never re-billed on its own.</p>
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
      {jobId && (() => {
        const rows=undatedProofProspects([...researchLeads,...reviewSplit.review]).filter(l=>peopleSearchable(l.review_reason))
        return rows.length>0 ? <section className="card p-4 mb-4" data-testid="proof-undated-prospects">
          <h2 className="font-semibold">{rows.length} research prospect{rows.length===1?'':'s'} — proof undated</h2>
          <p className="text-xs my-2">Kept as research, not counted as READY. We found no verified event day for this proof. No date has been invented; these prospects will not be emailed automatically.</p>
          {rows.map(l=><div key={l.id} className="py-2 border-t"><strong>{l.company}</strong> — {l.name || 'Contact not found'}<span className="ml-2 text-xs">Proof undated</span><ResearchPublishedEmail lead={l}/><a className="text-xs underline" href={l.source_url} target="_blank" rel="noopener noreferrer nofollow">Open proof</a></div>)}
        </section>:null
      })()}
      {jobId && visibleLeads.length > 0 && (() => {
        const n = cardCounts(visibleLeads, draftedLeads, approved)
        const count = { review: n.toReview, approved: n.approved, rejected: n.rejected }
        return <div className="flex flex-wrap items-center gap-2 mb-3">
          <div className="seg" role="tablist" aria-label="Filter leads" data-testid="lead-tabs">
            {(['review', 'approved', 'rejected'] as const).map(t => <button key={t} type="button" role="tab" aria-selected={leadTab === t} onClick={() => setLeadTab(t)} data-testid={`tab-${t}`}>{{ review: 'To decide', approved: 'Approved', rejected: 'Rejected' }[t]} <span className="text-[var(--ink-3)]">{count[t] ?? '?'}</span></button>)}
          </div>
          {/* "Approved" on a card only makes a draft: the email itself is still approved in Outreach before anything sends. */}
          <InfoTip label="About these counts"><span data-testid="card-counts-scope">Cards below, not counting Needs your review{!showSeen && repeats.collapsible ? ' or hidden already-seen leads' : ''}. </span>{n.approved === null ? <span data-testid="card-counts-note">Drafts could not be loaded, so Approved is unknown.</span> : <span data-testid="card-counts-note">Approving a card makes a draft; each email is still approved in Outreach before it sends.</span>}</InfoTip>
        </div>
      })()}
      {jobId && cardResult && <div className="card px-4 py-3 mb-3 flex flex-wrap items-center gap-3 text-sm" role="status" data-testid="card-result" data-kind={cardResult.kind}>
        {cardResult.kind === 'approved'
          ? <><Pill tone="mint">Approved</Pill><span className="flex-1"><span className="font-semibold">{cardResult.company}</span>: draft created.<InfoTip>Nothing is sent. You review and approve the email in Outreach first.</InfoTip></span><a className="btn-primary btn-sm" href={`/app/outreach?job_id=${jobId}`}>Review draft</a></>
          : <><Pill tone="pink">Rejected</Pill><span className="flex-1"><span className="font-semibold">{cardResult.company}</span>{cardResult.reason ? ` (${cardResult.reason})` : ''} left the list.<InfoTip>Kept with its evidence; it will not be drafted, sent or exported.</InfoTip></span><button type="button" className="btn-ghost btn-sm" onClick={() => void quarantine(cardResult.id, true)}>Undo</button></>}
        <button type="button" aria-label="Dismiss" className="text-[var(--ink-3)] hover:text-[var(--ink)]" onClick={() => setCardResult(null)}><Icon name="x" className="w-4 h-4" /></button>
      </div>}
      {visibleLeads.length > 0 && <div className="flex items-center justify-end gap-1 mb-2" data-testid="leads-view-toggle">
        <button type="button" data-testid="view-table" aria-pressed={leadsView === 'table'} onClick={() => chooseLeadsView('table')} className={leadsView === 'table' ? 'btn-ghost btn-sm font-semibold' : 'btn-ghost btn-sm text-[var(--ink-3)]'}>Table</button>
        <button type="button" data-testid="view-cards" aria-pressed={leadsView === 'cards'} onClick={() => chooseLeadsView('cards')} className={leadsView === 'cards' ? 'btn-ghost btn-sm font-semibold' : 'btn-ghost btn-sm text-[var(--ink-3)]'}>Cards</button>
      </div>}
      <div className={visibleLeads.length ? 'card overflow-hidden divide-y divide-[var(--line)]' : ''}>
        {visibleLeads.length === 0 ? (
          // Loading, failed and status-error states have their own truthful copy above.
          // #1579: with no scan open, nothing is said until the past scans have been read ("No leads yet" beside a list of them was false).
          status === 'loading' || status === 'failed' || statusError ? null
            : !jobId && !pastJobs ? null
            : renderZeroResultReason(zeroResultScan) ?? <p className="p-10 text-center text-gray-500 text-sm">{unconfirmedTiming.length > 0
              ? 'Leads with unconfirmed timing are listed under Research only.'
              : status === 'done' && currentView?.marked && currentView.counts?.reviewable === 0
              ? 'No leads passed the checks for review.'
              : status === 'done' && currentView?.marked && !currentView.counts
              ? 'Lead results could not be checked. Refresh to try again.'
              : emptyLeadsMessage(status, 0, hiddenCount, currentView && !currentView.marked ? (currentView.discover ? quality?.needs_review : countLine?.needsReview) : 0, !showSeen && repeats.collapsible ? repeats.repeats : 0, !jobId && pastJobs ? pastJobs.filter(j => j.lead_count > 0).length : 0) ?? ''}</p>
        ) : leadsView === 'table' ? (
          <LeadsTable leads={visibleLeads.filter(l => leadTab === 'rejected' ? !!l.quarantined_at : leadTab === 'approved' ? !l.quarantined_at && !!(draftedLeads?.has(l.id) || approved[l.id]) : !l.quarantined_at && !(draftedLeads?.has(l.id) || approved[l.id]))} icpWho={icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : ''} drafted={draftedLeads} approved={approved} onWriteMessage={id => void approveLead(id)} writing={approving} />
        ) : visibleLeads.filter(l => leadTab === 'rejected' ? !!l.quarantined_at : leadTab === 'approved' ? !l.quarantined_at && !!(draftedLeads?.has(l.id) || approved[l.id]) : !l.quarantined_at && !(draftedLeads?.has(l.id) || approved[l.id])).map(l => (
          <div key={l.id} className="p-4 sm:p-5 text-sm bg-[var(--panel)] hover:bg-white transition-colors">
            {(() => {
              const c = leadCardSummary(l, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '')
              const timing = l.timing === 'proof_backed' ? timingHeadline({ timing: l.timing }) : c.timing
              // #1037: the person to contact, on the row itself (lib/people/lead-person.ts); null = "No buyer named yet".
              const lp = leadPerson(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '', undefined, identityOf({ id: l.id, contact: l.contact }, l.enrichments ?? []))
              const contactLine = lp ? c.contact : c.contactNoPerson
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
                ? { ok: false as const, reason: 'The recipient needs a visible email source before you can approve.' }
                : c.approve
              return <div data-testid="lead-card">
                {/* Below sm the actions sit under the identity so the company, contact and any warning get the full width. */}
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex items-start gap-3 min-w-0">
                  <Avatar name={c.company} size={40} />
                  <div className="min-w-0 break-words">
                    <div className="font-semibold text-base leading-tight">{l.company_domain ? <a className="hover:underline" href={`https://${l.company_domain}`} target="_blank" rel="noopener noreferrer nofollow">{c.company}</a> : c.company}{!!l.watch_new && <>{' '}<span className="ml-1"><Pill tone="mint">new</Pill></span></>}{l.quarantined_at && <>{' '}<span className="ml-1"><Pill tone="pink">Rejected</Pill></span></>}{!l.quarantined_at && (draftedLeads?.has(l.id) || approved[l.id]) && <>{' '}<span className="ml-1"><Pill tone="mint">Approved</Pill></span></>}</div>
                    {/* #1037: the person to contact, on the row itself (name, title, LinkedIn or source), or plainly none yet. */}
                    <PersonWithProvenance p={lp} signalSource={l.source_url} nameOnly={!lp && onlyNameOnlyRows(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '')}>{!l.quarantined_at && l.human_confirmed_at !== null && l.human_confirmed_at !== undefined && findContactOffered(l) && <> · <button type="button" className="underline text-[var(--ink)]" onClick={() => findContact(l.id)} data-testid="lead-person-find">Find contact</button></>}{contactMsg[l.id] ? <span className="text-[var(--ink-3)] text-xs ml-2">{contactMsg[l.id]}</span> : null}</PersonWithProvenance>
                    <div className="text-[var(--ink-2)] text-xs mt-0.5">{!lp || visibleLine !== `${lp.name}, ${lp.title}` ? visibleLine || 'No contact found yet' : null}{emailSource ? <> · <EmailSourceLink url={emailSource} /></> : !l.quarantined_at && (l.company_first_published_email?.display_only ? <PublishedEmailProvenance lead={l} /> : <div>Published work email unavailable</div>)}</div>
                    {/* How far the contact is established (app/app/leads/contact-status.tsx). */}
                    <ContactStatusLine status={c.contactStatus} />
                    {/* #384: published where, deliverable or not, and whose route - three separate facts, never one "verified". */}
                    {c.route && <ul data-testid="contact-route" className="text-xs text-[var(--ink-2)] mt-1 space-y-0.5">
                      <li data-testid="contact-provenance">{c.route.provenance.text}</li>
                      <li data-testid="contact-deliverability" className={c.route.emailReadiness === 'blocked' ? 'text-[#111] font-medium' : undefined}>{c.route.deliverability.text}</li>
                      <li data-testid="contact-person-route">{c.route.personRoute.text}</li>
                    </ul>}
                  </div>
                  </div>
                  {!l.quarantined_at && <div className="flex flex-wrap gap-2 min-w-0 pl-[52px] sm:pl-0 sm:shrink-0" data-testid="card-actions">
                    {c.approve.ok && <button onClick={() => approveLead(l.id)} disabled={!approval.ok || !!approving[l.id] || !!approved[l.id]} title={approval.ok ? 'Creates a draft for you to review in Outreach. Nothing is sent.' : approval.reason} className="btn-primary btn-sm"><Icon name="check" className="w-3.5 h-3.5" />{approving[l.id] ? 'Writing…' : 'Write a message'}</button>}
                    {!approval.ok && c.linkedin && <a data-testid="reach-linkedin" className="btn-primary btn-sm" href={c.linkedin.profile} target="_blank" rel="noopener noreferrer nofollow" title={`Opens ${c.linkedin.name}'s LinkedIn profile in a new tab. You send the message yourself; dazl sends nothing.`}><Icon name="link" className="w-3.5 h-3.5" />Message on LinkedIn</a>}
                    <button onClick={() => setRejecting(rejecting?.id === l.id ? null : { id: l.id, why: '' })} aria-expanded={rejecting?.id === l.id} className="btn-ghost btn-sm"><Icon name="x" className="w-3.5 h-3.5" />Reject</button>
                  </div>}
                </div>
                {rejecting?.id === l.id && !l.quarantined_at && <div className="mt-2 border-l-2 border-black pl-3 text-xs" data-testid="reject-reason">
                  <p className="mb-1.5 font-semibold">Why reject? <span className="font-normal text-[var(--ink-3)]">(optional)</span><InfoTip>It leaves this list; nothing is drafted, sent or exported, and Undo brings it back.</InfoTip></p>
                  <div className="flex flex-wrap gap-1.5 mb-1.5">{presetsFor(l).map(({ label: r }) => <button key={r} type="button" aria-pressed={rejecting.why === r} onClick={() => setRejecting({ id: l.id, why: rejecting.why === r ? '' : r })} className={`border rounded-full px-2 py-0.5 ${rejecting.why === r ? 'border-black bg-black/5' : 'border-black/20'}`}>{r}</button>)}</div>
                  <form className="flex gap-2 items-center" onSubmit={e => { e.preventDefault(); void confirmReject() }}>
                    <input className="field flex-1 text-xs" aria-label="Reason (optional)" placeholder="Reason (optional)" maxLength={120} value={rejecting.why} autoFocus onKeyDown={e => { if (e.key === 'Escape') setRejecting(null) }} onChange={e => setRejecting({ id: l.id, why: e.target.value })} />
                    <button className="btn-primary text-xs px-3 py-1.5">Confirm reject</button>
                    <button type="button" className="underline" onClick={() => setRejecting(null)}>Cancel</button>
                  </form>
                </div>}
                <p className="mt-3 font-semibold text-[15px] leading-snug break-words">{c.why}</p>
                {timing && <p className="text-xs text-[var(--ink-2)] mt-1" data-testid="card-timing">{timing}</p>}
                <p className="text-xs mt-2 flex flex-wrap gap-2 items-center"><a className="pill pill-plain hover:border-[var(--ink-3)] min-h-11" href={c.sourceUrl} target="_blank" rel="noopener noreferrer nofollow"><Icon name="link" className="w-3 h-3" />Proof: {c.sourceHost}</a><span className="sr-only"> · </span><span className="pill pill-plain"><Icon name="calendar" className="w-3 h-3" />{c.date}</span><WebsiteProvenance lead={l} /></p>
                {l.quarantined_at
                  ? <div className="text-xs mt-2 flex items-center gap-2"><span>{isRejection(l.quarantine_reason) ? l.quarantine_reason : `Quarantined: ${l.quarantine_reason ?? 'by you'}`}<InfoTip>Kept with its evidence; it will not be drafted, sent or exported.</InfoTip></span><button className="btn-ghost btn-sm" onClick={() => quarantine(l.id, true)}>Undo</button></div>
                  : drafted[l.id] ? <div className="text-xs mt-2 flex items-center gap-2" role="status"><span>{drafted[l.id]}</span>{drafted[l.id].startsWith('Draft created') && <a className="btn-ghost btn-sm" href={`/app/outreach?job_id=${jobId}`}>Review draft</a>}</div>
                  : !approval.ok && c.linkedin ? <div className="text-xs text-[var(--ink-2)] mt-2" data-testid="linkedin-ready">Open {c.linkedin.name}&apos;s profile and send the first message yourself. Email draft unavailable. <span>{approval.reason}</span></div>
                  : !approval.ok ? <div className="text-xs text-[var(--ink-2)] mt-2" data-testid="approve-hold">Can&apos;t approve yet. <span>{approval.reason}</span></div> : null}
              </div>
            })()}
            <details className="mt-2 text-sm">
              <summary className="text-xs text-[#555] cursor-pointer min-h-11 flex items-center">Details</summary>
              <div className="mt-2">
            {l.sequence && <p className="text-xs text-[#555] mb-2">Sequence: {l.sequence.status} / {l.sequence.step} steps sent{l.sequence.next_due_at ? ` / next due ${new Date(l.sequence.next_due_at * 1000).toLocaleString()}` : ''}{l.sequence.stop_reason ? ` (${l.sequence.stop_reason === 'policy_stop' ? 'stopped by policy' : l.sequence.stop_reason})` : ''}</p>}
            {!l.quarantined_at && <p className="text-xs mb-1"><button className="underline text-[#555]" onClick={() => quarantine(l.id)}>Quarantine (wrong company or contacts)</button></p>}
<div className="font-medium">{l.company_domain ? <a className="underline decoration-white/30 hover:decoration-white" href={`https://${l.company_domain}`} target="_blank" rel="noopener noreferrer nofollow">{l.company || l.name}</a> : (l.company || l.name)} <span className="text-gray-500">{scoreLabel(l.score, l.fit, l.intent, l.source_kind)}</span>
              {!!l.watch_new && <>{' '}<span className="ml-1 text-[10px] uppercase tracking-wide text-green-300 border border-green-300/30 px-1 py-0.5">new</span></>}
              {l.stage === 'booked_call' && <span className="ml-2 text-[10px] uppercase tracking-wide text-blue-300 border border-blue-300/30 px-1 py-0.5">booked call</span>}
              {l.fit != null && <span className="ml-2 text-xs font-normal text-gray-300 border border-white/15 px-1.5 py-0.5">fit {l.fit}/5 · intent {l.intent ?? '?'}/5 · action {l.action ?? '?'}/5</span>}
              {l.fit != null && l.icp_match && (() => {
                let m: { role?: string; industry?: string; size?: string; location?: string; note?: string } | null = null
                try { m = JSON.parse(l.icp_match) } catch { m = null }
                if (!m) return null
                const chip = (label: string, v?: string) => !v ? null : <span key={label} className={`text-[10px] px-1 border ${v === 'match' ? 'text-green-300 border-green-300/30' : v === 'mismatch' ? 'text-red-300 border-red-300/30' : 'text-gray-500 border-white/10'}`} title={m.note || `${label}: ${v}`}>{label}</span>
                return <span className="ml-1 inline-flex gap-0.5 align-middle">{chip('role', m.role)}{chip('industry', m.industry)}{chip('size', m.size)}{chip('location', m.location)}</span>
              })()}
            </div>
            <OpportunityCardView lead={l} buyerRoles={icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : ''} />
            <div className="text-gray-400">{`Reported event: ${l.signal}`}</div>{hiringTimingLine(l.signal, l.signal_kind) && <div className="text-gray-400 text-xs" data-testid="hiring-not-buying">{hiringTimingLine(l.signal, l.signal_kind)}</div>}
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
                  <div className="text-gray-500">{icp && icp.icp.who.length > 0 ? 'Ordered by title match to your profile - a heuristic. A match is not a verified decision maker or current employee; verify the person before reaching out.' : 'People found for this company - verify the person before reaching out.'}</div>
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
            {l.enrichments && l.enrichments.some(e => e.kind !== 'contact' && e.kind !== 'person' && e.kind !== 'domain_review') && (
              <div className="text-xs mt-1 space-y-0.5">
                {l.enrichments.filter(e => e.kind !== 'contact' && e.kind !== 'person' && e.kind !== 'domain_review' && e.kind !== 'domain_check' && e.kind !== 'timing_proof' && e.kind !== 'tech_scan' && e.kind !== 'condition_unconfirmed' && e.kind !== 'condition_contradicted').map(e => (
                  e.kind === 'domain_unresolved' ? <div key={e.kind + e.value} className="text-gray-500">No company website confirmed: {domainUnresolvedText(e.label)}.</div> :
                  <div key={e.kind + e.value} className="text-gray-400">
                    {e.kind === 'hiring' && <div className="text-[#555]">{e.label?.startsWith('Requested role:') ? `Hiring for ${(e.value.includes(' - posted ') ? e.value.slice(0, e.value.lastIndexOf(' - posted ')) : e.value).replace(/^Open role on its careers page: /, '')}. This may relate to your offer; buying need isn't verified.` : 'Hiring activity only. A requested-role match and buying need are not verified.'}</div>}
                    <span className="text-[#111]">{e.kind === 'domain' ? e.value.split('|')[0] : e.connector === 'first_party' ? fpTypeLabel(e.value) : e.value}</span>{e.kind === 'domain' ? ` (${domainBasisText(e)})` : e.label && !e.label.startsWith('contact-context-v1:') ? ` (${dedupeLabel(e.label)})` : ''} <span className="text-gray-500">{e.kind === 'tech' ? 'seen on the company website' : e.kind === 'tech_change' ? 'a change between dated checks of the same company web page' : e.connector === 'sitecrawl' ? 'from a company website page' : e.connector === 'hunter' ? 'via Hunter (earlier)' : e.connector === 'first_party' ? `${fpTypeLabel(e.value)} recorded by your own site, consent recorded (account-level unless submitted by the person)` : e.connector === 'scan:targeting' ? 'a condition from your request, checked only on this lead\'s verified sources (unknown is not false)' : `via ${e.connector}`}{e.confidence !== null && !e.connector.startsWith('signals:') ? `, ${e.confidence}% confidence` : ''}{e.entity_status === 'unconfirmed' ? ' - entity unconfirmed (name match only), check the source before relying on this' : e.entity_status === 'heuristic' ? ' - entity matched by name only (heuristic, not independently confirmed)' : ''}, {e.kind === 'hiring' && !e.value.includes(' - posted ') && !e.value.includes('sales/GTM role') ? `checked ${e.source_date}; original posting date unknown` : e.kind === 'hiring' ? `posting date ${e.source_date}` : e.kind === 'hiring-role' ? (e.value.includes(' - posted ') ? `posting date ${e.source_date}` : `checked ${e.source_date}; ${/older than the last/.test(e.label ?? '') ? 'posting date outside the window, not stored' : 'posting date unknown'}`) : e.connector === 'scan:targeting' ? (/, evidence dated \d{4}-\d{2}-\d{2}$/.test(e.value) ? 'dated by its own source' : /, no evidence date$/.test(e.value) ? `checked ${e.source_date}` : `recorded ${e.source_date} (an older check: evidence date not stated)`) : `seen ${e.source_date}`}</span>{' '}
                    <a className="underline text-[#111]" href={e.source_url} target="_blank" rel="noopener noreferrer nofollow">source</a>
                  </div>
                ))}
              </div>
            )}
            {l.priority && (l.priority.graded || l.priority.evidence_score > 0) && (
              <div className="text-xs mt-1 space-y-0.5">
                <div className="text-gray-500 uppercase tracking-wide text-[10px]">Why this company, why now</div>
                {l.priority.graded ? (
                  <div className="text-gray-400">ICP grade {l.priority.fit} + {l.priority.intent} + {l.priority.action} = {(l.priority.fit ?? 0) + (l.priority.intent ?? 0) + (l.priority.action ?? 0)}/15, evidence <span className="text-[#111]">+{l.priority.evidence_score}</span></div>
                ) : (
                  <div className="text-gray-400">Not ICP-graded - evidence +{l.priority.evidence_score}, but fit is unverified</div>
                )}
                {l.priority.reasons.map((r, i) => <div key={`r${i}`} className="text-gray-400">+ {r}</div>)}
                {l.priority.uncounted.map((u, i) => <div key={`u${i}`} className="text-gray-500">not scored: {u}</div>)}
                <div className="text-gray-500">Leads rank by ICP fit first, then evidence - more evidence never outranks a better fit. Heuristic, not a prediction: same type + source-stated date grouped as one event; source independence not verified (syndication possible).</div>
              </div>
            )}
            {l.lookalike && (
              <div className="text-xs mt-1 text-gray-400">
                {l.lookalike.state === 'scored'
                  ? <>Resembles {l.lookalike.matches} of {l.lookalike.cohort_size} of your past fit-4+ or interested-reply leads{l.lookalike.matched_on.length > 0 ? ` (matched: ${l.lookalike.matched_on.join(', ')})` : ''} - keyword/field overlap, a heuristic, not a prediction. Those past leads are not customers or proven buyers.</>
                  : <>Not enough past fit-4+ or interested-reply leads for a lookalike signal yet ({l.lookalike.cohort_size} of 3 needed) - nothing is invented in the meantime.</>}
              </div>
            )}
            {(() => { const lf = (l as Lead & { lookalike_fit?: { fit: number; reasons: string[]; readiness: 'lookalike_only' | 'lookalike_with_event'; label: string; basis: string } | null }).lookalike_fit; return lf ? (
              <div className="text-xs mt-1 text-gray-400" data-testid="lookalike-fit">
                <div className={lf.readiness === 'lookalike_with_event' ? 'text-[#111]' : ''}>{lf.label} - fit {Math.round(lf.fit * 100)}% to your supplied customers</div>
                {lf.reasons.length > 0 ? lf.reasons.map((r, i) => <div key={`lf${i}`}>+ {r}</div>) : <div>No discriminating customer feature appears in this lead&apos;s own evidence.</div>}
                <div className="text-gray-500">{lf.basis}. Fit to past customers is not buying intent.</div>
              </div>
            ) : null })()}
            {l.events && l.events.length > 0 && (
              <div className="text-xs mt-1 space-y-0.5">
                <div className="text-gray-500 uppercase tracking-wide text-[10px]">Company history</div>
                {l.events.map(ev => (
                  <div key={ev.id} className="text-gray-400">
                    <span className="text-gray-500">{/sec\.gov/.test(ev.source_url) ? 'SEC filing' : eventTypeLabel(ev.event_type)}:</span> <span className="text-[#111]">{ev.summary}</span>{' '}
                    <span className="text-gray-500">{ev.source_published_at ? `dated ${ev.source_published_at}, ` : ''}seen {new Date(ev.last_seen_at * 1000).toISOString().slice(0, 10)}{ev.fresh ? ' (dated filing, not buying need)' : ' (event timing unconfirmed or older)'}{ev.entity_status === 'unconfirmed' ? ' - entity unconfirmed (name match only), not used for ranking' : ev.entity_status === 'heuristic' ? ' - name match (heuristic)' : ''}</span>{' '}
                    <a className="underline text-[#111]" href={ev.source_url} target="_blank" rel="noopener noreferrer nofollow">source</a>
                  </div>
                ))}
              </div>
            )}
            {l.evidence_excerpt && <blockquote className="text-gray-500 text-xs border-l border-white/10 pl-3 my-1">{l.human_confirmed_at ? quoteNote(l.source_check?.quote_match).prefix : ''}&ldquo;{l.evidence_excerpt}&rdquo;</blockquote>}
            {l.stored_why && <details className="text-xs my-2"><summary>Saved historical grade (not a currentness verdict; a saved grade may have been made without your offer text and is not rescored)</summary><p>Saved intent: {l.stored_intent ?? 'unknown'}. {l.stored_why}</p></details>}
            {isDiscoverLead(l) && <p className="text-xs border-l-2 border-black pl-3 my-2" data-testid="discover-confidence">{discoverLine(l)}</p>}
            {discoverUnconfirmed(l) && <p className="text-xs text-gray-500 pl-3 my-1" data-testid="unconfirmed-conditions">{discoverUnconfirmed(l)}</p>}
            {l.window_held && !isDiscoverLead(l) && <p className="text-xs border-l-2 border-black pl-3 my-2">Outside the time window you asked for, or its date is unknown - research only. It cannot be drafted or sent, even after you review the source. Run a scan with a wider window to include it.</p>}
            {l.gate_held && !isDiscoverLead(l) && <p className="text-xs border-l-2 border-black pl-3 my-2" data-testid="gate-held">A required check (the sales-hiring proof) has not passed. Research only: checking the source cannot change that; only a new scan where the check passes can.</p>}
            {l.currentness_held && !l.window_held && !l.gate_held && !isDiscoverLead(l) && (l.timing === 'proof_backed'
              ? <p className="text-xs border-l-2 border-black pl-3 my-2">Quote-backed research only - the event day is verified against the cited source, but no current buying need was verified. Drafting requires your source review.</p>
              : <p className="text-xs border-l-2 border-black pl-3 my-2">Quote-backed research only - event timing unknown. Fit and contact research can be useful, but no current buying need was verified. Drafting requires your source review.</p>)}
            {l.evidence_origin === 'tinyfish_copy' && <p className="text-xs border-l-2 border-black pl-3 my-2" data-testid="evidence-origin">{evidenceOriginLabel(l.evidence_origin, l.own_fetch_failure)}{l.evidence_purged_at ? purgedNote(l.evidence_purged_at) : l.evidence_copy_id ? <> <a className="underline" href={`/api/leads/evidence?lead_id=${l.id}`} target="_blank" rel="noreferrer">View the exact copied text</a></> : ''}</p>}
            {l.timing_note && !isDiscoverLead(l) && <p className="text-xs border-l-2 border-black pl-3 my-2" data-testid="timing-note">Researched opportunity - {l.timing_note}</p>}
            <span className="text-gray-500 text-xs mr-3">{l.confidence === null ? (l.human_confirmed_at ? quoteNote(l.source_check?.quote_match).confirmed : 'not verified') : `confidence ${l.confidence}`}{`, ${leadCardDateLine(l)}`}</span>
            {l.human_confirmed_at !== null && l.human_confirmed_at !== undefined && (
              <button onClick={() => withdrawConfirm(l.id)} className="text-gray-600 hover:text-red-400 text-xs mr-3" title={l.human_confirmed_from ? `Was in review: ${reviewLabel(l.human_confirmed_from, l.source_kind) ?? l.human_confirmed_from}` : undefined}>withdraw confirmation</button>
            )}
            <a className="underline text-[#111] text-xs" href={l.source_url} target="_blank" rel="noopener noreferrer nofollow">source</a>
            <DiscoveredVia l={l} />
            {(() => {
              const pc = publishedContact(l)
              const pcSource = pc && displayedEmailSource(l, pc.email)
              const draftTo = pcSource && publishedEmail(l)
              return <>
                {pc && pcSource && pc.purpose !== 'non-sales' && <span className="text-gray-500 text-xs ml-3">{pc.email}{pc.purpose==='unknown'?' - published address; purpose and buyer relevance unknown':' - business inquiry context, not consent'} · <EmailSourceLink url={pcSource} /></span>}
                {pc && (() => { const rv = domainReviewFor(l, l.enrichments)
                  // A contact email that is also the address the crawl recorded is reviewed like a crawled address: equality does not show a cited-page origin.
                  const lc = pc.source === 'lead' && rv.state !== 'not_required'
                  if (pc.source !== 'sitecrawl' && !lc) return null
                  const bpc = lc ? { ...pc, source: 'sitecrawl' as const, domainBasis: rv.basis ?? 'unrecorded' as const, domainBasisSourceUrl: rv.basisSourceUrl } : pc
                  const note = domainBasisNote(bpc) ?? (rv.state === 'not_required' ? null : lc ? 'This address is also the one found by the website crawl.' : 'More than one website is recorded for this company.'); if (!note && rv.state !== 'confirmed') return null
                  const cv = rv.covered
                  return <span className="text-xs ml-3 block mt-1 border border-black px-2 py-1 text-[#111]">
                    {note}{bpc.domainBasisSourceUrl && bpc.domainBasis !== 'unrecorded' ? <> <a className="underline" href={bpc.domainBasisSourceUrl} target="_blank" rel="noopener noreferrer nofollow">{bpc.domainBasis === 'name_probe' ? 'homepage read' : 'page with the link'}</a>.</> : null}
                    {rv.binding && rv.multi && cv && rv.state !== 'not_required' && <span className="block mt-1">One check covers all of these, not only the first: {cv.domains.length} {cv.domains.length === 1 ? 'website' : 'websites'} ({cv.domains.map((d, i) => <span key={'d' + i}>{i ? ', ' : ''}{d.domain}{d.source_url ? <> (<a className="underline" href={d.source_url} target="_blank" rel="noopener noreferrer nofollow">page</a>)</> : null}</span>)}) and {cv.addresses.length} {cv.addresses.length === 1 ? 'address' : 'addresses'} ({cv.addresses.map((a, i) => <span key={'a' + i}>{i ? ', ' : ''}{a.email}{a.source_url && <> (<EmailSourceLink url={a.source_url} />)</>}</span>)}).</span>}
                    {rv.state === 'required' && !rv.binding && <> A draft needs a visible email source first.</>}
                    {rv.state === 'required' && rv.binding && <> A draft needs your check first. <button onClick={() => domainReview(l.id, 'confirm', rv.binding)} className="underline">{rv.multi ? 'These websites are the right company' : 'This website is the right company'}</button> <span className="text-gray-500">(not need, consent or a send approval)</span></>}
                    {rv.state === 'confirmed' && <> You checked that {rv.multi && cv ? `these ${cv.domains.length} websites and ${cv.addresses.length} addresses are` : `${rv.domain} is`} the right company. <button onClick={() => domainReview(l.id, 'withdraw')} className="underline">withdraw</button></>}
                    {reviewMsg[l.id] ? <span className="text-gray-500 ml-2">{reviewMsg[l.id]}</span> : null}
                  </span> })()}
                {pc && pcSource && pc.purpose === 'non-sales' && <span className="text-gray-500 text-xs ml-3">{pc.email} - published {pc.purposeHint} inbox, not a sales contact · <EmailSourceLink url={pcSource} /></span>}
                {(() => { const n = companySearchEligible(l) ? contactSearchNote(l) : (publishedContact(l) || l.contact ? null : 'No contact stored. This row does not identify a verified company website for contact search.'); return n ? <span className="text-gray-500 text-xs ml-3 block mt-1">{n}</span> : null })()}
                {!pc && !l.contact && l.human_confirmed_at !== null && l.human_confirmed_at !== undefined && findContactOffered(l) && (
                  <span className="text-xs ml-3 block mt-1"><button onClick={() => findContact(l.id)} className="underline text-[#111]">Look for a published contact on the company website</button>{contactMsg[l.id] ? <span className="text-gray-500 ml-2">{contactMsg[l.id]}</span> : null}</span>
                )}
                {!pc && l.contact && emailsInText(l.contact).length === 0 && <span className="text-gray-500 text-xs ml-3">{l.contact}</span>}
                {draftTo && domainReviewFor(l, l.enrichments).state !== 'required' && (l.confidence !== null || l.human_confirmed_at !== null) && !(l.fit === 0 && l.intent === null) && (
                  drafted[l.id]
                    ? <span className="text-gray-400 text-xs ml-3">{drafted[l.id]}</span>
                    : l.currentness_held ? <button onClick={()=>confirmReview(l.id)} className="font-mono text-xs border border-black px-2 py-1">I reviewed the source - use for drafting (not consent)</button> : <button onClick={() => void approveLead(l.id)} className="font-mono text-xs uppercase border border-black px-2 py-1 ml-3 hover:bg-black hover:text-white">Write a message</button>)}
              </>
            })()}
            {crmOn && <CrmPush leadId={l.id} />}
              </div>
            </details>
          </div>
        ))}
      </div>
      {status === 'done' && repeats.collapsible && (
        <button onClick={() => setShowSeen(v => !v)} className="text-gray-500 hover:text-white text-xs mt-2 block">
          {showSeen ? 'Hide leads from earlier scans' : `Show ${repeats.repeats} lead${repeats.repeats === 1 ? '' : 's'} seen in your earlier scans`}
        </button>
      )}
      {status === 'done' && (hiddenCount > 0 || showHidden) && (
        <button onClick={() => setShowHidden(v => !v)} className="text-gray-500 hover:text-white text-xs mt-2">
          {showHidden ? 'Hide hidden leads' : `Show ${hiddenCount} hidden lead${hiddenCount === 1 ? '' : 's'} (low fit or ungraded)`}
        </button>
      )}
      {/* The count line's own split (lib/scan/leads-view.ts reviewListSplit): a lead a check can still make usable is listed under "Needs your review",
          every other lead with a reason under "Research only" (#352: that copy never asks the user to check or confirm). A heading shows only with its rows. */}
      {([['review', reviewSplit.review], ['research', researchLeads]] as const).map(([part, rows]) => rows.length > 0 && (
        <div key={part} data-testid={`${part}-list`}>
          {part === 'review' ? <>
          <h2 className="text-sm font-semibold mt-8 mb-2">Needs your review</h2>
          <p className="text-gray-500 text-xs mb-3">dazl could not confirm these leads, so they will not be emailed. Open the source and check them yourself - if a lead checks out, confirm it and it moves into your list as confirmed by you, never as source-checked.</p>
          </> : <>
          <h2 className="text-sm font-semibold mt-8 mb-2" data-testid="research-heading">Research only</h2>
          <p className="text-gray-500 text-xs mb-3" data-testid="research-intro">dazl could not verify a current, dated event of their own for these leads (no usable date, older than your time window, someone else&apos;s customer, a different place or a closed opening), so they will not be emailed, and checking their sources does not make them ready. Where dazl already searched other sources automatically, each row says so. To change the result, search again with a different signal or source.</p>
          </>}
          <div className="card divide-y divide-white/5">
            {rows.map(l => (
              <div key={l.id} className="p-4 text-sm" data-testid="review-row">
                <ReviewCompanyWebsite lead={l} />
                {!l.quarantined_at && peopleSearchable(l.review_reason) && <div className="text-xs"><WebsiteProvenance lead={l} />{part === 'review' && <PublishedEmailProvenance lead={l} />}</div>}
                {part === 'research' && !l.quarantined_at && <ResearchPublishedEmail lead={l} />}
                {/* #1037: a held lead names its person too (a labelled search result or site listing; it does not make the lead ready). No line when the
                    hold puts the company itself in doubt (lib/people/searchable-holds.ts), the lead was rejected or the row has no company: nobody is named for a company that may be the wrong one. */}
                {!!l.company && !l.quarantined_at && peopleSearchable(l.review_reason) && <PersonWithProvenance signalSource={l.source_url} nameOnly={onlyNameOnlyRows(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '')} p={leadPerson(l.enrichments, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : '', undefined, identityOf({ id: l.id, contact: l.contact }, l.enrichments ?? []))} />}
                <div className="text-gray-400">{`Reported event: ${l.signal}`}</div>{hiringTimingLine(l.signal, l.signal_kind) && <div className="text-gray-400 text-xs" data-testid="hiring-not-buying">{hiringTimingLine(l.signal, l.signal_kind)}</div>}
                <span className="text-[#333] text-xs mr-3">{reviewTimingCopy(unconfirmedIds.has(l.id) ? 'Event timing and current need are unconfirmed.' : (reviewLabel(l.review_reason, l.source_kind) ?? 'Not verified'), l.timing_note)}</span>
                {(() => { const r = recoveryNote(l); return r && <p className="text-xs text-[#333] my-1" data-testid="review-recovery">{r.text}</p> })()}
                {discoverUnconfirmed(l) && <p className="text-xs text-gray-500 my-1" data-testid="review-conditions">{discoverUnconfirmed(l)}</p>}
                <DiscoveredVia l={l} />
                {/* #1036: the buyer's work email does not wait for the review (lib/people/work-email-review-lane.ts): same targets, same lookup. */}
                {(() => { const t = reviewLaneWorkEmailTargets(l, icp && icp.icp.who.length > 0 ? icp.icp.who.join('; ') : ''); return t.length > 0 ? <div data-testid="review-work-email"><WorkEmail leadId={l.id} initial={workEmailInitial(l.id)} targets={t} /></div> : null })()}
                {l.source_check && <div className="text-xs text-[#333] border-l-2 border-black/30 pl-3 my-2">
                  <p>Literal page check: {l.source_check.fetch_status}, checked {new Date(l.source_check.checked_at*1000).toISOString()}. Exact quote: {l.source_check.quote_match?'found':'not found'}. Company named with matching quote: {l.source_check.company_named?'yes':'no'}. Supplied email: {l.source_check.contact_match?'found on page':'not found or not supplied'}.</p>
                  <p>{unconfirmedIds.has(l.id) && !l.day_verified ? 'Event date unconfirmed' : leadCardDateLine(l)}. No semantic signal verification, fit grade, named buyer, current need or consent.</p>
                </div>}
                <EvidenceRecheck leadId={l.id} />
                {l.source_kind === 'hiring_feed' && <PageSignals leadId={l.id} />}
                <QualifyPreview leadId={l.id} allowRun={l.source_kind === 'hiring_feed'} sourceBlocked={['blocked_by_site','login_required'].includes(l.review_reason ?? '')} />
                {['quote_unconfirmed','source_review_required','event_timing_unconfirmed','event_date_bad_date','event_date_stale','event_date_future_date'].includes(l.review_reason ?? '') && l.evidence_excerpt && (
                  <div className="text-xs text-gray-500 mt-1">{quoteNote(l.source_check?.quote_match).prefix}&quot;{l.evidence_excerpt}&quot;</div>
                )}
                {/* Labelled actions: check the source first, then confirm - worded for what confirming unlocks for this lead. */}
                {(() => {
                  const a = reviewAction(l)
                  const showAction = !unconfirmedIds.has(l.id) &&
                    (part === 'review' || a.label === 'Keep as research' || a.label === 'Keep this signal')
                  return <div className="mt-3" data-testid="review-actions">
                  <div className="flex flex-wrap gap-2">
                    <a className="btn-ghost text-xs px-3 py-1.5" href={l.source_url} target="_blank" rel="noopener noreferrer nofollow">Open source</a>
                    {showAction && <button onClick={() => confirmReview(l.id)} className="btn-primary text-xs px-3 py-1.5">{a.label}</button>}
                  </div>
                  {showAction && <p className="text-xs text-[#555] mt-1" data-testid="review-hint">{a.hint}</p>}
                </div> })()}
              </div>
            ))}
          </div>
        </div>
      ))}

      {(monitors.length > 0 || query.trim().length >= 3) && (
        <div className="mt-6" data-testid="monitors">
          <h2 className="text-sm font-semibold mb-2 text-gray-300">Continuous Monitors</h2>
          <p className="text-gray-500 text-xs mb-2">Re-runs your search on a schedule. New companies show up here automatically.</p>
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
