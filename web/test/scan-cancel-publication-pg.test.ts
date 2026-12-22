import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { pgDb } from '../lib/db/client.ts'
import { runPgMigrations } from '../lib/db/migrate-pg.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { cancelJob, createQueryJob, getJob, listLeads } from '../lib/scan/store-db.ts'
import { freshSchema, PG_URL, pgSkip } from './helpers/pg-test.ts'

test('[pg] #2259: stopping a search retains a streamed lead whose publication holds the scan lock', { skip: pgSkip }, async () => {
  const schema = await freshSchema()
  const db = pgDb({ connectionString: PG_URL!, searchPath: schema.schema, max: 3 })
  try {
    await runPgMigrations(db.pool)
    const at = Math.floor(Date.now() / 1000), tenant = 'dayton-payroll'
    const id = await createQueryJob(db, tenant, { query: 'Find Ohio companies hiring payroll specialists in the past 30 days' }, at)
    const claimed = await bindPendingScan(db, id, tenant, { live: true, build: null }, at)
    assert.ok(claimed)
    const publisher = await db.pool.connect()
    let inTransaction = false
    let settled: Promise<unknown> | undefined
    try {
      await publisher.query('BEGIN')
      inTransaction = true
      const { rows: [lock] } = await publisher.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM scan_jobs WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, tenant])
      const stopped = cancelJob(db, tenant, id, at + 1)
      settled = Promise.allSettled([stopped])
      // Without a lock on the read, the stop waits at UPDATE, after counting zero. Do not release at a guessed time.
      let waiting = false
      const deadline = Date.now() + 4000
      do {
        waiting = !!(await db.get('SELECT 1 FROM pg_locks WHERE NOT granted AND ? = ANY(pg_blocking_pids(pid)) LIMIT 1', [lock.pid]))
      } while (!waiting && Date.now() < deadline)
      assert.ok(waiting, 'the stop request reached the publisher’s scan lock')
      await publisher.query(`INSERT INTO leads (id, scan_job_id, company, signal, source_url, evidence_excerpt, source_kind)
        VALUES ($1, $2, 'Harbor Freight Supply', 'Hiring a payroll specialist', 'https://harborfreight.example.test/careers/payroll',
        'Harbor Freight Supply is hiring a payroll specialist.', 'discover')`, [randomBytes(12).toString('hex'), id])
      await publisher.query('COMMIT')
      inTransaction = false
      assert.deepEqual(await stopped, { ok: true, was_running: true, kept_leads: 1 })
      const saved = await getJob(db, tenant, id)
      assert.deepEqual([saved?.status, saved?.error], ['done', 'stopped_early'])
      assert.deepEqual((await listLeads(db, tenant, id)).map(l => l.company), ['Harbor Freight Supply'])
    } finally {
      try { if (inTransaction) await publisher.query('ROLLBACK') }
      finally { publisher.release(); await settled }
    }
  } finally { await db.close(); await schema.drop() }
})
