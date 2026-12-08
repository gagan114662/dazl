// GetFoolish/dazl-qa#2: a refused person is never sent to something that cannot be done. During the beta no plan can be
// bought (lib/beta.ts: BILLING_AVAILABLE is off, POST /api/billing/checkout answers 403) and no AI key can be saved
// (PUT /api/settings/llm-key answers 410), so no refusal may say "choose a plan", "upgrade", "see plans" or "add your AI
// key". A refusal that waiting or linking Google cannot change says so plainly and gives the published support address;
// a refusal that resets (a daily or network limit) never gets that sentence. With BILLING_AVAILABLE on, nothing says
// "no paid plan is on sale", and nothing promises that Pro adds searches (it does not: see the facts test).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as copy from '../lib/trial-copy.ts'
import { SUPPORT_EMAIL } from '../lib/site.ts'
import { billingAvailable } from '../lib/beta.ts'
import { savedPlays } from '../lib/saved-plays.ts'
import { runNowMessage } from '../lib/play-new-view.ts'

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const CANNOT_BE_DONE = /choose a plan|upgrade|see plans|\bAI key\b|own (?:Anthropic |AI |API )?key|search provider key|add one in settings/i
// Owner decision 2026-12-08 (no dead end at launch): with billing off the sentence no longer says "no other way"; it says no
// plan can be bought yet and asks for the person's email, and the "Tell me when plans open" box follows it
// (test/plan-interest-copy-qa2.test.ts, test/plan-interest-render.test.ts).
const OFF = 'No paid plan can be bought yet: leave your email and we will tell you when one can. Questions: support@dazl.ai.'
// either form of the final sentence: a refusal that resets or has its own step gets neither
const FINAL_SENTENCE = /no other way|No paid plan can be bought/
const ON = 'There is no other way to run a search yet: the Pro plan lifts the monthly scan limit and does not add free searches. Questions: support@dazl.ai.'
const block = (o: Partial<copy.TrialBlock>): copy.TrialBlock => ({ funded: false, remaining: 0, cap: 3, blocked: null, ...o })
const FINAL = ['domain_used', 'attempts_cap', 'account_total_cap'], RESETS = ['google_required', 'global_daily_cap', 'not_configured', 'ip_throttle']

