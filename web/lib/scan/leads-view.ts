// Display decisions for the leads list, kept in lib so the copy is unit-testable.
import { listQual, type ListQual } from '../run-status.ts'
import { heldState } from '../lead-state.ts'
import { NEW_SEARCH_LABEL, SEARCH_FORM_HREF } from '../search-entry.ts'

// These rows are read-only. The review list has its own instructions for actions it can offer.
const HELD_CANDIDATE_REASONS: Record<string, string> = {
  no_sales_hiring_evidence: 'We found no dated public job posting for the requested role at this company.',
  no_named_buyer_with_contact_route: 'We could not confirm a named buyer and a way to reach them.',
  company_domain_unconfirmed: 'We could not confirm that the website belongs to this company.',
  no_company_domain: 'We could not find the company’s website.',
  outside_requested_window: 'The source dates the event outside the time window you requested.',
  event_date_unproven: 'We could not verify the event date from the source.',
  no_date_window: 'We could not confirm that the event falls within the requested time window.',
  timing_proof_not_recorded: 'No evidence confirming when the event happened was saved.',
  required_gate_failed: 'We could not confirm that the evidence meets a requirement of this search.',
  blocked_by_site: 'The site blocked access, so we could not check the evidence.',
  needs_javascript: 'The source needs JavaScript to display its content, so we could not check the evidence.',
  login_required: 'The source requires sign-in, so we could not check the evidence.',
  quote_unconfirmed: 'We could not find the saved quote in the source.',
  source_review_required: 'We could not confirm what happened from the source page.',
  location_unconfirmed: 'The source does not confirm that the company is in the requested location.',
  location_mismatch: 'The source names a different location from the one requested.',
  no_event_evidence: 'The source does not show the additional event requested in this search.',
  self_description: 'The source is the company’s own description and does not show the requested event.',
  trial_budget_reached: 'The free search reached its limit before this result could be checked.',
  legacy_currentness_review: 'An earlier review did not confirm a current buying need.',
  event_timing_unconfirmed: 'We found the quote but could not confirm when the event happened.',
  event_date_bad_date: 'We could not read a valid event date from the evidence.',
  event_date_future_date: 'The evidence dates the event in the future.',
  event_date_stale: 'The event date is older than the search allows.',
  research_unverified: 'The source quotes the event, but its date or a named decision-maker is still unconfirmed.',
  first_party_signal: 'Your site recorded activity for this company without identifying a person or confirming a buying need.',
  condition_contradicted: 'The evidence appears to conflict with a condition in your search.',
  outside_window: 'The event is older than the time window you requested.',
  outside_window_undated: 'No event date was found, so we could not place it in the requested time window.',
  public_sector_non_buyer: 'The evidence identifies a public-sector organization outside the intended buyers for this offer.',
  counterparty_signal: 'The source names this company as someone else’s customer and gives no evidence of its own buying need.',
  job_closed: 'The source says applications for this opening are closed.',
  posting_not_specific: 'The source lists or discusses jobs without confirming a specific opening.',
  job_role_mismatch: 'The posting names a different role from the one requested.',
  sales_hiring_check_failed: 'We could not complete the check for a public sales job posting.',
  not_machine_verified: 'The result has not passed the automated evidence check.',
  needs_review: 'The saved evidence has not passed verification for this result.',
  no_lead: 'The saved result was unavailable when we checked its evidence.',
  quarantined: 'This result was removed from the leads list.',
  held_by_final_checks: 'The result did not pass the final checks for this search.',
}

export function heldCandidateReasonText(reason: string): string {
  return Object.hasOwn(HELD_CANDIDATE_REASONS, reason)
    ? HELD_CANDIDATE_REASONS[reason]
    : 'We could not verify enough evidence to show this as a lead.'
}

// #2256: the one thing a person can do about a held result. These holds are for evidence dazl could not read or match on
// the page, so the person's own reading can settle the question for them; every other hold is a fact a reading cannot
// change. Neither kind is ever offered an approval: the hold itself stays as it is.
const READ_IT_YOURSELF: ReadonlySet<string> = new Set(['blocked_by_site', 'needs_javascript', 'login_required', 'quote_unconfirmed',
  'source_review_required', 'location_unconfirmed', 'event_timing_unconfirmed', 'event_date_unproven', 'event_date_bad_date',
  'no_date_window', 'outside_window_undated', 'research_unverified'])
