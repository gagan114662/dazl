import assert from 'node:assert/strict'
import type { Db } from '../lib/db/client.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { writeAttemptModelCalls, type ModelCall } from '../lib/scan/model-usage.ts'
import { readRunReport, writeAttemptRunReport } from '../lib/scan/run-report.ts'
import { MARKET_NOTICE } from '../lib/scan/search-market.ts'
import { SourceRunLedger } from '../lib/scan/source-runs.ts'
import { readModelUsage } from '../lib/scan/status-reads.ts'
import { createQueryJob, failOrRequeue, finishJob, getJob } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

const owner = 'showroom-inventory'
const other = 'retail-inventory'
const role = { live: true, build: null }
const promptOnly: ModelCall = {
  stage: 'search_queries', method: 'completeDetailed', model_requested: 'claude-haiku-4-5',
  model_served: 'claude-haiku-4-5', input_tokens: 621, output_tokens: 58, outcome: 'ok', max_tokens: 400, prompt_chars: 1974,
}
const nativeResearch: ModelCall = {
  stage: 'research', method: 'research', model_requested: 'claude-sonnet-4-6', model_served: null,
  input_tokens: null, output_tokens: null, outcome: 'ok', max_tokens: null, prompt_chars: 3335,
}

async function claimed(db: Db) {
  const at = Math.floor(Date.now() / 1000)
  const id = await createQueryJob(db, owner, { query: 'Find furniture companies opening a second showroom' }, at)
  const job = await bindPendingScan(db, id, owner, role, at)
  assert.ok(job)
  return { job, at }
}

bothEngines('#2259: completed search diagnostics can replay a model batch without duplicating usage or inventing unknown tokens', async ({ db }) => {
  const { job } = await claimed(db)
  assert.equal((await finishJob(db, job, { status: 'done', error: null })).owned, true)
  assert.equal(await writeAttemptModelCalls(db, job, 0, [promptOnly]), true)
  assert.equal(await writeAttemptModelCalls(db, job, 0, [promptOnly, nativeResearch]), true)
  const usage = await readModelUsage(db, owner, job.id)
  assert.deepEqual([usage.requests_recorded, usage.requests_with_reported_tokens, usage.input_tokens, usage.output_tokens, usage.tokens_complete], [2, 1, 621, 58, false])
})

bothEngines('#2259: a claim from the wrong workspace or old attempt cannot attach diagnostics', async ({ db }) => {
  const { job, at } = await claimed(db)
  assert.equal(await failOrRequeue(db, job, 'connection_failed', { retryable: true, now: at + 1 }), 'retry')
  const successor = await bindPendingScan(db, job.id, owner, role, at + 2)
  assert.ok(successor)
  for (const former of [job, { ...successor, user_id: other }]) {
    assert.equal(await writeAttemptRunReport(db, former, { market_notice: MARKET_NOTICE }, { DAZL_RUN_REPORT: '1' }), false)
    assert.equal(await writeAttemptModelCalls(db, former, 0, [nativeResearch]), false)
  }
  assert.equal(await readRunReport(db, owner, job.id), null)
  assert.equal((await readModelUsage(db, owner, job.id)).recorded, false)
  assert.equal((await getJob(db, owner, job.id))?.status, 'running')
})

bothEngines('#2259: disabling the run report preserves only the market disclosure', async ({ db }) => {
  const { job } = await claimed(db)
  assert.equal(await writeAttemptRunReport(db, job, { queries: ['furniture maker opens showroom'] }, { DAZL_RUN_REPORT: '0' }), false)
  assert.equal(await writeAttemptRunReport(db, job, { market_notice: MARKET_NOTICE, queries: ['furniture maker opens showroom'] }, { DAZL_RUN_REPORT: '0' }), true)
  assert.deepEqual(await readRunReport(db, owner, job.id), [{ attempt: job.attempts, market_notice: MARKET_NOTICE }])
})

bothEngines('#2259: an optional usage write failure does not undo the search result or prevent the run report', async ({ db }) => {
  const { job } = await claimed(db)
  assert.equal((await finishJob(db, job, { status: 'done', error: null })).owned, true)
  await db.run('ALTER TABLE scan_model_calls RENAME TO unavailable_model_calls')
  const ledger = new SourceRunLedger()
  ledger.model(promptOnly)
  ledger.report({ market_notice: MARKET_NOTICE })
  await ledger.writeStoredDiagnostics(db, job, [], [])
  const reports = await readRunReport(db, owner, job.id)
  const report = reports?.[0]
  assert.ok(report && typeof report === 'object' && 'market_notice' in report)
  assert.equal(report.market_notice, MARKET_NOTICE)
  assert.equal((await getJob(db, owner, job.id))?.status, 'done')
})
