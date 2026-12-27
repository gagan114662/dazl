// The Home journey: which leads a play may show as opportunities, and the one next action for the account's real state.
// Pure and read-only. It never loosens a gate: a lead enters the preview only when every existing check already passed
// (identity confirmed or not in doubt, a dated source whose day the cited source proves (day_verified), inside the requested window, not held, rejected or in
// review). Everything else is counted separately as "needs review / research" and never adds to the opportunity count.
import { endedEarlyStep, SEARCH_PROBLEM, SEARCH_PROBLEM_NEXT, SPEND_LIMIT, SPEND_LIMIT_NEXT } from './plain-problem.ts'
import { discoverNotReady, emailOnCompanySite, isDiscoverLead } from './discover/card.ts'
import { evidenceStateOf } from './outreach/evidence-state.ts'
import { domainReviewFor, type ReviewState } from './outreach/domain-review-view.ts'
import { readContextLabel } from './outreach/contact-context.ts'
import { EMAIL_CANNOT_RECEIVE_MAIL, mailboxReadiness, positiveMailRoute, WORK_EMAIL_UNCONFIRMED } from './outreach/contact-route.ts'
import { NO_CONFIRMED_WORK_EMAIL, personalMailbox, WORK_EMAIL_CHECK_UNAVAILABLE } from './outreach/work-mailbox.ts'
import { isGenericInbox, nameBound } from './outreach/generic-inbox.ts'
import { classifyPurpose, displayedEmailSource, PUBLISHED_EMAIL_RE, publishedEmail } from './outreach/published-email.ts'
import { scanOutcome, type ScanOutcomeKind } from './scan/scan-outcome.ts'
import { identityOf, type CardLead, type Identity } from './scan/opportunity.ts'
import { heldState, type ResearchCause } from './lead-state.ts'
import { buyerRolesOf, leadPerson } from './people/lead-person.ts'
import { SEARCH_FORM_HREF } from './search-entry.ts'

// A published address cannot establish the buyer's identity by itself (#1037).
export const NO_OWN_BUYER = 'no buyer named on the company\'s own site'
const ownSiteBuyer = (l: Pick<PreviewLead, 'id' | 'contact' | 'enrichments'>, roles = '', site = identityOf(l, l.enrichments ?? [])) =>
  leadPerson(l.enrichments ?? [], roles, undefined, site)

export type PreviewLead = CardLead & { id: string; source_kind?: string | null; seen_before?: number | boolean | null; email_cannot_receive_mail?: boolean; work_email_ready?: boolean }

// Share results only for this evidence snapshot, so a later request sees any new or withdrawn review.
export function readLeadWebsite(lead: Pick<PreviewLead, 'id' | 'contact' | 'enrichments'>) {
  const rows = lead.enrichments ?? []
  let state: ReviewState | undefined
  let site: Identity | null | undefined
  const review = () => state ??= domainReviewFor(lead, rows).state
  return {
    review,
    identity: () => {
      if (site === undefined) site = identityOf(lead, rows, review)
      return site
    },
  }
}

export const NO_PUBLISHED_EMAIL = 'no published email'

// alternate: a crawled address the mail server accepted, shown in place of a refused one (never a draft recipient). Any other
// alternate with positive mail routing only keeps the lead from being refused.
export function publishedMailboxDecision(lead: Pick<CardLead, 'contact' | 'source_url' | 'evidence_excerpt' | 'enrichments'>): { refused: boolean; alternate?: string } {
  const email = publishedEmail(lead)
  if (!email) return { refused: false }
  const verdict = (address: string) => mailboxReadiness(address, lead.enrichments ?? [])
  if (verdict(email) !== 'refused') return { refused: false }
  const crawledAddresses = (lead.enrichments ?? []).filter(row => row.connector === 'sitecrawl' && row.kind === 'email')
  const restricted = new Set(crawledAddresses
    .filter(row => classifyPurpose(row.value.trim().toLowerCase(), readContextLabel(row.label, row.source_url)).purpose === 'non-sales')
    .map(row => row.value.trim().toLowerCase()))
  const alternates = crawledAddresses.map(row => row.value.trim().toLowerCase()).filter(alternate =>
    alternate !== email && PUBLISHED_EMAIL_RE.test(alternate) && !restricted.has(alternate) && !!displayedEmailSource(lead, alternate))
  const alternate = alternates.find(address => verdict(address) === 'accepted')
  if (alternate) return { refused: false, alternate }
  return { refused: !alternates.some(address => positiveMailRoute(verdict(address))) }
}

