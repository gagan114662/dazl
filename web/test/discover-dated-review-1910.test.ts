import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { discoverApprove, discoverNotReady, discoverState } from '../lib/discover/card.ts'
import { CAUSE_TEXT, heldState, researchHint, researchTip } from '../lib/lead-state.ts'

test('#2256 missing assessments, poor fits and missing reasons are different research holds', () => {
  const lead = {
    id: 'one', source_kind: 'discover', company: 'Orchard', source_url: 'https://orchard.example/news',
    signal: 'Orchard opened a second clinic location last week.', intent: 4, why: null, confidence: 65,
    company_domain: null, contact: null, icp_match: null, evidence_excerpt: null, date_status: 'verified',
    event_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), review_reason: 'source_review_required',
  }
  for (const [blocked, cause] of [
    [{ ...lead, fit: null }, 'ungraded'],
    [{ ...lead, fit: 1 }, 'unfit'],
    [{ ...lead, fit: 4, signal: '' }, 'no_reason'],
  ] as const) {
    const confirmed = { ...blocked, review_reason: null, human_confirmed_from: blocked.review_reason }
    for (const row of [blocked, confirmed]) {
      assert.deepEqual(heldState(row), { state: 'research', cause })
      assert.equal(discoverNotReady(row), CAUSE_TEXT[cause])
      assert.equal(discoverApprove(row).ok, false)
    }
    assert.ok(researchTip([cause]).toLowerCase().includes(CAUSE_TEXT[cause]))
    assert.doesNotMatch(researchHint([cause]), /none has verified/i)
  }
  assert.doesNotMatch(researchHint(['ungraded', 'undated']), /graded as not a fit|none has verified/i)
})

test('a verified date is acknowledged while the rest of the source proof awaits review', () => {
  const lead = {
    source_kind: 'discover',
    event_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    date_status: 'verified',
    event_date_proof: 'page_bound',
    review_reason: 'source_review_required',
    company_domain: 'orchard.example',
    // 4fb339bc: a READY buyer is graded a fit and carries a specific reason to contact them
    fit: 4, signal: 'Orchard opened a second clinic location last week.',
    enrichments: [
      { connector: 'discover', kind: 'person', value: 'Eli Ward, Owner', label: 'named on a public page', source_url: 'https://orchard.example/team' },
      { connector: 'discover', kind: 'email', value: 'eli@orchard.example', label: 'email verified on source page', source_url: 'https://orchard.example/team' },
      acceptedMailbox('eli@orchard.example'),
    ],
  }
  assert.equal(discoverState(lead), 'review')
  assert.deepEqual(discoverApprove(lead), {
    ok: false,
    reason: 'The signal date is verified, but the rest of the proof still needs checking. Open the cited source under Needs your review.',
  })

  // #2256, launch walk: confirming the source cannot supply a missing date or change the fit grade.
  for (const blocked of [
    { ...lead, event_date: null, event_date_proof: null },
    { ...lead, review_reason: 'location_mismatch' },
    { ...lead, fit: 1 },
    { ...lead, signal: '' },
  ]) {
    const confirmed = { ...blocked, review_reason: null, human_confirmed_from: blocked.review_reason }
    assert.equal(discoverState(confirmed), 'research')
    assert.equal(discoverState(blocked), 'research')
    assert.deepEqual(discoverApprove(blocked), discoverApprove(confirmed))
    assert.equal(discoverApprove(blocked).ok, false)
  }

  const profile = { ...lead, event_date: null, event_date_proof: null, qualification: 'MATCH 85/100: strong fit' }
  assert.equal(discoverState(profile), 'review')
  assert.equal(discoverApprove(profile).ok, false)
  assert.equal(discoverState({ ...profile, review_reason: null }), 'ready_email')

  const complete = { ...lead, review_reason: null }
  assert.deepEqual(discoverApprove(complete), { ok: true })
  assert.equal(discoverState(complete), 'ready_email')

  const pageDateOnly = { ...lead, event_date_proof: null }
  assert.equal(discoverState(pageDateOnly), 'review')
  assert.deepEqual(discoverApprove(pageDateOnly), {
    ok: false,
    reason: "dazl could not confirm this lead's proof page. Check the source under Needs your review first.",
  })

  const unverified = { ...lead, date_status: 'unverified' }
  assert.equal(discoverState(unverified), 'review')
  assert.deepEqual(discoverApprove(unverified), {
    ok: false,
    reason: 'The signal date is verified, but the rest of the proof still needs checking. Open the cited source under Needs your review.',
  })
})

test('#2256 index-only timing stays in research with the right reason and next action', async () => {
  const { heldState } = await import('../lib/lead-state.ts')
  const { emptyLeadsMessage, reviewListSplit } = await import('../lib/scan/leads-view.ts')
  const { opportunityCard } = await import('../lib/scan/opportunity.ts')
  const lead = {
    id: 'one', source_kind: 'discover', company: 'Orchard', source_url: 'https://orchard.example/news',
    signal: 'Orchard opened a second clinic location last week.', fit: 4, intent: 4, why: null, confidence: 65,
    company_domain: null, contact: null, icp_match: null, evidence_excerpt: null, date_status: 'unverified',
    timing_note: 'The page prints no date. This is the day the search index dates the page.',
    event_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), review_reason: 'source_review_required',
  }
  const split = reviewListSplit([lead])
  assert.deepEqual([split.review.length, split.research.length], [0, 1])
  assert.equal(heldState(lead)?.cause, 'undated')
  assert.equal(opportunityCard(lead).next, 'The event date is unconfirmed. Research only.')
  assert.doesNotMatch(opportunityCard(lead).whyNow.dateNote, /the day the page was published/)
  assert.match(emptyLeadsMessage('done', 0, 0, split.review.length, 0, 0, split.research.length) ?? '', /1 .*research only/i)
})
