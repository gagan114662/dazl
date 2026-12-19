import test from 'node:test'
import assert from 'node:assert/strict'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'
import { runStatusOf, historyStatus, campaignStatus } from '../lib/run-status.ts'
import { showsCostLine, FAILED_NO_CHARGE } from '../lib/scan/cost-line.ts'
import { journey } from '../lib/journey.ts'

const failed = { id: 'a'.repeat(24), status: 'failed', error: 'source_error', empty_reason: null } as never

test('"Try again" on a search that failed means run that same search again, wherever it is shown', () => {
  const o = scanOutcome(failed)
  assert.equal(o.kind, 'failed'); assert.equal(o.next?.text, 'Try again')
  assert.equal(o.next?.rerun, true, 'the step says it reruns the search; a bare link to the leads page only reloads it')
  assert.equal(runStatusOf(failed).next?.rerun, true)
  assert.equal(historyStatus(failed, undefined).next?.rerun, true, 'the history card')
  assert.equal((campaignStatus({ next: { label: 'x', href: '/y' } }, failed).next as { rerun?: true }).rerun, true, 'the campaign card')
})

test('a step that asks the person to change something first is a link, never a rerun', () => {
  for (const o of [scanOutcome({ id: 'b'.repeat(24), status: 'done', error: null, empty_reason: null, quality: { candidates: 0, dropped: 0 } } as never), scanOutcome({ id: 'c'.repeat(24), status: 'failed', error: 'trial_budget_reached', empty_reason: null } as never)])
    if (o.next && !/^(Try again|Run the search again)$/.test(o.next.text)) assert.equal(o.next.rerun, undefined, o.next.text)
})

test('a failed search shows no cost, only that it was not charged; a finished one shows its cost line', () => {
  assert.equal(showsCostLine('done', null), true)
  assert.equal(showsCostLine('failed', null), false, 'a failed run is not charged, so there is no cost to show')
  assert.equal(showsCostLine('failed', 'service'), false); assert.equal(showsCostLine('failed', 'own_key'), false); assert.equal(showsCostLine('done', 'request'), false)
  assert.equal(showsCostLine('running', null), false); assert.equal(showsCostLine('pending', null), false); assert.equal(showsCostLine(null, null), false)
  assert.equal(FAILED_NO_CHARGE, 'No charge, this search failed.')
})

test('the home page step for a failed search carries the search to rerun; a finished one carries none', () => {
  const id = 'd'.repeat(24), profile = { sells: 'bread', website: null, buyer: 'offices' }
  const job = (over: object) => ({ id, status: 'failed', error: 'source_error', empty_reason: null, query: 'bakery Oakville', csv_domain: null, test_only: false, created_at: 1, ...over })
  const j = journey({ profile, jobs: [job({})], leads: null, drafts: null } as never)
  assert.equal(j.stage, 'failed'); assert.equal(j.action?.label, 'Try again'); assert.equal(j.action?.rerun_job, id)
  const stopped = journey({ profile, jobs: [job({ error: 'trial_budget_reached' })], leads: null, drafts: null } as never)
  if (stopped.action && stopped.action.label !== 'Try again') assert.equal(stopped.action.rerun_job, undefined)
})

test('#2124 a completed search with a save failure only opens its original results', async () => {
  const { plainRun } = await import('../lib/plain-problem.ts')
  const { interruptedSearch } = await import('../app/app/leads/search-recovery.ts')
  for (const lead_count of [0, 2]) {
    const id = 'd'.repeat(24), href = `/app/leads?job_id=${id}`
    const job = { id, status: 'failed', error: 'discovery_save_failed', query: 'dentists in Oakville', lead_count, created_at: 1, csv_domain: null, test_only: false }
    const outcome = scanOutcome(job)
    assert.equal(outcome.next?.href, href)
    assert.equal(outcome.next?.rerun, undefined)
    assert.match(outcome.label, /search ran.*save/i)
    assert.match(outcome.detail ?? '', /review any companies/i)
    assert.doesNotMatch(JSON.stringify(outcome), /try again|uncertain|unknown cost|no charge/i)
    assert.equal(interruptedSearch(job.status, job.error, lead_count > 0), 'storage')
    assert.equal(plainRun(runStatusOf(job)).next?.href, href)
    assert.equal(historyStatus(job, undefined).next?.rerun, undefined)
    assert.equal(campaignStatus({ next: { label: 'Try again', href: '/app', rerun: true as const } }, job).next.rerun, undefined)
    const step = journey({ profile: { sells: 'supplies', website: null, buyer: 'dentists' }, jobs: [job], leads: null, drafts: null } as never)
    assert.equal(step.action?.href, href)
    assert.equal(step.action?.rerun_job, undefined)
  }
})
