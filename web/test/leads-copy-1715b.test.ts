import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dropReasonText, dropReasonsLine } from '../lib/leads/drop-reasons-copy.ts'
import { heldCandidateReasonText } from '../lib/scan/leads-view.ts'
import { RESEARCH_REASONS, REVIEWABLE } from '../lib/lead-state.ts'

// #1715 (prod live check, 222420af): 'Dropped: 1 page no longer exists.' / 'Dropped: 4 page no longer exists.'
// - the count and the phrase disagreed. Every drop reason renders as a complete, plural-correct plain phrase.
const SINGULAR: Record<string, string> = {
  excerpt_not_on_page: '1 quote was not on the page',
  no_excerpt: '1 page had no usable quote',
  entity_mismatch: '1 quote did not name the company',
  no_company: '1 page had no company name',
  stale: '1 page was older than 12 months',
  date_conflict: '1 page showed an older date',
  future_date: '1 date was in the future',
  bad_date: '1 date could not be read',
  low_confidence: '1 check was not certain enough',
  contradicted: '1 page contradicted the claim',
  claim_unclear: '1 page did not clearly support the claim',
  page_unreachable: '1 page could not be loaded',
  page_not_found: '1 page was gone',
  source_cap: '1 quote was over the 3-per-page cap',
  url_refused: '1 address was unsafe or unsupported',
  duplicate: '1 company was a duplicate',
}
const PLURAL: Record<string, string> = {
  excerpt_not_on_page: '4 quotes were not on the page',
  no_excerpt: '4 pages had no usable quote',
  entity_mismatch: '4 quotes did not name the company',
  no_company: '4 pages had no company name',
  stale: '4 pages were older than 12 months',
  date_conflict: '4 pages showed an older date',
  future_date: '4 dates were in the future',
  bad_date: '4 dates could not be read',
  low_confidence: '4 checks were not certain enough',
  contradicted: '4 pages contradicted the claim',
  claim_unclear: '4 pages did not clearly support the claim',
  page_unreachable: '4 pages could not be loaded',
  page_not_found: '4 pages were gone',
  source_cap: '4 quotes were over the 3-per-page cap',
  url_refused: '4 addresses were unsafe or unsupported',
  duplicate: '4 companies were duplicates',
}

test('#1715b: every drop reason is plural-correct plain words', () => {
  for (const [reason, text] of Object.entries(SINGULAR)) assert.equal(dropReasonText(reason, 1), text, reason)
  for (const [reason, text] of Object.entries(PLURAL)) assert.equal(dropReasonText(reason, 4), text, reason)
})

test('#1715b: the dropped line joins reasons and never prints a raw key', () => {
  assert.equal(dropReasonsLine({ page_not_found: 1 }), 'Dropped: 1 page was gone.')
  assert.equal(dropReasonsLine({ page_not_found: 4 }), 'Dropped: 4 pages were gone.')
  assert.equal(dropReasonsLine({ page_not_found: 1, duplicate: 2 }), 'Dropped: 1 page was gone, 2 companies were duplicates.')
  assert.equal(dropReasonsLine({ some_new_reason: 3 }), 'Dropped: 3 leads were dropped for another reason.')
  assert.equal(dropReasonsLine({}), '')
})

const research = readFileSync(new URL('../app/app/leads/play-research.tsx', import.meta.url), 'utf8')
const leads = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')

test('#2256: held candidates render customer-facing reasons without presenting any approval action', () => {
  const section = leads.slice(leads.indexOf('data-testid="held-candidates"'), leads.indexOf('{heldEnrich.length > 0'))
  assert.ok(section.includes('heldCandidateReasonText(h.hold_reason)'), 'reason codes must go through a customer-facing formatter')
  assert.ok(!section.includes('hold_reason.replace'))
  assert.ok(!/<button\b/.test(section), 'the held-candidate list is read-only')
})

test('#2256: held evidence explains contact, timing and access gaps without leaking an unknown reason', () => {
  assert.match(heldCandidateReasonText('no_named_buyer_with_contact_route'), /named buyer/)
  assert.match(heldCandidateReasonText('company_domain_unconfirmed'), /website belongs to this company/)
  assert.match(heldCandidateReasonText('outside_requested_window'), /outside the time window/)
  assert.match(heldCandidateReasonText('blocked_by_site'), /blocked access/)
  for (const reason of ['provider_error_1234', 'constructor', '__proto__', '']) {
    assert.equal(heldCandidateReasonText(reason), 'We could not verify enough evidence to show this as a lead.')
  }
})

test('#2256: every supported stored and final-check reason has its own held-list explanation', () => {
  const fallback = heldCandidateReasonText('unknown_reason')
  const finalReasons = [
    'outside_requested_window', 'event_date_unproven', 'required_gate_failed', 'no_named_buyer_with_contact_route',
    'company_domain_unconfirmed', 'no_company_domain', 'no_date_window', 'timing_proof_not_recorded',
    'not_machine_verified', 'needs_review', 'no_lead', 'quarantined', 'held_by_final_checks',
  ]
  for (const reason of [...REVIEWABLE, ...RESEARCH_REASONS, ...finalReasons]) {
    const text = heldCandidateReasonText(reason)
    assert.notEqual(text, fallback, reason)
    assert.doesNotMatch(text, /\b(?:approve|accept)\b/i, reason)
  }
  assert.match(heldCandidateReasonText('needs_javascript'), /JavaScript/)
  assert.match(heldCandidateReasonText('job_closed'), /closed/)
})

test('#1715b: the play research intro says the same honest thing in plain words', () => {
  assert.ok(research.includes('Extra research you saved to this search, separate from its results'))
  assert.ok(research.includes('We have not checked that these companies match, want to buy, or agreed to be contacted'))
  assert.ok(research.includes('A professional contact link is not an email address you can send to.'))
  assert.ok(research.includes('cannot approve, draft to, send to, or count these cards as qualified leads'))
  assert.ok(!research.includes('Supplemental research'), 'the stiff label is gone')
  assert.ok(!research.includes('No verified fit, buying intent or consent'), 'the stiff summary is gone')
  assert.ok(!research.includes('Professional contact links are not email recipients'), 'the stiff recipient line is gone')
  assert.ok(!research.includes('Exact quote checks only, not qualification'), 'the stiff save-form line is gone')
  assert.ok(research.includes('that does not make the company a qualified lead'))
  assert.ok(!research.includes('Literal checks do not verify the claim'), 'the stiff check line is gone')
  assert.ok(research.includes('Matching the quote word for word does not prove the claim is true.'))
})
