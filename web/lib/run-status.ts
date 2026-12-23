import { scanOutcome, type ScanOutcome, type ScanOutcomeKind, type ScanRecord } from './scan/scan-outcome.ts'
import { NO_CONFIRMED_WORK_EMAIL } from './outreach/work-mailbox.ts'
import { evidenceStateOf } from './outreach/evidence-state.ts'
import { reviewIsActionable, uncheckableCause } from './lead-state.ts'
import { discoverCounts, discoverCountsLine, discoverReady, type DiscoverCounts, type DiscoverState } from './discover/card.ts'
import { SEARCH_FORM_HREF } from './search-entry.ts'

// How a run ended, in one of a few states that each have their own next action, so the Campaigns list, a campaign's
// page and the Leads history never disagree (one said "failed" while another said "no candidates extracted"). The
// wording and the next step come from the shared recorded outcome (lib/scan/scan-outcome.ts); this only groups it:
// - technical: the run failed or was stopped (a source, the key, a budget, a time limit, a cancel) - not an empty search;
// - extraction: it ran, but nothing was extracted for checking (or an older run did not record its counts);
// - no_match: it completed, and nothing matched or nothing passed the checks;
// - results: it found leads (ready, or needing your review);
// - running: still searching or finishing.
export type RunGroup = 'running' | 'technical' | 'extraction' | 'no_match' | 'results'
// partial: the scan's own cause when its result is partial (lib/scan/scan-outcome.ts); kept through currentRun, which may replace the detail.
export interface RunStatus { group: RunGroup; tag: string; kind: ScanOutcomeKind; label: string; detail: string | null; next: { text: string; href: string; rerun?: true } | null; partial?: string | null; spend_limit?: true; save_failed?: true; ended_early?: ScanOutcome['ended_early']; free_search_kept?: true }

const GROUP: Record<ScanOutcomeKind, RunGroup> = {
  running: 'running', enriching: 'running',
  failed: 'technical', stopped: 'technical',
  none_extracted: 'extraction', unrecorded: 'extraction',
  zero_match: 'no_match', all_dropped: 'no_match',
  leads: 'results', review_only: 'results',
}
const TAG: Record<ScanOutcomeKind, string> = {
  running: 'Running', enriching: 'Finishing',
  failed: 'Technical failure', stopped: 'Stopped',
  none_extracted: 'Nothing extracted', unrecorded: 'Not recorded',
  zero_match: 'Completed, no matches', all_dropped: 'Completed, none passed the checks',
  leads: 'Leads found', review_only: 'Needs your review',
}

// leads = the run's saved lead count when known: an older run that did not record its check counts but did save leads
// has results (its counts are what is missing), so it keeps the pipeline's next action.
export function runStatus(o: ScanOutcome, leads?: number | null): RunStatus {
  const partial = { ...(o.save_failed ? { save_failed: true as const } : {}), ...(o.partial ? { partial: o.partial } : {}), ...(o.spend_limit ? { spend_limit: true as const } : {}), ...(o.ended_early ? { ended_early: o.ended_early } : {}), ...(o.free_search_kept ? { free_search_kept: true as const } : {}) }
  if (o.kind === 'unrecorded' && (leads ?? 0) > 0) return { group: 'results', tag: 'Leads found (counts not recorded)', kind: o.kind, label: o.label, detail: o.detail ?? null, next: o.next, ...partial }
  return { group: GROUP[o.kind], tag: TAG[o.kind], kind: o.kind, label: o.label, detail: o.detail ?? null, next: o.next, ...partial }
}
export const runStatusOf = (j: ScanRecord) => runStatus(scanOutcome(j), j.lead_count)

