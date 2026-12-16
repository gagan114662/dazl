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