export const publishedAddressRefused = (lead: Parameters<typeof publishedMailboxDecision>[0]): boolean => publishedMailboxDecision(lead).refused

export type LegacyEmailLead = Pick<PreviewLead, 'id' | 'contact' | 'company_domain' | 'source_url' | 'evidence_excerpt' | 'enrichments' | 'source_kind'> & { icp?: string | null }
export function legacyPublishedEmails(lead: LegacyEmailLead, site = identityOf(lead, lead.enrichments ?? [])): { address: string; source: string }[] {
  const buyer = ownSiteBuyer(lead, buyerRolesOf(lead.icp), site)
  if (!buyer) return []
  const rows = lead.enrichments ?? []
  const companyDomain = site?.state === 'fact' || site?.state === 'user_confirmed' ? site.site : lead.company_domain
  const emails: { address: string; source: string }[] = []
  const primary = publishedEmail(lead)
  const crawled = rows.filter(row => row.connector === 'sitecrawl' && row.kind === 'email')
  const candidates = new Set([primary, ...crawled.map(row => row.value.trim().toLowerCase())])
  for (const address of candidates) {
    if (!address || !PUBLISHED_EMAIL_RE.test(address) || isGenericInbox(address) || personalMailbox(address) || !nameBound(address.split('@')[0], buyer.name)) continue
    if (classifyPurpose(address).purpose === 'non-sales' ||
      crawled.some(row => row.value.trim().toLowerCase() === address && classifyPurpose(address, readContextLabel(row.label, row.source_url)).purpose === 'non-sales')) continue
    const source = displayedEmailSource(lead, address)
    if (source && emailOnCompanySite(address, source, companyDomain)) emails.push({ address, source })
  }
  return emails
}

export function legacyReadyEmails(lead: LegacyEmailLead, site?: Identity | null): string[] {
  return legacyPublishedEmails(lead, site).flatMap(({ address }) => positiveMailRoute(mailboxReadiness(address, lead.enrichments ?? [])) ? [address] : [])
}

// Why a lead is not an opportunity (first failing check), or null when it is one.
export function heldReason(l: PreviewLead, website?: ReturnType<typeof readLeadWebsite>): string | null {
  if (l.quarantined_at) return 'rejected'
  if (isDiscoverLead(l)) return discoverNotReady(l)
  // #1062: a REQUIRED check that has not passed (requiredGateHeld, the draft guard's own verdict) holds it whatever its review reason, evidence and date say.
  if (l.gate_held) return 'a required check has not passed'
  if (l.review_reason) return 'needs your review'
  if (evidenceStateOf({ evidence_excerpt: l.evidence_excerpt, confidence: l.confidence ?? null, human_confirmed_at: l.human_confirmed_at ?? null }) === 'unverified') return 'source not verified'
  if (l.window_held) return 'outside your time window or undated'
  if (l.currentness_held) return 'event timing unknown'
  if (!l.event_date || l.day_verified !== true) return 'no verified date'   // #1176: the proof the lead's own card shows (eventDayVerified, set by the leads route / home-ready); date_status is not read (no scan writes 'verified' since 2026-10-23)
  const reading = website ?? readLeadWebsite(l)
  if (reading.review() === 'required') return 'company website not confirmed'
  if (l.fit === 0 && l.intent === null) return 'not a fit'
  if (l.recipient_refused === 'unreadable') return WORK_EMAIL_CHECK_UNAVAILABLE
  if (l.work_email_ready === true) return null
  const site = reading.identity()
  if (!ownSiteBuyer(l, '', site)) return NO_OWN_BUYER
  if (l.work_email_ready === undefined && legacyReadyEmails(l, site).length > 0) return null
  if (l.email_cannot_receive_mail ?? publishedAddressRefused(l)) return EMAIL_CANNOT_RECEIVE_MAIL
  return publishedEmail(l) ? WORK_EMAIL_UNCONFIRMED : NO_PUBLISHED_EMAIL
}