// A run's saved leads as they stand now: what the user's review left, not what the scan recorded when it finished.
// The same split as the Campaigns funnel (lib/outreach/campaigns.ts): rejected = quarantined; of the rest, the evidence
// state first, then a review reason - split into review a check can resolve and research it cannot (#683, the same verdict as
// Home: lib/lead-state.ts reviewIsActionable) - else unverified.
// A lead from the new engine carries its ONE state (discover_state: lib/discover/card.ts discoverState) and is counted from it alone:
// A checked work mailbox goes in sourceChecked; manual actions have their own counts. Discovery-only runs use discoverCountsLine.
export interface CurrentQual { leads: number; sourceChecked: number; confirmedByYou: number; needsReview: number; research?: number; unverified: number; rejected: number; noContact?: number; discover?: DiscoverCounts }
type QualRow = { evidence_excerpt: string | null; confidence: number | null; human_confirmed_at: number | null; review_reason: string | null; quarantined_at: number | null; window_held?: boolean; gate_held?: boolean; buyer_unreachable?: boolean; human_confirmed_from?: string | null; discover_state?: DiscoverState | null }
export function currentQual(rows: QualRow[]): CurrentQual & { research: number } {
  const q: CurrentQual & { research: number } = { leads: rows.length, sourceChecked: 0, confirmedByYou: 0, needsReview: 0, research: 0, unverified: 0, rejected: 0 }
  const states = rows.flatMap(r => r.discover_state ? [r.discover_state] : [])
  if (states.length) { q.discover = discoverCounts(states); q.noContact = q.discover.no_contact }
  for (const r of rows) {
    const s = r.discover_state
    if (s) { if (s === 'rejected') q.rejected++; else if (discoverReady(s)) q.sourceChecked++; else if (s === 'review') q.needsReview++; else if (s === 'research') q.research++; continue }
    const st = evidenceStateOf(r)
    // A source-checked or confirmed lead is still research, never passed, if the time window holds it, it was
    // confirmed OUT of a hold a check cannot resolve, or it carries an uncheckable review_reason of its own (a lead
    // can be machine/human-verified AND still have a review_reason set - #683 round 3: the same verdict as leadStatus,
    // lib/outreach/campaign-view.ts, which checks review_reason before evidence state for exactly this case).
    // gate_held: a required check that has not passed (#1062) - the same hold the draft guard reads (requiredGateHeld).
    const held = r.window_held || r.gate_held || !!uncheckableCause(r.human_confirmed_from) || !!uncheckableCause(r.review_reason)
    if (r.quarantined_at !== null) q.rejected++
    else if ((st === 'machine' || st === 'human') && held) q.research++
    else if (st === 'machine') q.sourceChecked++
    else if (st === 'human') q.confirmedByYou++
    else if (r.review_reason) { if (reviewIsActionable(r)) q.needsReview++; else q.research++ }
    else if (r.gate_held) q.research++   // #1062: unverified, but a required check that has not passed holds it - checking cannot release it
    else q.unverified++
  }
  return q
}

export const publicPostNext = (jobId: string, posts: number) => ({
  text: `Reply on the public ${posts === 1 ? 'post' : 'posts'}`,
  href: `/app/leads?job_id=${jobId}`,
})

// A run that found leads, restated from their current state: its label counts what is left now (never the scan-time
// "source-checked" count), and once the user has rejected every lead it is a run where none passed, with its own next
// step. A run without leads, or one still running or failed, is left as recorded.
export function currentRun(run: RunStatus, q: CurrentQual, jobId?: string): RunStatus {
  if (run.group !== 'results' || q.leads === 0) return run
  const leads = `${q.leads} lead${q.leads === 1 ? '' : 's'}`
  if (q.rejected >= q.leads) return {
    ...run, group: 'no_match', tag: 'None passed',
    label: `None passed: you rejected ${q.leads === 1 ? 'the 1 lead' : `all ${leads}`} this search found`,
    detail: 'Rejected leads stay in Leads under Rejected. Nothing from this search will be drafted.',
    next: { text: 'Try a broader search', href: '/app/leads' },
  }
  const passed = q.sourceChecked + q.confirmedByYou
  const parts = [`${q.sourceChecked} source-checked`, `${q.confirmedByYou} confirmed by you`, `${q.needsReview} need${q.needsReview === 1 ? 's' : ''} your review`]
  const research = q.research ?? 0
  if (research > 0) parts.push(`${research} research only`)
  if (q.unverified > 0) parts.push(`${q.unverified} unverified`)
  const noContact = q.noContact ?? 0
  if (noContact > 0) parts.push(`${noContact} with ${NO_CONFIRMED_WORK_EMAIL}`)
  parts.push(`${q.rejected} rejected`)
  // An older run that did not record its check counts keeps saying so; the label still counts its leads as they are now.
  // An unverified lead is still actionable by checking its source (#683 round 3, haiku), so it must outrank "Research
  // only" here the same way it already does in the label/next-action guard above - "Research only" implies nothing
  // left can be changed, which isn't true while an unverified lead sits there.
  const manual = (q.discover?.ready_linkedin ?? 0) + (q.discover?.ready_request ?? 0)
  const tag = passed > 0 || manual > 0 ? (run.kind === 'unrecorded' ? run.tag : 'Leads found') : q.needsReview > 0 ? 'Needs your review' : noContact > 0 ? 'No confirmed work email' : q.unverified > 0 ? 'Not verified yet' : research > 0 ? 'Research only' : 'Not verified yet'
  // a run made only of new-engine leads says their one sentence, the same words as the Leads header and the campaign's page
  const label = q.discover && q.discover.found === q.leads ? discoverCountsLine(q.discover) : `${leads} found: ${parts.join(', ')}`
  const dc = q.discover, posts = dc?.ready_request ?? 0
  // Compare passed with the discovery total to exclude older-engine leads without assuming which routes count as Ready.
  if (jobId && dc && posts > 0 && passed === dc.ready && dc.ready_email === 0 && dc.ready_linkedin === 0 && q.needsReview === 0 && q.unverified === 0 && noContact === 0) {
    return { ...run, tag, label, next: publicPostNext(jobId, posts) }
  }
  // Recommend a new search only if none of its leads has a usable route or a check that can change the result (#352/#683).
  if (posts === 0 && passed === 0 && q.needsReview === 0 && q.unverified === 0 && noContact === 0 && research > 0) return {
    ...run, tag, label,
    detail: `Checking ${research === 1 ? 'this lead' : 'these leads'} cannot make ${research === 1 ? 'it' : 'them'} ready (no usable date in your time window, someone else's customer, a different place, a closed opening, or a required check that could not run). Search again with a different signal or source.`,
    next: { text: 'Change the search', href: SEARCH_FORM_HREF },
  }
  return { ...run, tag, label }
}

