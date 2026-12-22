import assert from 'node:assert/strict'
import { bindPendingScan, handBackScanStep } from '../lib/scan/lifecycle-sql.ts'
import { SourceRunLedger } from '../lib/scan/source-runs.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { MAX_ATTEMPTS } from '../lib/scan/store.ts'
import { createQueryJob } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

bothEngines('#2259: the scan executor reports ordered progress only for its claimed workspace and attempt', async ({ db }) => {
  const now = Math.floor(Date.now() / 1000)
  const workspace = 'roofing-suppliers'
  const other = 'building-materials'
  const query = 'Find commercial roofers expanding in Utrecht, Netherlands'
  const role = { live: true, build: null }
  const source = 'search:anthropic_web'
  const id = await createQueryJob(db, workspace, { query }, now)
  const otherId = await createQueryJob(db, other, { query }, now)
  const first = await bindPendingScan(db, id, workspace, role, now)
  const neighbor = await bindPendingScan(db, otherId, other, role, now)
  assert.ok(first && neighbor)

  const firstProgress = new SourceRunLedger({ db, job: first })
  firstProgress.record(source, 'started')
  await firstProgress.flushLive()
  const running = await readScanStatus(db, workspace, id)
  assert.equal(running?.progress.find(p => p.source === source)?.status, 'running')

  assert.equal((await db.tx(t => handBackScanStep(t, first, MAX_ATTEMPTS, false, now + 1))).requeued, true)
  const retry = await bindPendingScan(db, id, workspace, role, now + 1)
  assert.ok(retry)
  const resumedProgress = new SourceRunLedger({ db, job: retry })
  resumedProgress.record(source, 'started')
  resumedProgress.record(source, 'empty', 0)
  firstProgress.record(source, 'error')

  const foreignProgress = new SourceRunLedger({ db, job: { ...neighbor, user_id: workspace } })
  foreignProgress.record(source, 'error')
  await Promise.all([resumedProgress.flushLive(), firstProgress.flushLive(), foreignProgress.flushLive()])

  const resumed = await readScanStatus(db, workspace, id)
  assert.deepEqual(resumed?.source_runs.map(r => [r.attempt, r.status, r.evidence_count, r.candidate_count]), [
    [1, 'started', null, null], [2, 'empty', 0, 0],
  ])
  assert.deepEqual((await readScanStatus(db, other, otherId))?.source_runs, [])
})
