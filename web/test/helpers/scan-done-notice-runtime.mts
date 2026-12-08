// GetFoolish/dazl-qa#27 (and #14): the partial-result notice and the refusal notice had only ever been checked by calling
// the function behind them and by reading the page's source text. These tests RENDER the components the pages mount
// (react-dom/server, the real component files, the real copy functions, a status built the way the status read builds it)
// and read the HTML that comes out, for each state that should show a notice and each that should not.
// What this still is not: a browser. Layout, styling and what a person actually sees on the live page are not checked
// here. A human look at both notices on the deployed product is still owed (dazl-qa#27).
// Runs under test/helpers/app-tsx-loader.mjs (node --test cannot strip .tsx).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ScanDoneNotice, PartialMark } from '../../app/app/leads/scan-done-notice.tsx'
import TrialRefusalNotice from '../../app/app/trial-refusal-notice.tsx'
import { doneNotice } from '../../lib/scan/done-notice.ts'
import { outcomeInputs } from '../../lib/scan/progress.ts'
import { scanOutcome } from '../../lib/scan/scan-outcome.ts'
import { runStatusOf } from '../../lib/run-status.ts'
import { TRIAL_REFUSALS } from '../../lib/billing/trial-budget.ts'
import { TRIAL_REFUSAL_COPY } from '../../lib/trial-copy.ts'

const rows: Parameters<typeof outcomeInputs>[1] = [{ collector: 'search:claude_discover', status: 'ok' }]
const job = { id: 'j1', status: 'done', error: null, candidates: 3, verified: 2, needs_review: 1, dropped: 0, lead_count: 3 }
// the status the page reads for a finished scan whose run report says how its discovery run ended
const statusOf = (discover: Record<string, unknown>, over: Record<string, unknown> = {}) => {
  const scan = { ...job, ...outcomeInputs({ discover: { note: null, budget: 'full', searches: 9, requests: 2, passes: 1, returned: 3, shown: 2, usd: 0.4, ...discover } }, rows, 'done'), ...over }
  return { ...scan, outcome: scanOutcome(scan as Parameters<typeof scanOutcome>[0]) }
}
const notice = (status: unknown) => renderToStaticMarkup(h(ScanDoneNotice, { notice: doneNotice(status) }))
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()

test('a finished scan that was cut short renders the partial notice: heading, cause, as a status region', () => {
  const html = notice(statusOf({ stop: 'max_tokens' }))
  assert.match(html, /data-testid="partial-result"/)
  assert.match(html, /role="status"/)
  assert.match(text(html), /^This result is partial .*its answer was cut off before it finished.*the result may be incomplete\.$/)
  assert.doesNotMatch(html, /data-testid="trial-stop"/)
})

test('every recorded way a run is cut short renders its own words', () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ stop: 'pause_turn' }, /still working when its turn limit was reached/],
    [{ stop: 'refusal' }, /the model declined part of the request/],
    [{ stop: 'end_turn', cut_short: ['second_pass_no_room'] }, /no room for a second search/],
    [{ stop: 'end_turn', cut_short: ['second_pass_refused'] }, /a second search was refused by the spending limit/],
    [{ stop: 'end_turn', cut_short: ['search_cap_short'] }, /fewer leads than asked for/],
    [{ stop: 'end_turn', cut_short: ['people_pass_no_room'] }, /no room to look up people and contacts/],
    [{ stop: 'end_turn', cut_short: ['people_pass_partial_room'] }, /only some of the leads/],
    [{ stop: 'end_turn', cut_short: ['people_pass_refused'] }, /looking up people and contacts was refused/],
  ]
  for (const [discover, words] of cases) {
    const html = notice(statusOf(discover))
    assert.match(html, /data-testid="partial-result"/, JSON.stringify(discover))
    assert.match(text(html), words, JSON.stringify(discover))
  }
})

