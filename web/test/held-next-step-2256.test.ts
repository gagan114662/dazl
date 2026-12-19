// #2256: a held result names the evidence that is missing and one next step that works, and a search whose results were
// all dropped says why in plain words. The reason keys below are the ones the product stores (lib/lead-state.ts,
// app/api/leads/route.ts, the scan funnel's drop_reasons); none of them may reach the person as written.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { heldCandidateNextStep, heldCandidateReasonText } from '../lib/scan/leads-view.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'
import { first5Of } from '../lib/scan/first5.ts'
import { RESEARCH_REASONS, REVIEWABLE } from '../lib/lead-state.ts'
import { SEARCH_FORM_HREF } from '../lib/search-entry.ts'

const SOURCE = 'https://news.example/story'
const FINAL = ['outside_requested_window', 'event_date_unproven', 'required_gate_failed', 'no_named_buyer_with_contact_route',
  'company_domain_unconfirmed', 'no_company_domain', 'no_date_window', 'timing_proof_not_recorded', 'not_machine_verified',
  'needs_review', 'no_lead', 'quarantined', 'held_by_final_checks']
const ALL = [...REVIEWABLE, ...RESEARCH_REASONS, ...FINAL]
const CODE = /\b[a-z]+(?:_[a-z0-9]+)+\b/

test('#2256 every held reason has a next step with a link that works, with or without a saved source', () => {
  for (const reason of [...ALL, 'provider_error_1234', 'constructor', '__proto__', '']) {
    for (const url of [SOURCE, '', 'http://plain.example/x', 'javascript:alert(1)']) {
      const step = heldCandidateNextStep(reason, url)
      assert.ok(step.text.length > 20 && /\.$/.test(step.text), `${reason}: a full sentence`)
      assert.doesNotMatch(step.text, CODE, `${reason}: no internal code in the next step`)
      assert.doesNotMatch(`${step.text} ${step.label}`, /\b(?:approve|accept|confirm)\b/i, `${reason}: a held result offers no approval`)
      if (url === SOURCE) assert.deepEqual([step.href, step.label, step.external], [SOURCE, 'Read source', true], reason)
      else assert.deepEqual([step.href, step.external], [SEARCH_FORM_HREF, false], `${reason}: without a safe source link the step is a new search`)
    }
  }
})

test('#2256 the next step matches what the person can do about the missing evidence', () => {
  // dazl could not read or match the page: the person can look at it themselves
  for (const reason of ['blocked_by_site', 'needs_javascript', 'login_required', 'quote_unconfirmed', 'event_timing_unconfirmed']) {
    assert.match(heldCandidateNextStep(reason, SOURCE).text, /check (?:it|this) yourself/i, reason)
  }
  // a fact about the evidence itself: reading is for reference only, and the step says nothing here changes it
  for (const reason of ['job_closed', 'counterparty_signal', 'outside_requested_window', 'no_named_buyer_with_contact_route', 'unknown_reason']) {
    assert.match(heldCandidateNextStep(reason, SOURCE).text, /stays held here\. The source is there to read/, reason)
  }
  assert.match(heldCandidateNextStep('blocked_by_site', '').text, /new search/i)
})

test('#2256 the held list renders each result’s reason and its next step, and stays read-only', () => {
  const page = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
  const section = page.slice(page.indexOf('data-testid="held-candidates"'), page.indexOf('{heldEnrich.length > 0'))
  assert.ok(section.includes('heldCandidateReasonText(h.hold_reason)'))
  assert.ok(section.includes('heldCandidateNextStep(h.hold_reason, h.source_url)'))
  assert.ok(section.includes('data-testid="held-next-step"'))
  assert.ok(!/<button\b/.test(section), 'no approval or other write is offered on a held result')
  for (const reason of ALL) assert.doesNotMatch(heldCandidateReasonText(reason), CODE, reason)
})

test('#2256 a search whose results were all dropped says why in plain words, never as reason codes', () => {
  const record = { id: 'j1', status: 'done', error: null, candidates: 7, verified: 0, needs_review: 0, dropped: 7 }
  const o = scanOutcome({ ...record, reject_reasons: { 'dropped:duplicate': 3, 'dropped:excerpt_not_on_page': 4 } })
  assert.equal(o.kind, 'all_dropped')
  assert.equal(o.detail, '4 quotes were not on the page, 3 companies were duplicates.')
  const mixed = scanOutcome({ ...record, reject_reasons: { 'dropped:page_not_found': 1, 'review:quote_unconfirmed': 2, 'dropped:provider_error_1234': 4 } })
  assert.equal(mixed.detail, '4 leads were dropped for another reason, 1 page was gone, 2 results could not be verified.')
  assert.equal(scanOutcome({ ...record, reject_reasons: { 'review:blocked_by_site': 1 } }).detail, '1 result could not be verified.')
  for (const out of [o, mixed]) assert.doesNotMatch(`${out.label} ${out.detail}`, /Rejected:|x\d|_/)
  assert.equal(scanOutcome(record).detail, undefined, 'no recorded reasons: no detail is invented')
})

test('#2256 the first-results message carries the same plain reasons as one sentence', () => {
  const outcome = scanOutcome({ id: 'j1', status: 'done', error: null, candidates: 4, verified: 0, needs_review: 0, dropped: 4, reject_reasons: { 'dropped:excerpt_not_on_page': 4 } })
  const view = first5Of({ status: 'done', leads: [], progress: [], outcome })
  assert.equal(view.message, '4 found, all dropped by the checks: 4 quotes were not on the page. You can search wider.')
})