// #1620: the leads Home counts for a search. The Leads header, Campaigns and the checklist count EVERY lead of a new-engine search
// (lib/discover/state-db.ts), also one graded a poor fit, which the Leads list leaves out until "Show hidden leads". Home read only the
// default list, so one search said "2 need your review" on the checklist and 1 on its play card. Home now reads every row (all=1) and
// keeps every new-engine lead; an older-engine poor-fit lead stays out, as it always has.
export const playLeadsUrl = (jobId: string): string => `/api/leads?job_id=${jobId}&all=1`
export const countedOnHome = (l: { fit?: number | null; source_kind?: string | null }): boolean => isDiscoverLead(l) || l.fit == null || l.fit > 1
export const playLeads = <T extends PreviewLead>(rows: T[]): T[] => rows.filter(l => countedOnHome(l as { fit?: number | null; source_kind?: string | null }))

// A missing Ready mailbox does not turn a lead’s signal evidence into research.
export interface PreviewSplit { opportunities: PreviewLead[]; held: { lead: PreviewLead; reason: string }[]; review: PreviewLead[]; research: { lead: PreviewLead; cause: ResearchCause }[]; rejected: PreviewLead[]; noContact: PreviewLead[] }
export function previewSplit(leads: PreviewLead[]): PreviewSplit {
  const out: PreviewSplit = { opportunities: [], held: [], review: [], research: [], rejected: [], noContact: [] }
  for (const l of leads) {
    const why = heldReason(l)
    if (why) {
      out.held.push({ lead: l, reason: why })
      const h = heldState(l)
      if (h?.state === 'review') out.review.push(l)
      else if (h?.state === 'rejected') out.rejected.push(l)
      else if (h?.cause === 'contact') out.noContact.push(l)
      else out.research.push({ lead: l, cause: h?.cause ?? 'unsupported' })
    }
    else out.opportunities.push(l)
  }
  return out
}

export interface JourneyJob { id: string; status: string; error: string | null; partial_sources?: string[] | null; query: string | null; csv_domain: string | null; created_at: number; finished_at?: number | null; candidates: number | null; verified: number | null; needs_review: number | null; dropped: number | null; lead_count: number; test_only: boolean; empty_reason?: string | null; funded_by?: string | null; spend_usd?: number | null; settled_usd?: number | null; spend_rows?: number | null; uncertain_usd?: number | null; uncertain_steps?: number | null; trial_attempt_restored?: boolean }
export interface JourneyInput {
  profile: { website?: string; sells?: string; buyer?: unknown } | null   // null: could not load
  jobs: JourneyJob[] | null                                                // null: could not load
  leads: PreviewLead[] | null                                              // the current play's leads; null: not loaded / failed
  drafts: { drafts: number; approved: number } | null                      // the SAME campaign's unsent emails; null: unknown
  watches?: PlayRun[] | null                                               // the account's repeating plays (GET /api/watch); null or absent: not read
}
export type Stage = 'unknown' | 'no_profile' | 'no_play' | 'running' | 'failed' | 'zero' | 'all_held' | 'research_only' | 'no_contact' | 'useful'
// partial: the current play's finished scan did not do everything it set out to do; the cause in ordinary words (dazl-qa#14).
export interface Journey { stage: Stage; play: JourneyJob | null; split: PreviewSplit | null; action: { label: string; href: string; rerun_job?: string } | null; line: string; partial?: string }

const own = (j: JourneyJob) => !!j.query && !j.csv_domain && !j.test_only
const ACTIVE = new Set(['pending', 'running', 'enriching'])