test('the states that must show no partial notice render nothing at all', () => {
  assert.equal(notice(statusOf({ stop: 'end_turn' })), '', 'a run that ended on its own')
  assert.equal(notice(statusOf({ stop: 'max_tokens' }, { lead_count: 0 })), '', 'no leads: the zero-result reason describes it instead')
  for (const status of ['pending', 'running', 'enriching', 'failed', 'cancelled']) assert.equal(notice({ ...statusOf({ stop: 'max_tokens' }), status }), '', status)
  for (const junk of [null, undefined, {}, 'done', { status: 'done' }]) assert.equal(notice(junk), '')
  assert.equal(renderToStaticMarkup(h(ScanDoneNotice, { notice: null })), '')
})

test("a free scan's spending stop renders under its own test id, in its recorded words", () => {
  const html = notice({ status: 'done', error: 'trial_budget_reached', lead_count: 2, outcome: { kind: 'stopped', label: 'Stopped early: this free scan reached its spending limit.', detail: 'They are in your review list.' } })
  assert.match(html, /data-testid="trial-stop"/)
  assert.equal(text(html), 'Stopped early: this free scan reached its spending limit. They are in your review list.')
})

test('the line on a card (past scans, Campaigns, a campaign, Home) renders the cause in plain sight, and nothing for an ordinary scan', () => {
  const cut = { ...job, ...outcomeInputs({ discover: { stop: 'max_tokens' } }, rows, 'done') }
  const html = renderToStaticMarkup(h(PartialMark, { cause: runStatusOf(cut as never).partial }))
  assert.match(html, /data-testid="partial-mark"/)
  assert.match(text(html), /^Partial result\. .*cut off before it finished.*may be incomplete\.$/)
  assert.doesNotMatch(html, /title=|aria-hidden|hidden/, 'not a tooltip, not hidden')
  const plain = { ...job, ...outcomeInputs({ discover: { stop: 'end_turn' } }, rows, 'done') }
  assert.equal(renderToStaticMarkup(h(PartialMark, { cause: runStatusOf(plain as never).partial })), '')
  for (const cause of [null, undefined, '']) assert.equal(renderToStaticMarkup(h(PartialMark, { cause })), '')
})

// The refusal notice the app mounts for a refused free search (app/app/trial-refusal-notice.tsx), as first rendered:
// before the account has been read, which is what a server render and the first paint show.
test('the refusal notice renders every refusal reason in its own words, as an alert, never the raw code', () => {
  for (const reason of TRIAL_REFUSALS) {
    const html = renderToStaticMarkup(h(TrialRefusalNotice, { reason, query: 'roofers in Lisbon' }))
    assert.match(html, /data-testid="trial-refusal-notice"/, reason)
    assert.match(html, /role="alert"/, reason)
    assert.ok(text(html).includes(TRIAL_REFUSAL_COPY[reason].text), `${reason}: ${text(html)}`)
    assert.ok(!text(html).includes(reason), `${reason}: the code itself is not shown`)
  }
})

test('the refusal a person on a shared mailbox met (domain_used) renders its sentence; an unknown reason still renders words', () => {
  const html = renderToStaticMarkup(h(TrialRefusalNotice, { reason: 'domain_used', query: 'q' }))
  assert.match(text(html), /Another account with your email domain already used the free searches\./)
  const unknown = renderToStaticMarkup(h(TrialRefusalNotice, { reason: 'something_new', query: 'q' }))
  assert.match(unknown, /data-testid="trial-refusal-notice"/)
  assert.ok(text(unknown).length > 10 && !text(unknown).includes('something_new'))
})

test('the refusal that asks for Google renders the Link Google action; the replaced lead sentence is the one shown', () => {
  const html = renderToStaticMarkup(h(TrialRefusalNotice, { reason: 'google_required', query: 'q' }))
  assert.ok(text(html).includes(TRIAL_REFUSAL_COPY.google_required.text))
  const replaced = renderToStaticMarkup(h(TrialRefusalNotice, { reason: 'google_required', query: 'q', text: 'Your one free search without Google is used.' }))
  assert.ok(text(replaced).includes('Your one free search without Google is used.'))
  assert.ok(!text(replaced).includes(TRIAL_REFUSAL_COPY.google_required.text))
})