// A campaign row's status and next action. A run that produced no leads gets its own next step from the recorded
// outcome instead of a generic "Search failed"; a run with results keeps the pipeline's next action, unless the user
// has since rejected all of them. Without a record (not in the history read), the row is left as it was.
// The Campaigns funnel (lib/outreach/campaigns.ts) keeps a held lead no check can release in sourceChecked / confirmedByYou and reports
// it through heldResearch (heldResearchSourceChecked = its source-checked slice). Every reader that splits passed from research moves it
// out first, so the card's run pill, its Qualification stage and the campaign page count it once, as research (#683 review, finding 1).
export type ListQual = Omit<CurrentQual, 'leads'> & { heldResearch?: number; heldResearchSourceChecked?: number }
export function listQual(q: ListQual): Omit<CurrentQual, 'leads'> & { research: number } {
  const held = Math.max(0, q.heldResearch ?? 0), heldSc = Math.min(Math.max(0, q.heldResearchSourceChecked ?? 0), held)
  return { ...q, sourceChecked: Math.max(0, q.sourceChecked - heldSc), confirmedByYou: Math.max(0, q.confirmedByYou - (held - heldSc)), research: (q.research ?? 0) + held }
}
type CampaignLike = { next: { label: string; href: string | null; rerun?: true }; query?: string | null; discovery?: { leads: number }; qualification?: ListQual }
export function campaignStatus<C extends CampaignLike>(c: C, job: ScanRecord | null): C & { run: RunStatus | null } {
  if (!job) return { ...c, run: null }
  let run = runStatusOf(job)
  if (c.discovery && c.qualification) run = currentRun(run, { ...listQual(c.qualification), leads: c.discovery.leads })
  if (run.group === 'results') return { ...c, run }
  return { ...c, run, next: run.next ? { label: run.next.text, href: run.next.href, ...(run.next.rerun ? { rerun: true as const } : {}) } : c.next }
}

// The Leads history card of a past scan (#1136): the same status, label and next action as that scan's Campaigns card
// (campaignStatus over the leads as they stand now: a research-only run never says "need your review"). A scan with no
// campaign row (a test-only run or a CSV import - Campaigns lists neither) or one read while the campaigns read failed
// keeps its recorded outcome, and says so (current: false: the card shows "as recorded when it finished").
export type CampaignRun = { id: string; run: RunStatus | null; next: { label: string; href: string | null; rerun?: true } }
export interface HistoryStatus { run: RunStatus; next: { text: string; href: string | null; rerun?: true } | null; current: boolean }
export function historyStatus(j: ScanRecord, campaign: CampaignRun | undefined): HistoryStatus {
  if (campaign?.run) return { run: campaign.run, next: { text: campaign.next.label, href: campaign.next.href, ...(campaign.next.rerun ? { rerun: true as const } : {}) }, current: true }
  const run = runStatusOf(j)
  return { run, next: run.next, current: false }
}
// The pill colour for a run, one rule for the Campaigns card and the Leads history (#1136): results that passed = mint, review a
// check can resolve = lavender, research only / not verified = grey (never the mint of a result that passed).
export type RunTone = 'mint' | 'lav' | 'peach' | 'pink' | 'grey'
export function runTone(r: RunStatus): RunTone {
  if (r.group === 'running') return 'peach'
  if (r.group === 'technical') return 'pink'
  if (r.group !== 'results') return 'grey'
  return r.tag.startsWith('Leads found') ? 'mint' : r.tag === 'Needs your review' ? 'lav' : 'grey'
}