export interface HeldNextStep { text: string; label: string; href: string; external: boolean }
// Always a link that works: the saved source when it is an https page, otherwise the search form. An unknown reason gets
// the cautious wording, never its own key.
export function heldCandidateNextStep(reason: string, sourceUrl: string | null | undefined): HeldNextStep {
  const source = typeof sourceUrl === 'string' && /^https:\/\//.test(sourceUrl) ? sourceUrl : null
  if (!source) return { text: 'No source link was saved, so there is nothing to read here. A new search runs the checks again.', label: NEW_SEARCH_LABEL, href: SEARCH_FORM_HREF, external: false }
  return READ_IT_YOURSELF.has(reason)
    ? { text: 'You can check this yourself on the source page. The result stays held here.', label: 'Read source', href: source, external: true }
    : { text: 'This result stays held here. The source is there to read for reference.', label: 'Read source', href: source, external: true }
}

// The empty-list line. A finished scan can have zero visible leads while lower-fit
// leads sit behind the "show lower-fit leads" toggle - say that instead of claiming
// the scan found nothing.
// repeatCount (#1238): ready leads that are collapsed behind "Show ... leads seen in your earlier scans". They passed verification, so
// "No leads passed verification" would contradict the scan's own "N source-checked" count on the same screen.
// pastScansWithLeads (#1579): with no scan open, the past scans in the page's own list that saved leads. "No leads yet" beside that list
// contradicted it (production 145d2eba), so the line points at the list instead.
export function emptyLeadsMessage(status: string, visibleCount: number, hiddenCount: number, needsReviewCount?: number | null, repeatCount = 0, pastScansWithLeads = 0, researchCount = 0): string | null {
  if (visibleCount > 0) return null
  if (status === 'pending') return 'This scan is queued and has not started yet. Leads appear here after it runs.'
  if (status === 'running') return 'This scan is still running. Each lead shows up here as soon as its research confirms it.'
  if (status === 'enriching') return 'This scan is finishing contact and fit checks. Ready leads will appear here when those checks finish.'
  if (status === 'loading') return 'Loading this scan...'
  if (status === 'failed') return 'This scan ended without leads. See the message above.'
  if (status !== 'done') return pastScansWithLeads > 0 ? 'No scan is open. Your leads are in your past scans: open one to see them, or run a new scan.' : 'No leads yet. Run a scan.'
  if (repeatCount > 0) return `${repeatCount} lead${repeatCount === 1 ? '' : 's'} passed verification but ${repeatCount === 1 ? 'was' : 'were'} also found in your earlier scans - open "Show ${repeatCount} lead${repeatCount === 1 ? '' : 's'} seen in your earlier scans" below.`
  if (hiddenCount > 0) return `The scan found nothing above your fit bar - ${hiddenCount} lower-fit lead${hiddenCount === 1 ? ' is' : 's are'} hidden below.`
  // An all-review scan shows its cards below - 'no leads' would contradict them.
  if ((needsReviewCount ?? 0) > 0) return `No leads passed verification. ${needsReviewCount} need${needsReviewCount === 1 ? 's' : ''} your review below.`
  if (researchCount > 0) return `No leads are ready. ${researchCount} ${researchCount === 1 ? 'is' : 'are'} kept below as research only.`
  return 'The scan finished with no leads.'
}

// How often the leads page re-reads a scan. While it runs, leads are saved one by one as each company's research confirms it,
// so the page looks every 2.5 s to show the first one quickly; a queued or finishing scan changes slowly and is read every 5 s.
export function scanPollMs(status: string): number {
  return status === 'running' ? 2500 : 5000
}

// How many status reads in a row may fail before the page shows the status-load error. Counted against the poll interval so a short
// outage gets the same ~15 s grace at the faster running poll as it had at the old 5 s poll (3 reads), and the page keeps polling meanwhile.
export function statusFailLimit(status: string): number {
  return Math.ceil(15000 / scanPollMs(status))
}

// The ready list (#1238). Leads already shown in an earlier scan (seen_before) are tucked behind a toggle so a re-run surfaces what is NEW -
// but only when something new remains. When EVERY ready lead is a repeat, collapsing them all left the page with 0 cards while /api/leads
// and the counts above said "2 source-checked" (prod, chicago-law, 14 Nov). Then the repeats are shown, each still marked as seen before.
interface ReadyRow { review_reason?: string | null; seen_before?: number | boolean | null }
export function readyRepeats(leads: ReadyRow[]): { ready: number; repeats: number; collapsible: boolean } {
  const ready = leads.filter(l => !l.review_reason)
  const repeats = ready.filter(l => !!l.seen_before).length
  return { ready: ready.length, repeats, collapsible: repeats > 0 && repeats < ready.length }
}
export function visibleReadyLeads<T extends ReadyRow>(leads: T[], showSeen: boolean): T[] {
  const { collapsible } = readyRepeats(leads)
  return leads.filter(l => !l.review_reason && (showSeen || !collapsible || !l.seen_before))
}