test('qa#2: the facts this copy rests on', () => {
  assert.equal(billingAvailable({}), false, 'the paid upgrade is off unless the operator switches it on')
  assert.match(src('app/api/billing/checkout/route.ts'), /if \(!billingAvailable\(\)\) return NextResponse\.json\(\{ error: BILLING_BETA_TEXT, code: 'billing_unavailable' \}, \{ status: 403 \}\)/)
  assert.match(src('app/api/settings/llm-key/route.ts'), /Saving AI keys is no longer supported\.' \}, \{ status: 410 \}/)
  // Pro does not fund a search: an account with no key of its own is on the free searches whatever its plan, so with
  // billing on, "upgrade" would still be a dead end for a person refused a free search.
  const scan = src('app/api/scan/route.ts')
  assert.match(scan, /if \(!hasKey\(db, user\.tenantId\)\) \{/)
  assert.doesNotMatch(scan.slice(scan.indexOf('if (!hasKey(db, user.tenantId)) {'), scan.indexOf("funded = 'trial'")), /readPlan|plan ===/)
})

test('qa#2: the one sentence for "nothing more can be done yet", with billing off and on', () => {
  assert.equal(copy.noOtherWay(), OFF)
  assert.equal(copy.noOtherWay(false), OFF)
  assert.equal(copy.noOtherWay(true), ON)
  for (const s of [OFF, ON]) { assert.doesNotMatch(s, CANNOT_BE_DONE); assert.ok(s.endsWith(`Questions: ${SUPPORT_EMAIL}.`)) }
  assert.doesNotMatch(ON, /no paid plan|beta is free|leave your email/i, 'with billing on, nothing says no plan is on sale')
  assert.doesNotMatch(OFF, /no other way/i, 'with billing off, the message no longer ends at a dead end')
})

test('qa#2: a refusal nothing can change says there is no other way; one that resets or has a step never does', () => {
  for (const billing of [false, true]) {
    const line = billing ? ON : OFF
    for (const r of FINAL) {
      assert.ok(copy.trialRefusedCopy(r, billing).endsWith(` ${line}`), r)
      assert.equal(copy.trialRefusalNotice(r, '/app/leads', null, billing).text, copy.trialRefusedCopy(r, billing))
    }
    for (const r of [...RESETS, 'something_new', undefined]) {
      assert.doesNotMatch(copy.trialRefusedCopy(r, billing), FINAL_SENTENCE, String(r))
      assert.doesNotMatch(copy.trialRefusalNotice(r, '/app/leads', null, billing).text, FINAL_SENTENCE, String(r))
    }
    for (const b of ['account_cap', 'attempts_cap', 'account_total_cap', 'domain_used']) {
      assert.ok(copy.trialCopy(block({ blocked: b }), billing).text.endsWith(` ${line}`), `Settings > Plan, Plays and the estimate: ${b}`)
      assert.equal(copy.trialSummary(block({ blocked: b }), billing).text, copy.trialCopy(block({ blocked: b }), billing).text)
    }
    for (const b of [null, 'not_configured', 'ip_throttle', 'global_daily_cap', 'google_required', 'something_new']) {
      assert.doesNotMatch(copy.trialCopy(block({ blocked: b, funded: b === null, remaining: b === null ? 1 : 0 }), billing).text, FINAL_SENTENCE, String(b))
    }
  }
})

test('qa#2 review 1: a network limit that resets tomorrow is never told "no other way", on any app surface', () => {
  // the route names the two refusals apart: only the account's own count is "exhausted"
  const scan = src('app/api/scan/route.ts')
  assert.match(scan, /if \(t\.reason === 'account_cap'\) return NextResponse\.json\(\{ error: 'trial_exhausted', reason: 'account_cap', used: t\.used \}, \{ status: 402 \}\)/)
  assert.match(scan, /if \(t\.reason === 'ip_throttle'\) return NextResponse\.json\(\{ error: 'trial_unavailable', reason: 'ip_throttle' \}, \{ status: 402 \}\)/)
  assert.doesNotMatch(scan, /t\.reason === 'account_cap' \|\| t\.reason === 'ip_throttle'/)
  // the words for it: when to try again, and nothing else
  const throttled = 'Too many free searches from your network today. Try again tomorrow.'
  assert.equal(copy.trialRefusedCopy('ip_throttle'), throttled)
  assert.deepEqual(copy.trialRefusalNotice('ip_throttle', '/app/leads', null), { text: throttled, actions: [] })
  // "exhausted" gets the sentence only with the account's own reason; an answer without it (an older server) claims less
  assert.equal(copy.trialExhaustedCopy('account_cap'), `Your free searches are used up. ${OFF}`)
  assert.equal(copy.trialExhaustedCopy('account_cap', true), `Your free searches are used up. ${ON}`)
  for (const r of [undefined, 'ip_throttle', 7]) assert.equal(copy.trialExhaustedCopy(r), 'Your free searches are used up.')
  // Leads and the first-run screen both word it through that one function
  assert.match(src('app/app/leads/leads-client.tsx'), /j\.error === 'trial_exhausted' \? trialExhaustedCopy\(j\.reason, billing\)/)
  assert.match(src('app/app/first-run.tsx'), /j\.error === 'trial_exhausted' \? trialExhaustedCopy\(j\.reason, billing\) : NO_KEY_SCAN_REFUSED/)
})

test('qa#2: no refusal, in any state, with billing off or on, tells the person to do something that cannot be done', () => {
  for (const billing of [false, true]) {
    for (const r of [...Object.keys(copy.TRIAL_REFUSAL_COPY), 'ip_throttle', 'something_new']) assert.doesNotMatch(copy.trialRefusedCopy(r, billing), CANNOT_BE_DONE, r)
    for (const b of [null, 'not_configured', 'account_cap', 'attempts_cap', 'account_total_cap', 'ip_throttle', 'global_daily_cap', 'google_required', 'domain_used', 'something_new']) {
      const c = copy.trialCopy(block({ blocked: b }), billing)
      assert.doesNotMatch(`${c.text} ${c.next.label}`, CANNOT_BE_DONE, String(b))
    }
    // review 2: every answer Find leads now can give
    for (const e of ['paused', 'no_api_key', 'trial_google_required', 'trial_domain_used', 'trial_used', 'trial_busy', 'daily_cap', 'runner_unavailable', 'quota_exceeded', 'scan_active', 'offer_conflict', 'too_soon', 'not_found', 'something_new']) {
      assert.doesNotMatch(runNowMessage(402, { error: e }, 'UTC', billing).text, CANNOT_BE_DONE, e)
    }
  }
  // a site where free searches are not offered: the sign-up line no longer promises a key form that was removed
  assert.doesNotMatch(copy.signUpPlanLine(false), CANNOT_BE_DONE)
  assert.match(copy.signUpPlanLine(false), /Free searches aren't available on this site right now\.$/)
})

test('qa#2 review 2: Find leads now names the real reason and its real way forward', () => {
  assert.equal(runNowMessage(400, { error: 'no_api_key' }).text, "This play can't be run on demand for this workspace right now.")
  assert.equal(runNowMessage(402, { error: 'trial_google_required' }).text, 'Free searches need a Google account. Start a search in Leads and press Link Google there, then run this play (no card).')
  assert.equal(runNowMessage(402, { error: 'trial_domain_used' }).text, `Another account with your email domain already used the free searches. ${OFF}`)
  assert.equal(runNowMessage(402, { error: 'trial_domain_used' }, undefined, true).text, `Another account with your email domain already used the free searches. ${ON}`)
  // the route keeps each admission refusal apart instead of calling them all a missing key
  const now = src('lib/play-now.ts')
  assert.match(now, /a\.reason === 'google_required' \? 'trial_google_required' : a\.reason === 'domain_used' \? 'trial_domain_used' : 'no_api_key'/)
  assert.match(src('app/api/plays/[kind]/[id]/run/route.ts'), /trial_google_required: 402, trial_domain_used: 402/)
  assert.match(src('app/app/plays/plays-client.tsx'), /runNowMessage\(r\?\.status \?\? 0, j, undefined, billing\)/)
})

test('qa#2 review 3: with billing on the Pro-only notes and the monthly limit point at the upgrade that then works; off, they do not', () => {
  assert.equal(copy.quotaUsedUp(), "You have used this month's scans. The count starts again when next month begins.")
  assert.equal(copy.quotaUsedUp(true), "You have used this month's scans. The count starts again when next month begins, or upgrade to Pro in Settings.")
  assert.equal(copy.proNote(), 'Pro is not on sale during the beta.')
  assert.equal(copy.proNote(true), 'Upgrade in Settings.')
  const leads = src('app/app/leads/leads-client.tsx')
  assert.doesNotMatch(leads, /Choose a plan in Settings|'[^']*Upgrade in Settings/)
  assert.match(leads, /j\.error === 'quota_exceeded' \? quotaUsedUp\(billing\)/)
  assert.equal(leads.match(/proNote\(billing\)/g)?.length, 4, 'bulk import, commenter import and the sources note (its words and its link)')
  assert.match(leads, /setBilling\(j\.billing_available === true\)/)
  // review 4: the first-run screen says the monthly limit in the same words
  assert.match(src('app/app/first-run.tsx'), /j\.error === 'quota_exceeded' \? quotaUsedUp\(billing\)/)
  // the switch reaches the browser from the server, and every page that words a refusal reads it
  assert.match(src('app/api/usage/route.ts'), /billing_available: billingAvailable\(\),/)
  assert.match(src('app/app/settings/plan-panel.tsx'), /trialSummary\(u\.trial, billingAvailable\)/)
  assert.match(src('app/app/plays/plays-client.tsx'), /trialSummary\(trial, billing\)/)
  assert.match(src('lib/scan/price-estimate.ts'), /blocked: trialWhy, exempt: trialExempt \}, billingAvailable\(\)\)/)
  assert.equal(src('app/app/first-run.tsx').match(/<TrialRefusalNotice [^>]*billing=\{billing\}/g)?.length, src('app/app/first-run.tsx').match(/<TrialRefusalNotice /g)?.length)
  assert.equal((src('app/app/leads/leads-client.tsx') + src('app/app/leads/estimate-confirm.tsx')).match(/<TrialRefusalNotice [^>]*billing=\{billing\}/g)?.length,
    (src('app/app/leads/leads-client.tsx') + src('app/app/leads/estimate-confirm.tsx')).match(/<TrialRefusalNotice /g)?.length)
  assert.match(src('app/app/trial-refusal-notice.tsx'), /trialRefusalNotice\(reason, here, account, billing\)/)
})

