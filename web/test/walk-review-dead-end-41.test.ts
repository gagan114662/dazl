// GetFoolish/dazl-qa#41 (launch walk on production, 2026-12-08), defect 2: a lead under "Needs your review" offered "I checked the
// source - use it" ("You can draft a message if the other checks pass"). Pressing it answered "Can't approve yet. The event date is
// unconfirmed. Research only." with only Reject left: a control that could not succeed.
//
// Why: the lead carried TWO holds, a proof page dazl could not confirm (which a person's check lifts) and a date that was only the
// search index's (which no check lifts: lib/outreach/currentness.ts holds a discovery lead without a page date whatever the person
// confirms). discoverState called it "review" because confirming CHANGED the hold's words, not because it removed the hold.
// The rule the code already states (lib/discover/card.ts: "research: something no check by the user can lift holds it") decides it:
// such a lead is research, and says its true reason. "Review" is only a lead whose every remaining hold the person's check lifts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverNotReady, discoverProofHold, discoverState } from '../lib/discover/card.ts'
import { currentnessHeldFromRow } from '../lib/outreach/currentness.ts'
import { reviewListSplit } from '../lib/scan/leads-view.ts'
import { heldState } from '../lib/lead-state.ts'

const NOW = new Date('2026-12-08T16:00:00Z')
const INDEX_NOTE = 'The page prints no date. This is the day the search index dates the page.'
type L = Parameters<typeof discoverState>[0] & { id: string; human_confirmed_at?: number | null; human_confirmed_from?: string | null; timing_note?: string | null; date_status?: string | null }
const lead = (o: Partial<L> = {}): L => ({ id: 'l1', source_kind: 'discover', name: 'Andras Sheldon', company_domain: null, event_date: '2026-10-15', date_status: 'verified',
  event_date_proof: 'page_bound', timing_note: null, review_reason: 'source_review_required', quarantined_at: null, gate_held: false, fit: 4, intent: 4, confidence: 65,
  human_confirmed_at: null, human_confirmed_from: null, enrichments: [], ...o } as L)
// what POST /api/leads/<id>/confirm-review does to the row (lib/scan/review-confirm.ts)
const confirmed = (l: L): L => ({ ...l, human_confirmed_at: 1, human_confirmed_from: l.review_reason ?? 'legacy_currentness_review', review_reason: null })
// the draft gate's own verdict for a discovery row (lib/outreach/currentness.ts)
const gateHolds = (l: L) => currentnessHeldFromRow({ source_kind: 'discover', timing_note: l.timing_note ?? null, human_confirmed_at: l.human_confirmed_at ?? null, human_confirmed_from: l.human_confirmed_from ?? null,
  review_reason: l.review_reason ?? null, confidence: 65, event_date: l.event_date ?? null, icp: null, query: null, run_budget: null }, NOW, () => false, () => false)

const walkLead = lead({ date_status: 'unverified', event_date_proof: null, timing_note: INDEX_NOTE })   // Open Restaurant Group on the walk

test('the walk\'s lead: unconfirmed proof page AND a date from the search index only is research, not "Needs your review"', () => {
  assert.equal(discoverState(walkLead), 'research')
  assert.equal(heldState(walkLead as never)?.state, 'research')
  assert.equal(heldState(walkLead as never)?.cause, 'undated', 'said as no usable date, not as "not a fit"')
  const split = reviewListSplit([walkLead])
  assert.equal(split.review.length, 0, 'the list that carries the "I checked the source - use it" button does not hold it')
  assert.equal(split.research.length, 1)
})

test('...and it says the true reason, not "check the source under Needs your review first"', () => {
  assert.equal(discoverProofHold(walkLead, NOW), 'The event date is unconfirmed. Research only.')
  assert.equal(discoverNotReady(walkLead), 'the event date is unconfirmed')
})

test('confirming such a lead changes nothing about its state: the same words before and after, and the draft gate holds both', () => {
  assert.equal(discoverState(confirmed(walkLead)), 'research')
  assert.equal(discoverProofHold(confirmed(walkLead), NOW), discoverProofHold(walkLead, NOW))
  assert.equal(gateHolds(confirmed(walkLead)), true)
})