// A lead with fit 0 is not a prospect (ICP mismatch). Showing its raw signal score
// next to the company name reads as "great lead", so say what the number means.
// A lead held at fit 0 because grading failed (no intent grade) is not "not a fit" -
// it was never graded, so the label says scoring failed instead.
// Leads saved by hand or from a job feed never get a grade; the stored 50 is only a column default.
// The headline next to a lead. Issue #198: "score 85" (the discovery relevance score) read as a hot lead while the
// grading said there was no reason to contact now (intent 0). A graded lead now shows its grade - fit, and whether a
// live trigger was confirmed - and the raw relevance score is only shown, labelled as such, for ungraded leads.
export function scoreLabel(score: number, fit: number | null, intent?: number | null, sourceKind?: string | null): string {
  if (fit == null && (sourceKind === 'hiring_feed' || sourceKind === 'manual_source' || sourceKind === 'first_party')) return 'not graded'
  if (fit === 0) return intent == null ? 'match check failed' : 'not a match'
  if (fit == null) return `possible match ${score} (not checked)`
  return `match ${fit}/5${intent == null ? '' : intent === 0 ? ', no reason to contact now confirmed' : `, reason to contact now ${intent}/5`}`
}

// A literal page check that found the quote is a real stored fact; only its meaning, date and need stay unverified.
export function quoteNote(literalFound: boolean | undefined): { prefix: string; confirmed: string } {
  return literalFound
    ? { prefix: 'Quote found on the page by a literal check (its meaning, date and need are not verified): ', confirmed: 'confirmed by you - the quote was found on the page by a literal check; dazl did not verify its meaning, date or need' }
    : { prefix: 'Unconfirmed quote: ', confirmed: 'confirmed by you - dazl did not verify the quote' }
}

// The headline's timing sentence, from the SAME canonical timing state the badge uses (lib/scan/scoreboard.ts):
// a proof-backed lead never reads "timing unconfirmed", and an unconfirmed lead names the actual gap (#498). Proof
// of the event day is never buying need: every variant keeps need unconfirmed.
export function timingHeadline(t?: { timing: 'proof_backed' | 'unconfirmed'; reason?: import('./scoreboard.ts').TimingUnconfirmedReason | null }): string {
  if (t?.timing === 'proof_backed') return 'Event timing is from the cited source. Current need is unconfirmed.'
  switch (t?.reason) {
    case 'bad_date': return 'The claimed event date is invalid. Event timing and current need are unconfirmed.'
    case 'future_date': return 'The claimed event date is in the future. Event timing and current need are unconfirmed.'
    case 'out_of_window': return 'The event day is verified on the cited source and falls outside the requested freshness window. Current need is unconfirmed.' // reason order proves the day here
    case 'unresolved_recency_bound': return 'The request asks for a recent event but sets no time window, so event timing is unresolved. Current need is unconfirmed.'
    case 'proof_kind_mismatch': return 'The saved date proof does not belong to this kind of signal. Event timing and current need are unconfirmed.'
    default: return 'Event timing and current need are unconfirmed.'
  }
}

export function reviewTimingCopy(reason: string, note?: string | null): string {
  // A saved note can start with the check's own code ("reason_stale: the reason is dated ..."). The code is for records, never for the page (#2256).
  return [reason.trim(), note?.trim().replace(/^[a-z]+(?:_[a-z]+)+:\s*/, '')].filter((part): part is string => Boolean(part))
    .map(part => /[.!?]$/.test(part) ? part : `${part}.`).join(' ')
}

// Read-time copy for the saved rationale (leads API). "No saved grade" must not be shown next to a saved fit/intent/action
// grade: a grade can exist without a written rationale (#198 live acceptance finding).
export function savedGradeWhy(l: { why?: string | null; fit?: number | null; intent?: number | null; action?: number | null }, t?: { timing: 'proof_backed' | 'unconfirmed'; reason?: import('./scoreboard.ts').TimingUnconfirmedReason | null }): string {
  if (l.why) return `${timingHeadline(t)} Earlier ratings are not proof of a current need.`
  const parts = [['company match', l.fit], ['reason to contact now', l.intent], ['contact readiness', l.action]].filter(([, v]) => v != null).map(([k, v]) => `${k} ${v}`)
  return parts.length ? `Earlier ratings exist (${parts.join(', ')}) but no written explanation was saved. ${timingHeadline(t)}` : `This lead has not been rated. ${timingHeadline(t)}`
}

