// GetFoolish/dazl-qa#2 and #6: the small search box Leads keeps where the home page site is not in front of the app
// answers a refused search the way the removed form did: the reason in words and the control that goes with it (Link
// Google, or the "Tell me when plans open" box), never a bare "did not start".
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startRefusal, STARTABLE_CODES } from '../lib/scan/start-refusal.ts'
import { offersPlanInterest, NO_PLAN_YET } from '../lib/plan-interest-copy.ts'
import { NO_KEY_SCAN_REFUSED, quotaUsedUp, trialExhaustedCopy } from '../lib/trial-copy.ts'

const GENERIC = 'The search did not start. Try again.'

test('trial_unavailable is shown by the refusal notice, with its reason (Link Google, password, or the plans box)', () => {
  for (const reason of ['google_required', 'domain_used', 'attempts_cap', 'account_total_cap', null])
    assert.deepEqual(startRefusal(402, { error: 'trial_unavailable', reason }, false), { notice: 'trial', reason })
})

test('trial_exhausted says the free searches are used up; the account cap offers the plans box while no plan is sold', () => {
  const cap = startRefusal(402, { error: 'trial_exhausted', reason: 'account_cap' }, false)
  assert.ok(cap.notice === 'text' && cap.text === trialExhaustedCopy('account_cap', false) && cap.reason === 'account_cap')
  assert.ok(cap.notice === 'text' && cap.text.includes(NO_PLAN_YET) && offersPlanInterest(cap.text, false))
  const sold = startRefusal(402, { error: 'trial_exhausted', reason: 'account_cap' }, true)
  assert.ok(sold.notice === 'text' && !offersPlanInterest(sold.text, true) && sold.text !== GENERIC)
  const other = startRefusal(402, { error: 'trial_exhausted' }, false)
  assert.ok(other.notice === 'text' && other.text === trialExhaustedCopy(undefined, false) && other.reason === null && other.action !== null)
})

const sayOf = (r: ReturnType<typeof startRefusal>) => r.notice === 'text' ? r.text : ''
test('quota_exceeded, no_api_key and over_budget each say their own reason', () => {
  assert.equal(sayOf(startRefusal(402, { error: 'quota_exceeded' }, false)), quotaUsedUp(false))
  assert.equal(sayOf(startRefusal(402, { error: 'quota_exceeded' }, true)), quotaUsedUp(true))
  assert.equal(sayOf(startRefusal(402, { error: 'no_api_key' }, false)), NO_KEY_SCAN_REFUSED)
  assert.equal(sayOf(startRefusal(402, { error: 'over_budget', message: 'This search is estimated above the limit.', change: 'Narrow the request.' }, false)), 'This search is estimated above the limit. Narrow the request.')
  const bare = sayOf(startRefusal(402, { error: 'over_budget' }, false))
  assert.ok(bare !== GENERIC && /cost|limit/.test(bare))
})

test('a route sentence is shown as written, a rate limit says to wait, and an unknown code still carries a next step', () => {
  assert.equal(sayOf(startRefusal(400, { error: 'Say what you sell in a few words.' }, false)), 'Say what you sell in a few words.')
  assert.match(sayOf(startRefusal(429, { error: 'rate_limited' }, false)), /Try again in a little while/)
  for (const j of [{ error: 'something_new' }, {}, { error: 7 }]) {
    const r = startRefusal(500, j, false)
    assert.ok(r.notice === 'text' && r.text === GENERIC && r.action?.label === 'Change the search' && 'focus' in r.action)
  }
})

