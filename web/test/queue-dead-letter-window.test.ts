// The dead-letter alert counts failed work from the last 24 hours, so old failures that nobody will replay do not alert forever.
import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { DbQueue } from '../lib/queue/db.ts'
import { queueAlerts } from '../lib/queue/alerts.ts'
import { readiness } from '../lib/ops/health.ts'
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
  assert.deepEqual(await q.stats(T0 + 60, 'alerts'), stats, 'readiness also excludes explicitly stopped scans')
})

bothEngines('queue readiness ignores completed history while reporting keeps every lane (#2327)', async ({ db }) => {
  const q = new DbQueue(db)
  await db.run(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 10000)
    INSERT INTO work_queue (id, tenant_id, kind, status, attempts, max_attempts, not_before, created_at)
    SELECT 'old-' || i, 't', 'finished-lane', 'done', 1, 3, 1, 1 FROM ids`)
  await q.enqueue({ id: 'late', tenantId: 'T', kind: 'reply-check', now: T0 - 901 })
  await q.enqueue({ id: 'working', tenantId: 'W', kind: 'scan', now: T0 - 10 })
  await db.run("UPDATE work_queue SET status = 'claimed', lease_expires_at = ? WHERE id = 'working'", [T0])
  await db.run('ANALYZE work_queue')
  const all = await q.stats(T0)
  assert.equal(all.length, 3)
  let plan = ''
  const observed = { ...db, all: async <T>(sql: string, params?: Parameters<typeof db.all>[1]) => {
    const explain = db.kind === 'pg' ? 'EXPLAIN ' : 'EXPLAIN QUERY PLAN '
    plan = JSON.stringify(await db.all(explain + sql, params))
    return db.all<T>(sql, params)
  } }
  const current = await q.stats(T0, 'alerts')
  assert.deepEqual(current, all.filter(r => r.kind !== 'finished-lane'))
  assert.deepEqual(queueAlerts(current), queueAlerts(all))
  assert.deepEqual(queueAlerts(current).map(a => a.alert), ['queue_age', 'expired_claims'])
  // Verify the actual readiness caller, not just an explicitly scoped stats() call.
  const health = await readiness({ db: async () => observed, migrations: () => [],
    sqlite: () => ({ prepare: () => ({ get: () => 1 }) }) })
  assert.equal(health.checks.queue.ok, true)
  assert.ok(health.queue?.alerts)
  if (db.kind === 'sqlite') assert.match(plan, /SEARCH work_queue USING INDEX work_queue_claimable/)
  else assert.match(plan, /Index .*work_queue_claimable/i)
  await db.run("UPDATE work_queue SET status = 'done' WHERE status <> 'done'")
  assert.deepEqual(await q.stats(T0, 'alerts'), [])
  assert.equal((await q.stats(T0)).length, 3)
})
