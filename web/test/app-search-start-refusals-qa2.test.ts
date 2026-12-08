// GetFoolish/dazl-qa#2 and #6: the small search box Leads keeps where the home page site is not in front of the app
// answers a refused search the way the removed form did: the reason in words and the control that goes with it (Link
// Google, or the "Tell me when plans open" box), never a bare "did not start".
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startRefusal } from '../lib/scan/start-refusal.ts'
import { offersPlanInterest, NO_PLAN_YET } from '../lib/plan-interest-copy.ts'
import { NO_KEY_SCAN_REFUSED, quotaUsedUp, trialExhaustedCopy } from '../lib/trial-copy.ts'

const GENERIC = 'The search did not start. Try again.'

test('trial_unavailable is shown by the refusal notice, with its reason (Link Google, password, or the plans box)', () => {
  for (const reason of ['google_required', 'domain_used', 'attempts_cap', 'account_total_cap', null])
    assert.deepEqual(startRefusal(402, { error: 'trial_unavailable', reason }, false), { notice: 'trial', reason })
})

test('trial_exhausted says the free searches are used up; the account cap offers the plans box while no plan is sold', () => {
  const cap = startRefusal(402, { error: 'trial_exhausted', reason: 'account_cap' }, false)
  assert.deepEqual(cap, { notice: 'text', text: trialExhaustedCopy('account_cap', false), reason: 'account_cap' })
  assert.ok(cap.notice === 'text' && cap.text.includes(NO_PLAN_YET) && offersPlanInterest(cap.text, false))
  const sold = startRefusal(402, { error: 'trial_exhausted', reason: 'account_cap' }, true)
  assert.ok(sold.notice === 'text' && !offersPlanInterest(sold.text, true) && sold.text !== GENERIC)
  const other = startRefusal(402, { error: 'trial_exhausted' }, false)
  assert.deepEqual(other, { notice: 'text', text: trialExhaustedCopy(undefined, false), reason: null })
})

test('quota_exceeded, no_api_key and over_budget each say their own reason', () => {
  assert.deepEqual(startRefusal(402, { error: 'quota_exceeded' }, false), { notice: 'text', text: quotaUsedUp(false), reason: null })
  assert.deepEqual(startRefusal(402, { error: 'quota_exceeded' }, true), { notice: 'text', text: quotaUsedUp(true), reason: null })
  assert.deepEqual(startRefusal(402, { error: 'no_api_key' }, false), { notice: 'text', text: NO_KEY_SCAN_REFUSED, reason: null })
  const over = startRefusal(402, { error: 'over_budget', message: 'This search is estimated above the limit.', change: 'Narrow the request.' }, false)
  assert.deepEqual(over, { notice: 'text', text: 'This search is estimated above the limit. Narrow the request.', reason: null })
  const bare = startRefusal(402, { error: 'over_budget' }, false)
  assert.ok(bare.notice === 'text' && bare.text !== GENERIC && /cost|limit/.test(bare.text))
})

test('a route sentence is shown as written, a rate limit says to wait, a bare code never reaches the page', () => {
  assert.equal((startRefusal(400, { error: 'Say what you sell in a few words.' }, false) as { text: string }).text, 'Say what you sell in a few words.')
  assert.match((startRefusal(429, { error: 'rate_limited' }, false) as { text: string }).text, /Try again in a little while/)
  for (const j of [{ error: 'something_new' }, {}, { error: 7 }]) assert.equal((startRefusal(500, j, false) as { text: string }).text, GENERIC)
})

test('the box mounts the same refusal notice and plans box as the rest of the app', () => {
  const box = readFileSync(new URL('../app/app/leads/app-search-start.tsx', import.meta.url), 'utf8')
  assert.match(box, /startRefusal\(r\.status, j, billing\)/)
  assert.match(box, /<TrialRefusalNotice reason=\{refused\.reason\} billing=\{billing\} planInterest=\{planInterest\} onPlanInterest=\{onPlanInterest\} \/>/)
  assert.match(box, /<PlanInterestBox show=\{offersPlanInterest\(refused\.text, billing\)\} state=\{planInterest\} reason=\{refused\.reason\} onChange=\{onPlanInterest\} \/>/)
  assert.match(readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8'), /<AppSearchStart billing=\{billing\} planInterest=\{planInterest\} onPlanInterest=\{setPlanInterest\} \/>/)
})