// Every code POST /api/scan (and the two helpers that answer for it) can return. A code added to the route without a row
// here fails this test: no refusal may reach the page as a bare "did not start".
const ROUTE_CODES = () => {
  const codes = new Set<string>()
  for (const f of ['../app/api/scan/route.ts', '../lib/scan/estimate-request.ts', '../lib/scan/carry-exclusions.ts'])
    for (const m of readFileSync(new URL(f, import.meta.url), 'utf8').matchAll(/error: '([a-z0-9_]+)'/g)) codes.add(m[1])
  return [...codes].sort()
}
test('every code the scan route returns has its own sentence and one usable next step', () => {
  const codes = ROUTE_CODES()
  for (const must of ['offer_conflict', 'budget_unknown', 'profile_lossy', 'scan_active', 'spend_config_invalid', 'estimate_changed', 'website_review_stale']) assert.ok(codes.includes(must), `${must} read from the route`)
  assert.deepEqual(codes.filter(c => !STARTABLE_CODES.includes(c)), [], 'a code the route returns has no row in lib/scan/start-refusal.ts')
  for (const code of codes) for (const billing of [false, true]) {
    const r = startRefusal(409, { error: code }, billing)
    if (r.notice === 'trial') { assert.equal(code, 'trial_unavailable'); continue }
    assert.ok(r.text.length > 30 && r.text !== GENERIC && !r.text.includes(code) && !/_/.test(r.text), `${code}: ${r.text}`)
    assert.ok(!/^(Try again\.?|The search did not start\. Try again\.)$/.test(r.text), code)
    const control = r.action !== null || offersPlanInterest(r.text, billing)
    assert.ok(control, `${code} has no next step`)
    if (r.action) {
      assert.ok(r.action.label.length > 5 && !/^try again/i.test(r.action.label), `${code}: ${r.action.label}`)
      if ('href' in r.action) assert.match(r.action.href, /^\/app\/(leads|business|settings)(#[a-z-]+)?$/, code)
      else assert.ok(['offer', 'query'].includes(r.action.focus), code)
    }
  }
})

test('where each conflict is fixed', () => {
  const act = (code: string, extra: object = {}) => { const r = startRefusal(409, { error: code, ...extra }, false); return r.notice === 'text' ? r.action : null }
  assert.deepEqual(act('offer_conflict', { stated: null, saved: '', incomplete: true }), { label: 'Say what you sell', focus: 'offer' })
  assert.deepEqual(act('profile_lossy'), { label: 'Open your business profile', href: '/app/business' })
  assert.deepEqual(act('budget_unknown'), { label: 'Change the search', focus: 'query' })
  assert.deepEqual(act('scan_active'), { label: 'See the running search', href: '/app/leads' })
  assert.equal(sayOf(startRefusal(503, { error: 'budget_unknown', message: 'The spend limit could not be read.' }, false)), 'The spend limit could not be read.')
  assert.match(sayOf(startRefusal(400, { error: 'invalid_budget', detail: 'max_usd must be a number' }, false)), /^The spend limit was not accepted: max_usd must be a number/)
})

test('the box mounts the same refusal notice and plans box as the rest of the app, outside its own form', () => {
  const box = readFileSync(new URL('../app/app/leads/app-search-start.tsx', import.meta.url), 'utf8')
  assert.match(box, /startRefusal\(r\.status, j, billing\)/)
  assert.match(box, /<TrialRefusalNotice reason=\{refused\.reason\} billing=\{billing\} planInterest=\{planInterest\} onPlanInterest=\{onPlanInterest\} \/>/)
  assert.match(box, /<PlanInterestBox show=\{offersPlanInterest\(refused\.text, billing\)\} state=\{planInterest\} reason=\{refused\.reason\} onChange=\{onPlanInterest\} \/>/)
  // the notice's password step is a form of its own: it is a sibling of the search form, never inside it
  assert.ok(box.indexOf('</form>') < box.indexOf('<TrialRefusalNotice'), 'the refusal is rendered after the search form closes')
  assert.equal(box.match(/<form\b/g)?.length, 1)
  assert.match(readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8'), /<AppSearchStart billing=\{billing\} planInterest=\{planInterest\} onPlanInterest=\{setPlanInterest\} \/>/)
})