test('qa#2: a paused play is not told to add an AI key, and a missing key is not named as the cause', () => {
  const label = (why: string) => savedPlays([{ id: 'w1', query: 'dentists hiring', interval_hours: 24, active: false, paused_reason: why, last_run_at: null, next_run_at: null, last_job_id: null, last_new: null } as never], [])[0].status.label
  assert.equal(label('trial_used'), 'Paused: your free searches are used up')
  for (const why of ['no_key', 'no_api_key']) assert.equal(label(why), "Paused: it can't run for this workspace right now")
  for (const why of ['trial_used', 'no_key', 'no_api_key', 'quota', 'quota_exceeded']) assert.doesNotMatch(label(why), CANNOT_BE_DONE, why)
})

test('qa#2 review 4: a refusal never ends in silence, a dead end, or an inherited property name', () => {
  // first run: no_api_key used to clear the message and show nothing at all (KeyInline renders nothing since #1703)
  const first = src('app/app/first-run.tsx')
  assert.doesNotMatch(first, /j\.error === 'no_api_key' \|\| j\.error === 'trial_exhausted'\) \{ setNeedKey\(true\); return setError\(j\.error === 'trial_exhausted' \? [^:]+: ''\)/)
  assert.match(first, /j\.error === 'trial_exhausted' \? trialExhaustedCopy\(j\.reason, billing\) : NO_KEY_SCAN_REFUSED/)
  assert.match(src('app/app/leads/leads-client.tsx'), /j\.error === 'no_api_key' \? NO_KEY_SCAN_REFUSED/)
  assert.equal(copy.NO_KEY_SCAN_REFUSED, 'Could not start the scan right now. Try again later.')
  // a used-up free allowance on a play is final: it says there is no other way, as every other surface does
  for (const billing of [false, true]) {
    const used = runNowMessage(402, { error: 'trial_used' }, 'UTC', billing)
    assert.ok(used.text.endsWith(copy.noOtherWay(billing)), used.text)
  }
  // names every object inherits are not refusal reasons
  for (const r of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(copy.trialRefusedCopy(r), copy.trialRefusedCopy('never_heard_of_it'), r)
    assert.equal(typeof copy.trialRefusalNotice(r, '/app', null).text, 'string', r)
    assert.equal(copy.trialRefusalNotice(r, '/app', null).text, copy.trialRefusedCopy('never_heard_of_it'), r)
  }
})