test('the same holds for every hold a check cannot lift: no date, a date past the limit, not a fit', () => {
  for (const [name, l, words] of [
    ['no date', lead({ event_date: null, date_status: 'undated', event_date_proof: null }), 'The signal has no date, so its timing is unknown. Open the proof to check it.'],
    ['stale', lead({ event_date: '2025-06-01' }), 'The signal is more than a year old. It stays here as background; it is not a reason to write now.'],
    ['unfit', lead({ fit: 0, intent: null }), 'Graded as not a fit for your profile.'],
  ] as const) {
    assert.equal(discoverState(l), 'research', name)
    assert.equal(discoverProofHold(l, NOW), words, name)
    assert.equal(discoverState(confirmed(l)), 'research', name)
  }
})

test('a lead whose ONLY hold is the unconfirmed proof page is still the person\'s to review, and confirming it works', () => {
  const l = lead()
  assert.equal(discoverState(l), 'review')
  assert.equal(discoverProofHold(l, NOW), 'The signal date is verified, but the rest of the proof still needs checking. Open the cited source under Needs your review.')
  assert.equal(reviewListSplit([l]).review.length, 1)
  const after = confirmed(l)
  assert.equal(discoverProofHold(after, NOW), null, 'nothing about its proof holds it once the person confirmed the source')
  assert.notEqual(discoverState(after), 'review')
  assert.notEqual(discoverState(after), 'research')
  assert.equal(gateHolds(after), false, 'and the draft gate agrees: recorded as confirmed by the person, it is usable')
})

test('a condition the evidence appears to contradict stays reviewable when nothing else holds the lead, and research when something does', () => {
  assert.equal(discoverState(lead({ review_reason: 'condition_contradicted' })), 'review')
  assert.equal(discoverState(lead({ review_reason: 'condition_contradicted', event_date: null })), 'research')
})

test('every lead called "review" is one the draft gate lets through once confirmed (no dead-end control)', () => {
  const dates: Partial<L>[] = [{}, { timing_note: INDEX_NOTE, date_status: 'unverified', event_date_proof: null }, { event_date: null }, { event_date: '2025-06-01' }, { event_date: '2026-12-01', event_date_proof: 'page_structured' }]
  const reasons = ['source_review_required', 'condition_contradicted', 'quote_unconfirmed', 'location_mismatch', 'job_closed']
  let reviewable = 0
  for (const d of dates) for (const review_reason of reasons) for (const fit of [4, 0]) {
    const l = lead({ ...d, review_reason, fit, intent: fit === 0 ? null : 4 })
    if (discoverState(l) !== 'review') continue
    reviewable++
    const after = confirmed(l)
    assert.equal(discoverProofHold(after, NOW), null, JSON.stringify({ d, review_reason, fit }))
    assert.equal(gateHolds(after), false, JSON.stringify({ d, review_reason, fit }))
  }
  assert.ok(reviewable >= 4, `some leads are reviewable (${reviewable})`)
})

// Review of PR #2190: the scan's stored needs_review count still said "N need your review below" for leads the page now lists under
// "Research only". The sentence counts the list the page shows.
test('the empty-list sentence counts what the page lists: review leads as review, research leads as research', async () => {
  const { emptyLeadsMessage, reviewListSplit } = await import('../lib/scan/leads-view.ts')
  const { readFileSync } = await import('node:fs')
  // two leads stored for review: one with no date at all (no check frees it), one whose source prints its publication day
  const stored = [
    { id: 'a', source_kind: 'discover', review_reason: 'source_review_required', event_date: null, timing_note: null, fit: 4, intent: 4, name: '', company_domain: null, confidence: 65 },
    { id: 'b', source_kind: 'discover', review_reason: 'source_review_required', event_date: null, timing_note: 'source_published: the proof page prints 2026-11-20 as the day it was published. It does not state the day of the event.', fit: 4, intent: 4, name: '', company_domain: null, confidence: 65 },
  ]
  const split = reviewListSplit(stored)
  assert.deepEqual([split.review.map((l: { id: string }) => l.id), split.research.map((l: { id: string }) => l.id)], [['b'], ['a']])
  assert.equal(emptyLeadsMessage('done', 0, 0, split.review.length, 0, 0, split.research.length), 'No leads passed verification. 1 needs your review below.')
  assert.equal(emptyLeadsMessage('done', 0, 0, 0, 0, 0, 2), 'No leads are ready. 2 are kept below as research only.', 'stored needs_review was 2: none is reviewable, so none is promised')
  assert.equal(emptyLeadsMessage('done', 0, 0, 0, 0, 0, 0), 'The scan finished with no leads.')
  const page = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
  assert.match(page, /currentView\.discover \? reviewSplit\.review\.length : countLine\?\.needsReview/)
  assert.doesNotMatch(page, /currentView\.discover \? quality\?\.needs_review/)
})
