import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { plainRun, SEARCH_PROBLEM } from '../lib/plain-problem.ts'
import { runStatus } from '../lib/run-status.ts'
import { scanOutcome, type ScanRecord } from '../lib/scan/scan-outcome.ts'
import { journey } from '../lib/journey.ts'

const read = (p: string) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const leads = read('app/app/leads/leads-client.tsx')

test('no cost line is rendered to users on leads or searches pages', () => {
  for (const f of ['app/app/leads/leads-client.tsx', 'app/app/campaigns/campaigns-client.tsx', 'app/app/campaigns/[id]/campaign-view.tsx', 'app/app/journey.tsx']) {
    const s = read(f)
    assert.doesNotMatch(s, /data-testid="scan-cost/, f)
    assert.doesNotMatch(s, /Estimated \$|Final cost|Actual cost|Model cost per lead/, f)
  }
})

test('one count on the main leads view: leads ready to contact', () => {
  assert.match(leads, /data-testid="lead-total"[^>]*>\{readyToContact\} \{readyToContact === 1 \? 'lead' : 'leads'\} ready to contact</)
  assert.match(leads, /data-testid="leads-overall-total"/)
  assert.match(leads, /ready to contact/)
  assert.doesNotMatch(leads, /leads-overall-row-total|lead rows? found|ready of \{ready\.judged\}|companies'\} checked/)
  assert.doesNotMatch(leads, /research prospect\{/)
  // the tabs keep their names and lose their numbers
  assert.doesNotMatch(leads, /\{count\[t\] \?\? '\?'\}/)
})

test('jargon is replaced with plain words', () => {
  const badge = read('app/app/leads/lead-heat-badge.tsx'), checked = read('app/app/leads/checked/checked-client.tsx')
  assert.match(badge, /Ready to contact/)
  assert.doesNotMatch(badge, />\{heat\}/)
  assert.match(checked, /Ready to contact/)
  assert.doesNotMatch(leads, /Proof undated|proof undated|counted as READY/)
  assert.match(leads, /Date not shown on source/)
})

test('a failed or stopped search reads as one plain problem with a rerun', () => {
  for (const error of ['source_error', 'key_rejected', 'provider_rate_limited', 'accounting_failed']) {
    const run = plainRun(runStatus(scanOutcome({ id: 'a'.repeat(24), status: 'failed', error } as ScanRecord), 0))
    assert.equal(run.label, SEARCH_PROBLEM, error)
    assert.equal(run.detail, null)
    assert.deepEqual(run.next, { text: 'Try again', href: '/app/leads', rerun: true })
    assert.doesNotMatch(JSON.stringify(run), /provider|source had an error|refused|budget|charged/i)
  }
  assert.equal(SEARCH_PROBLEM, 'This search hit a problem. Try again')
  // results are untouched
  const ok = runStatus(scanOutcome({ id: 'b'.repeat(24), status: 'done', lead_count: 2, verified: 2, needs_review: 0 } as ScanRecord), 2)
  assert.deepEqual(plainRun(ok), ok)
})

test('Home says the plain problem and offers the same-search rerun', () => {
  const play = { id: 'c'.repeat(24), status: 'failed', error: 'source_error', query: 'q', created_at: 1, lead_count: 0 }
  const j = journey({ profile: { sells: 'bread', website: '', buyer: null }, jobs: [play], leads: null, drafts: null } as never)
  assert.equal(j.stage, 'failed')
  assert.equal(j.line, SEARCH_PROBLEM)
  assert.equal(j.action?.label, 'Try again')
  assert.equal(j.action?.rerun_job, play.id)
  assert.doesNotMatch(read('lib/readiness.ts'), /failed: AI provider refused a request|failed: free-search service trouble/)
})