// The watch list on the Leads page (#1579). It is the whole account's list and is the same on every search's page, where it sits
// under that search's own "Settings for this play": the heading says whose it is, and on a search's page one line says it is not that
// search's setting.
export function repeatingSearchesCopy(onSearchPage: boolean): { heading: string; scope: string | null } {
  return { heading: 'Your repeating searches (all searches)', scope: onSearchPage ? 'This list covers your whole account and is the same on every search. It is not a setting of the search open on this page.' : null }
}

// The count line above an older-engine search's leads (#1238/#1062/#1620). It used to print the funnel the scan RECORDED when it finished
// (scan_jobs.candidates / verified / needs_review), while Campaigns, its card in the Leads history and Home count the saved leads as they
// stand now. On production (d9fa0e71, scan 5a27e8cb) the header said "10 found, 5 need your review" beside Campaigns' "6 found, 1 needs
// your review": 10 counted the 4 candidates the scan dropped, and 4 of the 5 reviews were reasons no check can resolve (research only).
// With the scan's current split (`current`: GET /api/campaigns?view=history, historyCampaigns - the Campaigns card's own numbers) the
// line says those numbers; the recorded dropped count stays, since dropped candidates were never saved as leads. Without it (the read
// failed, or the scan is not in that list) the recorded funnel is shown and marked as recorded.
export interface RecordedQuality { candidates: number; passed: number | null; needs_review: number | null; dropped: number | null }
export interface CurrentScanSplit { discovery: { leads: number }; qualification: ListQual }
export function scanCountTags(recorded: RecordedQuality, current?: CurrentScanSplit | null): { tags: string[]; needsReview: number; current: boolean } {
  const dropped = `${recorded.dropped ?? 0} dropped`
  const review = (n: number) => `${n} need${n === 1 ? 's' : ''} your review`
  if (!current) {
    const n = recorded.needs_review ?? 0
    return { tags: [`${recorded.candidates} found`, `${recorded.passed ?? 0} source-checked`, review(n), dropped], needsReview: n, current: false }
  }
  const q = listQual(current.qualification)
  const tags = [`${current.discovery.leads} found`, `${q.sourceChecked} source-checked`]
  if (q.confirmedByYou > 0) tags.push(`${q.confirmedByYou} confirmed by you`)
  tags.push(review(q.needsReview))
  if (q.research > 0) tags.push(`${q.research} research only`)
  if (q.unverified > 0) tags.push(`${q.unverified} unverified`)
  if (q.rejected > 0) tags.push(`${q.rejected} rejected`)
  tags.push(dropped)
  return { tags, needsReview: q.needsReview, current: true }
}

// The list under the cards: every lead that carries a review reason, split by the ONE verdict the count line above it, Campaigns and Home
// count by (lib/lead-state.ts heldState: reviewIsActionable with the time window, a required check and the buyer; a new-engine lead by its
// one state). Production (2026-11-24, an older-engine search): the chips said "1 needs your review, 4 research only" above ONE list headed
// "Needs your review" holding all 5, because the list asked only "does any row have a confirm action" (lib/scan/review-action.ts, which
// knows nothing of the buyer rule). review = a person's check can still make the lead usable; research = every other lead that carries a
// reason (a rejected one included: it is never a review item).
export function reviewListSplit<L extends { review_reason?: string | null }>(leads: readonly L[]): { review: L[]; research: L[] } {
  const review: L[] = [], research: L[] = []
  for (const l of leads) {
    if (!l.review_reason) continue
    if (heldState(l as never)?.state === 'review') review.push(l)
    else research.push(l)
  }
  return { review, research }
}
// #1592: the leads of a search that asked for a company event and for which no source proves one, apart from the other research-only leads.
// event_missing is the server's own reading (lib/discover/requested-event.ts); a rejected lead stays where it was.
export function splitNoEvent<L extends { event_missing?: boolean | null; quarantined_at?: number | null }>(leads: readonly L[]): { noEvent: L[]; other: L[] } {
  const apart = (l: L) => l.event_missing === true && !l.quarantined_at
  return { noEvent: leads.filter(apart), other: leads.filter(l => !apart(l)) }
}

// The repeating-searches box on Leads: the count beside a search is its LAST run's new leads (lib/watch.ts listWatches), while the Plays
// page's pill adds up every finished run since the person last checked (lib/play-new-view.ts newLabel). Production (2026-11-24): "8 new
// leads so far" on Plays beside a bare "4 new" here for the same play. Both are right; this one now says which run it counts.
export const lastRunNewLabel = (n: number): string => n > 0 ? `last run: ${n} new` : 'last run: nothing new'