// A repeating play and its own last run (a watch row: lib/watch.ts listWatches' last_job_id, the run the Plays page links to).
export interface PlayRun { query: string; last_job_id?: string | null }
// The search Home shows. A search that is running wins; otherwise the newest own search. #1579: when that newest search has the sentence
// of a repeating play (the match Home's play card already makes, lib/play-card.ts playPace) and is a later hand-run search, Home showed
// the play but linked to the hand-run search while Plays linked to the play's own last run. Home now shows that run, the same one as Plays.
// A play that has not run, or whose last run is not among `jobs`, changes nothing.
export function currentPlay(jobs: JourneyJob[], plays?: PlayRun[] | null): JourneyJob | null {
  const mine = jobs.filter(own).sort((a, b) => b.created_at - a.created_at)
  const newest = mine.find(j => ACTIVE.has(j.status)) ?? mine[0] ?? null
  if (!newest || ACTIVE.has(newest.status)) return newest
  const play = plays?.find(p => p.query.trim() === (newest.query ?? '').trim())
  return (play?.last_job_id && mine.find(j => j.id === play.last_job_id)) || newest
}

export function journey(i: JourneyInput): Journey {
  const j = journeyOf(i)
  // dazl-qa#14: a finished play whose scan was cut short says so on Home too, whatever its stage; a play still running says nothing yet.
  if (!j.play || ACTIVE.has(j.play.status)) return j
  const partial = scanOutcome({ ...j.play, empty_reason: j.play.empty_reason ?? null }).partial
  return partial ? { ...j, partial } : j
}
function journeyOf(i: JourneyInput): Journey {
  const base = { play: null, split: null }
  if (!i.profile || !i.jobs) return { ...base, stage: 'unknown', action: null, line: 'Could not load your account. Reload to retry.' }
  const play = currentPlay(i.jobs, i.watches)
  // GetFoolish/dazl-qa#6: a search is typed on the home page's form (Home's New search link); Home has no form of its own
  if (!play) return { ...base, stage: 'no_play', action: null, line: 'No search yet. Start one with New search.' }
  // a search exists but nothing is saved about the business: the profile is edited on Your business
  if (!i.profile.sells && !i.profile.website && !i.profile.buyer) return { ...base, stage: 'no_profile', action: { label: 'Tell dazl about your business', href: '/app/business' }, line: 'Add what you sell and who buys it.' }
  const leadsHref = `/app/leads?job_id=${play.id}`
  if (ACTIVE.has(play.status)) return { ...base, play, stage: 'running', action: { label: 'See progress', href: leadsHref }, line: play.status === 'pending' ? 'Your play is queued.' : play.status === 'enriching' ? 'Your play is finishing.' : 'Your play is searching now.' }
  const o = scanOutcome({ ...play, empty_reason: play.empty_reason ?? null })
  const kind: ScanOutcomeKind = o.kind
  if (kind === 'running' || kind === 'enriching') return { ...base, play, stage: 'running', action: { label: 'See progress', href: leadsHref }, line: 'Your play is finishing.' }
  if (o.save_failed && o.next) return { ...base, play, stage: 'failed', action: { label: o.next.text, href: leadsHref }, line: o.label }
  if ((kind === 'failed' || kind === 'stopped') && o.spend_limit) return { ...base, play, stage: 'failed', action: { label: SPEND_LIMIT_NEXT.text, href: SPEND_LIMIT_NEXT.href }, line: SPEND_LIMIT }
  if (o.ended_early) { const { label, next } = endedEarlyStep(o.ended_early); return { ...base, play, stage: 'failed', action: { label: next.text, href: next.href }, line: label } }
  if (kind === 'failed' || kind === 'stopped') return { ...base, play, stage: 'failed', action: { label: SEARCH_PROBLEM_NEXT.text, href: leadsHref, rerun_job: play.id }, line: SEARCH_PROBLEM }
  if (kind === 'none_extracted') return { ...base, play, stage: 'zero', action: { label: 'Try a broader play', href: '/app/leads' }, line: 'This play found 0 companies.' }
  // From here the scan saved leads (or recorded drops). The preview decides; a lead list that did not load is not a zero.
  if (!i.leads) return { ...base, play, stage: 'unknown', action: { label: 'Open its leads', href: leadsHref }, line: 'Could not load this play\'s leads.' }
  const split = previewSplit(i.leads)
  if (split.opportunities.length === 0) {
    if (split.held.length === 0) return { ...base, play, split, stage: 'zero', action: kind === 'all_dropped' ? { label: 'See why they were dropped', href: leadsHref } : { label: 'Try a broader play', href: '/app/leads' }, line: 'This play has 0 opportunities.' }
    const r = split.review.length, plural = (n: number) => n === 1 ? '' : 's'
    // Only leads a person's check can change are "review". Research-only leads (no usable date, outside the window,
    // someone else's customer, a different place) are shown as such and never offered as a review task.
    if (r > 0) return { ...base, play, split, stage: 'all_held', action: { label: `Review ${r} held lead${plural(r)}`, href: leadsHref }, line: `0 opportunities. ${r} lead${r === 1 ? ' needs' : 's need'} review.` }
    // A mailbox hold is actionable from the leads, not by changing the search.
    const k = split.noContact.length
    if (k > 0 && split.research.length === 0) return { ...base, play, split, stage: 'no_contact', action: { label: `Open ${k} lead${plural(k)} with ${NO_CONFIRMED_WORK_EMAIL}`, href: leadsHref }, line: `0 opportunities. ${k} lead${k === 1 ? ' has' : 's have'} proof but ${NO_CONFIRMED_WORK_EMAIL}.` }
    const n = split.research.length
    return { ...base, play, split, stage: 'research_only', action: { label: 'Change the search', href: SEARCH_FORM_HREF }, line: `0 opportunities. ${n} research-only lead${plural(n)}: checking ${n === 1 ? 'it' : 'them'} cannot make ${n === 1 ? 'it' : 'them'} ready.` }
  }
  const n = split.opportunities.length
  // Drafts are read from this play's own campaign only; unknown drafts never borrow another campaign's count.
  if (i.drafts && i.drafts.drafts > 0) return { ...base, play, split, stage: 'useful', action: { label: `Review ${i.drafts.drafts} draft${i.drafts.drafts === 1 ? '' : 's'}`, href: `/app/outreach?job_id=${play.id}` }, line: `${n} opportunit${n === 1 ? 'y' : 'ies'} in this play.` }
  return { ...base, play, split, stage: 'useful', action: { label: `Review ${n} opportunit${n === 1 ? 'y' : 'ies'}`, href: leadsHref }, line: `${n} opportunit${n === 1 ? 'y' : 'ies'} in this play.` }
}

// The inline profile editor. List fields are shown joined with "; " (an entry such as "London, UK" keeps its comma), and
// a field the user did not change goes back exactly as it was stored, byte for byte: nothing untouched is re-split,
// trimmed or reordered. Only a changed list field is split again, on ";" only.
export type BuyerLists = 'who' | 'industries' | 'where' | 'sizes' | 'signals' | 'exclude'
export const LIST_FIELDS: BuyerLists[] = ['who', 'industries', 'where', 'sizes', 'signals', 'exclude']
export interface BuyerProfile { summary: string; who: string[]; industries: string[]; where: string[]; sizes: string[]; signals: string[]; exclude: string[] }
export const showList = (v: string[]) => v.join('; ')
const splitList = (s: string) => s.split(';').map(x => x.trim()).filter(Boolean)
export function editedBuyer(original: BuyerProfile, form: Record<BuyerLists | 'summary', string>): BuyerProfile {
  const out: BuyerProfile = { ...original, summary: form.summary === original.summary ? original.summary : form.summary.trim() }
  for (const k of LIST_FIELDS) out[k] = form[k] === showList(original[k]) ? original[k] : splitList(form[k])
  return out
}
