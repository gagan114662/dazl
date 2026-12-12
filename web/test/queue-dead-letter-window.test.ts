// The dead-letter alert counts failed work from the last 24 hours, so old failures that nobody will replay do not alert forever.
import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { DbQueue } from '../lib/queue/db.ts'
import { queueAlerts } from '../lib/queue/alerts.ts'
const T0 = 1_800_000_000, DAY = 86_400
bothEngines('dead letters: 21 failed scans older than a day do not alert; 21 within the day do; the total stays on the stats', async ({ db }) => {
  const q = new DbQueue(db, { rng: () => 0.5 })
  for (let i = 0; i < 21; i++) await q.enqueue({ tenantId: 'T' + i, kind: 'scan', now: T0 })
  await db.run("UPDATE work_queue SET status = 'failed'")
  const old = await q.stats(T0 + DAY + 1)
  assert.deepEqual(old.map(s => [s.kind, s.failed, s.failedRecent]), [['scan', 21, 0]], 'the rows are kept and still counted in the total')
  assert.deepEqual(queueAlerts(old), [])
  const fresh = await q.stats(T0 + DAY)
  assert.equal(fresh[0].failedRecent, 21, 'exactly 24 hours old is still inside the window')
  assert.deepEqual(queueAlerts(fresh), [{ kind: 'scan', alert: 'dead_letters', value: 21, limit: 20 }])
  for (let i = 0; i < 20; i++) await q.enqueue({ tenantId: 'N' + i, kind: 'scan', now: T0 + DAY })
  await db.run("UPDATE work_queue SET status = 'failed'")
  assert.deepEqual(queueAlerts(await q.stats(T0 + DAY + 60)), [], '20 recent failures are at the limit, not over it, whatever the older total')
})
// A search the person stopped is their own choice, not work that died: it is no dead letter, whether it kept leads or not.
bothEngines('dead letters: searches the person stopped are not counted; searches that really failed are', async ({ db }) => {
  const { createJob } = await import('../lib/scan/store-db.ts')
  const q = new DbQueue(db, { rng: () => 0.5 })
  const ends: Array<[string, string | null]> = [...Array(17).fill(['failed', 'cancelled']), ['done', 'stopped_early'], ['done', 'stopped_early'], ['failed', 'search_sources_unavailable'], ['failed', 'search_sources_unavailable'], ['failed', 'search_sources_unavailable'], ['failed', 'source_error']]
  for (const [i, [status, error]] of ends.entries()) {
    const id = await createJob(db, 'T' + i, { business_name: 'b', industry: 'i', location: 'l' }, null, T0)
    await db.run("UPDATE scan_jobs SET status = 'running', attempts = 1 WHERE id = ?", [id])
    await db.run('UPDATE scan_jobs SET status = ?, error = ?, finished_at = ? WHERE id = ?', [status, error, T0 + 5, id])
    await db.run("INSERT INTO work_queue (id, tenant_id, kind, status, attempts, max_attempts, not_before, created_at) VALUES (?, ?, 'scan', 'failed', 1, 1, ?, ?)", [id, 'T' + i, T0, T0])
  }
  const stats = await q.stats(T0 + 60)
  assert.deepEqual(stats.map(s => [s.kind, s.failed, s.failedRecent]), [['scan', 23, 4]], 'all 23 rows stay in the total; four are dead letters')
  assert.deepEqual(queueAlerts(stats), [])
})
