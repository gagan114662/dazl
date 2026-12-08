// GetFoolish/dazl-qa#2, owner decision 2026-12-08: "No dead end at launch. Give refused users a 'Tell me when plans
// open' box that saves their email." The words (lib/plan-interest-copy.ts), which refusals offer the box, and that every
// screen that words such a refusal mounts the one box component with the page's own usage read.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as copy from '../lib/trial-copy.ts'
import * as box from '../lib/plan-interest-copy.ts'
import { runNowMessage } from '../lib/play-new-view.ts'
import { SUPPORT_EMAIL } from '../lib/site.ts'

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const DEAD_END = /no other way to run a search/i
const block = (o: Partial<copy.TrialBlock>): copy.TrialBlock => ({ funded: false, remaining: 0, cap: 3, blocked: null, ...o })
const FINAL_BLOCKS = ['account_cap', 'attempts_cap', 'account_total_cap', 'domain_used']
const OTHER_BLOCKS = [null, 'not_configured', 'ip_throttle', 'global_daily_cap', 'google_required', 'something_new']

test('the words of the box', () => {
  assert.equal(box.PLAN_INTEREST_HEADING, 'Tell me when plans open')
  assert.equal(box.planInterestLine('ana@example.test'), 'We will email ana@example.test once when paid plans open. Nothing else.')
  assert.equal(box.planInterestLine(null), "We will email your account's address once when paid plans open. Nothing else.")
  assert.equal(box.planInterestConfirmed('ana@example.test'), 'We will email you at ana@example.test when plans open.')
  assert.equal(box.PLAN_INTEREST_WITHDRAW, "Don't email me")
})

test('a press that did not work says what is true for that answer, not "try again" for all of them', () => {
  assert.equal(box.planInterestFailure(401), 'You are signed out. Sign in again, then press this.')
  assert.equal(box.planInterestFailure(409), 'Paid plans are open now, so there is nothing to wait for: see your plan in Settings.')
  assert.equal(box.planInterestFailure(429), 'Too many tries. Wait a moment, then try again.')
  for (const s of [0, 400, 500, 503]) assert.equal(box.planInterestFailure(s), 'Could not save that. Try again.')
})

test('billing off: a final refusal no longer ends at "no other way"; it says no plan can be bought yet and to leave an email', () => {
  const OFF = `No paid plan can be bought yet: leave your email and we will tell you when one can. Questions: ${SUPPORT_EMAIL}.`
  assert.equal(copy.noOtherWay(false), OFF)
  assert.equal(copy.noOtherWay(), OFF)
  assert.ok(OFF.includes(box.NO_PLAN_YET))
  const shown = [
    ...['domain_used', 'attempts_cap', 'account_total_cap'].map(r => copy.trialRefusedCopy(r, false)),
    ...FINAL_BLOCKS.map(b => copy.trialCopy(block({ blocked: b }), false).text),
    copy.trialExhaustedCopy('account_cap', false),
    runNowMessage(402, { error: 'trial_used' }, 'UTC', false).text,
    runNowMessage(402, { error: 'trial_domain_used' }, 'UTC', false).text,
  ]
  for (const s of shown) {
    assert.doesNotMatch(s, DEAD_END, s)
    assert.ok(s.endsWith(OFF), s)
    assert.equal(box.offersPlanInterest(s, false), true, s)
  }
})

test('billing on: the sentence about Pro stays and the box is never offered', () => {
  for (const s of [...FINAL_BLOCKS.map(b => copy.trialCopy(block({ blocked: b }), true).text), copy.trialRefusedCopy('attempts_cap', true), copy.trialExhaustedCopy('account_cap', true), runNowMessage(402, { error: 'trial_used' }, 'UTC', true).text]) {
    assert.equal(box.offersPlanInterest(s, true), false, s)
    assert.doesNotMatch(s, /leave your email/, s)
  }
  // even the billing-off words are not offered a box once billing is on (a usage read that arrived late)
  assert.equal(box.offersPlanInterest(copy.trialRefusedCopy('attempts_cap', false), true), false)
  // the plans link that exists with billing on is untouched: Settings > Plan offers the upgrade, and the refusal points there
  assert.equal(copy.trialCopy(block({ blocked: 'attempts_cap' }), true).next.href, '/app/settings#plan')
  assert.match(src('app/app/settings/plan-panel.tsx'), /billingAvailable \? <button onClick=\{\(\) => go\('\/api\/billing\/checkout'\)\} className="btn-primary">Upgrade to Pro<\/button>/)
})

test('a refusal that resets or has its own step never offers the box', () => {
  for (const billing of [false, true]) {
    for (const b of OTHER_BLOCKS) assert.equal(box.offersPlanInterest(copy.trialCopy(block({ blocked: b, funded: b === null, remaining: b === null ? 1 : 0 }), billing).text, billing), false, String(b))
    for (const r of ['google_required', 'global_daily_cap', 'not_configured', 'ip_throttle', 'something_new', undefined]) assert.equal(box.offersPlanInterest(copy.trialRefusedCopy(r, billing), billing), false, String(r))
    for (const e of ['paused', 'no_api_key', 'trial_google_required', 'trial_busy', 'daily_cap', 'quota_exceeded', 'too_soon']) assert.equal(box.offersPlanInterest(runNowMessage(402, { error: e }, 'UTC', billing).text, billing), false, e)
    assert.equal(box.offersPlanInterest(copy.quotaUsedUp(billing), billing), false)
    assert.equal(box.offersPlanInterest(copy.NO_KEY_SCAN_REFUSED, billing), false)
  }
})

