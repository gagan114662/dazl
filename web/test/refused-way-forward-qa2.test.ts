// GetFoolish/dazl-qa#2: a refused person is never sent to something that cannot be done. During the beta no plan can be
// bought (lib/beta.ts: BILLING_AVAILABLE is off, POST /api/billing/checkout answers 403) and no AI key can be saved
// (PUT /api/settings/llm-key answers 410), so no refusal may say "choose a plan", "upgrade", "see plans" or "add your AI
// key". A refusal that waiting or linking Google cannot change says so plainly and gives the published support address.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as copy from '../lib/trial-copy.ts'
import { SUPPORT_EMAIL } from '../lib/site.ts'
import { billingAvailable } from '../lib/beta.ts'
import { savedPlays } from '../lib/saved-plays.ts'

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const CANNOT_BE_DONE = /choose a plan|upgrade|see plans|\bAI key\b|own (?:Anthropic |AI |API )?key|search provider key/i
const LINE = (copy as { NO_OTHER_WAY_YET?: string }).NO_OTHER_WAY_YET ?? ''
const block = (o: Partial<copy.TrialBlock>): copy.TrialBlock => ({ funded: false, remaining: 0, cap: 3, blocked: null, ...o })

test('qa#2: the facts this copy rests on - no plan can be bought and no key can be saved by default', () => {
  assert.equal(billingAvailable({}), false, 'the paid upgrade is off unless the operator switches it on')
  assert.match(src('app/api/billing/checkout/route.ts'), /if \(!billingAvailable\(\)\) return NextResponse\.json\(\{ error: BILLING_BETA_TEXT, code: 'billing_unavailable' \}, \{ status: 403 \}\)/)
  assert.match(src('app/api/settings/llm-key/route.ts'), /Saving AI keys is no longer supported\.' \}, \{ status: 410 \}/)
})

test('qa#2: the one sentence for "nothing more can be done yet" is plain and carries the published support address', () => {
  assert.equal(LINE, `There is no other way to run a search yet: dazl is free during the beta and no paid plan is on sale. Questions: ${SUPPORT_EMAIL}.`)
  assert.doesNotMatch(LINE, CANNOT_BE_DONE)
})

test('qa#2: a refusal nothing can change (used up, spending allowance, email domain) says so; one that passes does not', () => {
  for (const r of ['domain_used', 'attempts_cap', 'account_total_cap'] as const) {
    assert.ok(copy.TRIAL_REFUSAL_COPY[r].text.endsWith(` ${LINE}`), r)
    assert.equal(copy.trialRefusedCopy(r), copy.TRIAL_REFUSAL_COPY[r].text)
    assert.equal(copy.trialRefusalNotice(r, '/app/leads', null).text, copy.TRIAL_REFUSAL_COPY[r].text)
  }
  for (const r of ['google_required', 'global_daily_cap', 'not_configured'] as const) {
    assert.ok(!copy.TRIAL_REFUSAL_COPY[r].text.includes(LINE), `${r} has its own way forward or passes by itself`)
  }
  for (const b of ['account_cap', 'attempts_cap', 'account_total_cap', 'domain_used']) {
    assert.ok(copy.trialCopy(block({ blocked: b })).text.endsWith(` ${LINE}`), `Settings > Plan, Plays and the estimate: ${b}`)
  }
  for (const b of [null, 'not_configured', 'ip_throttle', 'global_daily_cap', 'google_required']) {
    assert.ok(!copy.trialCopy(block({ blocked: b, funded: b === null, remaining: b === null ? 1 : 0 })).text.includes(LINE), String(b))
  }
})

test('qa#2: no refusal, in any state, tells the person to do something that cannot be done', () => {
  for (const r of Object.keys(copy.TRIAL_REFUSAL_COPY)) assert.doesNotMatch(copy.trialRefusedCopy(r), CANNOT_BE_DONE, r)
  for (const b of [null, 'not_configured', 'account_cap', 'attempts_cap', 'account_total_cap', 'ip_throttle', 'global_daily_cap', 'google_required', 'domain_used', 'something_new']) {
    const c = copy.trialCopy(block({ blocked: b }))
    assert.doesNotMatch(`${c.text} ${c.next.label}`, CANNOT_BE_DONE, String(b))
  }
  // a site where free searches are not offered: the sign-up line no longer promises a key form that was removed
  assert.doesNotMatch(copy.signUpPlanLine(false), CANNOT_BE_DONE)
  assert.match(copy.signUpPlanLine(false), /Free searches aren't available on this site right now\.$/)
})

test('qa#2: the Leads page and the first-run screen word a refused search without plans, upgrades or keys', () => {
  const leads = src('app/app/leads/leads-client.tsx')
  assert.doesNotMatch(leads, /Choose a plan in Settings|Upgrade in Settings|>See plans</)
  assert.match(leads, /j\.error === 'trial_exhausted' \? `\$\{FREE_SEARCHES_USED_UP\} \$\{NO_OTHER_WAY_YET\}`/)
  assert.match(leads, /j\.error === 'quota_exceeded' \? QUOTA_USED_UP/)
  assert.equal((copy as { QUOTA_USED_UP?: string }).QUOTA_USED_UP, "You have used this month's scans. The count starts again when next month begins.")
  assert.equal((copy as { PRO_NOT_ON_SALE?: string }).PRO_NOT_ON_SALE, 'Pro is not on sale during the beta.')
  assert.equal(leads.match(/\$\{PRO_NOT_ON_SALE\}|\{PRO_NOT_ON_SALE\}/g)?.length, 3, 'bulk import, commenter import and the sources note')
  const first = src('app/app/first-run.tsx')
  assert.match(first, /j\.error === 'trial_exhausted' \? `\$\{FREE_SEARCHES_USED_UP\} \$\{NO_OTHER_WAY_YET\}` : ''/)
})

test('qa#2: a play paused because the free searches ran out is not told to add an AI key', () => {
  const [p] = savedPlays([{ id: 'w1', query: 'dentists hiring', interval_hours: 24, active: false, paused_reason: 'trial_used', last_run_at: null, next_run_at: null, last_job_id: null, last_new: null } as never], [], [])
  assert.match(p.status.label, /^Paused: your free searches are used up/)
  assert.doesNotMatch(p.status.label, CANNOT_BE_DONE)
})
