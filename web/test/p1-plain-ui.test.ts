import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const leads = read('../app/app/leads/leads-client.tsx')
const facts = read('../app/app/leads/lead-facts.tsx')
const failed = read('../app/app/leads/failed-search.tsx')
const retry = read('../app/app/leads/retry-search.tsx')
const warm = read('../app/app/leads/warm-path.tsx')
const research = read('../app/app/leads/play-research.tsx')
const qualify = read('../app/app/leads/qualify-preview.tsx')
const enrich = read('../lib/enrich/index.ts')
const home = read('../app/page.tsx')
const nav = read('../app/app/nav.tsx')

// Independent black-box model for the P1 customer-facing UI batch:
// detail panels expose useful facts, never internal records; failed searches offer one
// same-search retry without cost copy; navigation actions resolve to real app routes.
test('lead details hide internal research records and raw JSON', () => {
  assert.match(facts, /Object\.hasOwn\(LABELS, fact\.kind\)/)
  assert.match(facts, /\^\[\{\[]/)
  for (const raw of ['buying_need_unproven', 'recovery:blocked_by_site', 'scan:need']) {
    assert.doesNotMatch(facts, new RegExp(`["']${raw.replace(':', '\\:')}["']\\s*:`), `${raw} is not an allowed customer fact`)
  }
})

test('lead details use customer words instead of internal sales jargon', () => {
  for (const text of ['Quarantine (wrong company or contacts)', 'Warm paths', 'Settings for this play', 'Read your profile and play', 'Research saved to this play', 'Play context when saved']) {
    assert.doesNotMatch(leads + warm + research, new RegExp(text), `${text} is removed from lead details`)
  }
  assert.match(leads, /Set aside \(wrong company or contact\)/)
  assert.match(warm, /People you know/)
  assert.match(research, /Research saved to this search/)
  assert.doesNotMatch(qualify, /\bbilled\b/i)
  assert.doesNotMatch(enrich.match(/export function heldCostText[\s\S]*?\n\}/)?.[0] ?? '', /\bbilled\b/i)
})

test('Why we picked them is one plain reason line with its source and date; old diagnostic details stay hidden', () => {
  assert.match(leads, /data-testid="why-picked-reason"/)
  assert.match(leads, /source: <a[\s\S]*date: \{picked\.date\}/)
  assert.match(leads, /<div className="mt-2 hidden" aria-hidden="true">/)
  const plain = leads.match(/data-testid="why-picked-reason"[\s\S]*?<\/p>/)?.[0] ?? ''
  assert.doesNotMatch(plain, /scoreLabel|OpportunityCardView|WarmPath|LeadFacts|priority|fit|intent|action/i)
})

test('a failed search is a plain red error with one working same-search Try again and no billing copy', () => {
  assert.match(failed, /role="alert"/)
  assert.match(failed, /border-red-300 bg-red-50/)
  assert.match(failed, /Try again runs the same search/)
  assert.match(retry, /label='Try again'/)
  assert.doesNotMatch(failed, /billing|billed|charge|cost|allowance|FAILED_NO_CHARGE/i)
  assert.match(retry, /fetch\('\/api\/scan\/retry'/)
  assert.match(retry, /body:JSON\.stringify\(\{job_id:jobId, revised_query:revision\}\)/)
  assert.match(retry, /Idempotency-Key/)
})

test('signed-in homepage and main menu expose live destinations', () => {
  assert.match(home, /Go to app/)
  assert.match(home, /checkSessionWithin/)
  assert.deepEqual([...nav.matchAll(/label: '([^']+)'/g)].map(m => m[1]), ['Search', 'Leads', 'Inbox', 'Settings'])
})