test('the reason stored with a sign-up is one of a fixed list, whatever the browser sends', () => {
  for (const r of ['account_cap', 'attempts_cap', 'account_total_cap', 'domain_used', 'trial_used']) assert.equal(box.planInterestReason(r), r)
  for (const r of [undefined, null, 7, '', 'constructor', 'toString', '__proto__', 'x'.repeat(500), "a'; DROP TABLE users", 'google_required']) assert.equal(box.planInterestReason(r), 'other', String(r))
})

test("the page's own usage read carries the state: no second request", () => {
  assert.deepEqual(box.planInterestState({ plan_interest: true, plan_interest_email: 'ana@example.test' }), { registered: true, email: 'ana@example.test' })
  assert.deepEqual(box.planInterestState({ plan_interest: false, plan_interest_email: 'ana@example.test' }), { registered: false, email: 'ana@example.test' })
  for (const u of [null, undefined, {}, { plan_interest: true }, { plan_interest: 'yes', plan_interest_email: 'a@b.test' }, { plan_interest_email: 7, plan_interest: false }]) assert.equal(box.planInterestState(u), null)
  assert.match(src('app/api/usage/route.ts'), /plan_interest: interest !== null, plan_interest_email: user\.email,/)
})

test('every screen that words a final refusal mounts the one box, with the state from its own usage read', () => {
  const mounts = (s: string) => s.match(/<PlanInterestBox /g)?.length ?? 0
  const notice = src('app/app/trial-refusal-notice.tsx')
  assert.match(notice, /<PlanInterestBox show=\{offersPlanInterest\(n\.text, billing\)\} state=\{planInterest\} reason={reason} onChange={onPlanInterest} \/>/, 'Leads, the estimate and first run: the refusal notice')
  // every mount of the notice hands it the state
  for (const f of ['app/app/first-run.tsx', 'app/app/leads/leads-client.tsx', 'app/app/leads/estimate-confirm.tsx']) {
    const s = src(f)
    assert.equal(s.match(/<TrialRefusalNotice [^>]*planInterest=\{planInterest\}[^>]*onPlanInterest=\{[^}]+\}/g)?.length, s.match(/<TrialRefusalNotice /g)?.length, f)
  }
  const first = src('app/app/first-run.tsx')
  assert.equal(mounts(first), 4, 'first run: under each of the three error lines and under the allowance heading')
  assert.equal(first.match(/<PlanInterestBox show=\{offersPlanInterest\(error, billing\)\} state=\{planInterest\} reason=\{refusedReason\}/g)?.length, 3)
  // the reason stored is the one the server gave for this refusal, never a guess
  assert.match(first, /setRefusedReason\(j\.reason \?\? null\)/)
  assert.doesNotMatch(first, /reason="account_cap"/)
  assert.match(first, /<PlanInterestBox show=\{!!usage\?\.trial && trialLeft === 0 && !hasKey && offersPlanInterest\(trialSummary\(usage\.trial, billing\)\.text, billing\)\}/)
  const leads = src('app/app/leads/leads-client.tsx')
  assert.match(leads, /<PlanInterestBox show=\{offersPlanInterest\(error, billing\)\} state=\{planInterest\} reason=\{refusedReason\}/, 'Leads: under the error line')
  assert.match(leads, /setRefusedReason\(j\.reason \?\? null\)/)
  assert.doesNotMatch(leads, /reason="account_cap"/)
  assert.match(leads, /setPlanInterest\(planInterestState\(j\)\)/)
  const plays = src('app/app/plays/plays-client.tsx')
  assert.equal(mounts(plays), 2, 'Plays: under the allowance line and under a Find leads now answer')
  assert.match(plays, /<PlanInterestBox show=\{!!trial && offersPlanInterest\(trialSummary\(trial, billing\)\.text, billing\)\}/)
  assert.match(plays, /<PlanInterestBox show=\{offersPlanInterest\(answer\.text, billing\)\}/)
  assert.match(plays, /setPlanInterest\(planInterestState\(usage\)\)/)
  assert.match(src('app/app/settings/plan-panel.tsx'), /<PlanInterestBox show=\{offersPlanInterest\(t\.text, billingAvailable\)\} state=\{planInterestState\(u\)\}/, 'Settings > Plan')
  // the box itself: one POST, no field, nothing typed
  const b = src('app/app/plan-interest-box.tsx')
  assert.match(b, /fetch\('\/api\/plan-interest', \{ method: 'POST', headers: \{ 'content-type': 'application\/json' \}, body: JSON\.stringify\(\{ reason: planInterestReason\(reason\) \}\) \}\)/)
  assert.doesNotMatch(b, /<input|<textarea|<select/)
  // the way to withdraw, and an answer that is not OK says what that answer means
  assert.match(b, /fetch\('\/api\/plan-interest', \{ method: 'DELETE', headers: \{ 'content-type': 'application\/json' \}, body: '\{\}' \}\)/)
  assert.match(b, /planInterestFailure\(r\?\.status \?\? 0\)/)
})
