import assert from 'node:assert/strict'
import test from 'node:test'
import { interruptedSearch, keptOnStop, validProgress } from '../app/app/leads/search-recovery.ts'
import { bothEngines } from './helpers/engines.ts'
import { createJob } from '../lib/scan/store-db.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'

bothEngines('#2256 progress reads accept the status service responses before and after an interruption', async ({ db }) => {
  const id = await createJob(db, 'A', { business_name: 'b', industry: 'software', location: 'Canada' })
  for (const status of ['pending', 'running', 'failed']) {
    if (status === 'running') await db.run("UPDATE scan_jobs SET status = 'running', attempts = 1, claimed_at = 1000 WHERE id = ?", [id])
    if (status === 'failed') await db.run("UPDATE scan_jobs SET status = 'failed', error = 'research_interrupted', finished_at = 1210 WHERE id = ?", [id])
    const payload = await readScanStatus(db, 'A', id)
    assert.equal(payload?.status, status)
    assert.ok(validProgress(payload, id))
    assert.ok(!validProgress(payload, 'another job'))
  }
})

test('#2256 #2124 saved leads from interrupted research stay available, and a lost step\'s cost never blocks the repeat', () => {
  // The research worker returns the checked companies before reporting the interruption.
  const job = { status: 'failed', error: 'research_interrupted', lead_count: 2,
    run_report: [{ stop: { code: 'research_interrupted' }, discover: { stop: 'error', shown: 2, cut_short: ['companies_unchecked'] } }] }
  assert.equal(interruptedSearch(job.status, job.error, job.lead_count > 0), 'research')
  assert.equal(interruptedSearch('failed', 'timeout', true), 'interrupted')
  assert.equal(interruptedSearch('failed', 'research_interrupted', false), null, 'no claim about saved results')
  for (const cause of ['accounting_uncertain', 'accounting_failed']) {
    assert.equal(interruptedSearch('failed', cause, true), 'interrupted', cause)
    assert.equal(interruptedSearch('failed', cause, false), null, `${cause}: the failed-search panel with Try again`)
  }
  assert.equal(interruptedSearch('failed', 'cancelled', false), 'stopped')
  for (const status of ['loading', 'pending', 'running', 'enriching', 'done']) {
    assert.equal(interruptedSearch(status, 'research_interrupted', true), null)
  }
})

test('#2256 a lost, invalid or unrelated progress read never declares the search finished', () => {
  const id = 'a'.repeat(24)
  for (const status of ['pending', 'running', 'enriching', 'failed', 'done']) {
    assert.ok(validProgress({ job_id: id, status, lead_count: 0 }, id))
  }
  for (const value of [null, {}, { status: 'unknown' }, { status: 'done', job_id: 'b'.repeat(24) },
    { status: 'done', lead_count: -1 }, { status: 'running', live: {} }, { status: 'running', run_report: {} }]) {
    assert.equal(validProgress(value, id), false)
  }
})

test('#2256 a stop is confirmed only by the cancellation receipt, including the saved count', () => {
  assert.equal(keptOnStop({ cancelled: true, provider_work_stopped: false }), 0)
  assert.equal(keptOnStop({ cancelled: true, kept_leads: 2, provider_work_stopped: false }), 2)
  for (const value of [null, {}, { cancelled: false }, { kept_leads: 1 }, { cancelled: true, kept_leads: '2' },
    { cancelled: true, kept_leads: -1 }, { cancelled: true, kept_leads: 0.1 }]) {
    assert.equal(keptOnStop(value), null)
  }
})
