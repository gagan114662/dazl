import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { pgDb, toPgPlaceholders } from '../lib/db/client.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { cancelJob, createQueryJob, getJob, listLeads } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

bothEngines('#2259: stopping a search retains a lead committed by the publisher', async ({ db, url, schema }) => {
  const at = Math.floor(Date.now() / 1000), tenant = 'dayton-payroll'
  const id = await createQueryJob(db, tenant, { query: 'Find Ohio companies hiring payroll specialists in the past 30 days' }, at)
  const claimed = await bindPendingScan(db, id, tenant, { live: true, build: null }, at)
  assert.ok(claimed)
  const insertLead = `INSERT INTO leads (id, scan_job_id, company, signal, source_url, evidence_excerpt, source_kind)
    VALUES (?, ?, 'Harbor Freight Supply', 'Hiring a payroll specialist', 'https://harborfreight.example.test/careers/payroll',
    'Harbor Freight Supply is hiring a payroll specialist.', 'discover')`
  const params = [randomBytes(12).toString('hex'), id]
  const stop = () => cancelJob(db, tenant, id, at + 1)

  const stopped = await (async () => {
    if (!url) {
      // SQLite serializes writers. The stop must see the lead from the preceding committed write.
      await db.run(insertLead, params)
      return stop()
    }
    const writer = pgDb({ connectionString: url, searchPath: schema, max: 1 })
    try {
      const publisher = await writer.pool.connect()
      let inTransaction = false
      let settled: Promise<unknown> | undefined
      try {
        await publisher.query('BEGIN')
        inTransaction = true
        const { rows: [lock] } = await publisher.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM scan_jobs WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, tenant])
        const stopping = stop()
        settled = Promise.allSettled([stopping])
        // Without locking its read, the stop counts zero and waits later at UPDATE.
        let waiting = false
        const deadline = Date.now() + 4000
        do {
          waiting = !!(await db.get('SELECT 1 FROM pg_locks WHERE NOT granted AND ? = ANY(pg_blocking_pids(pid)) LIMIT 1', [lock.pid]))
        } while (!waiting && Date.now() < deadline)
        assert.ok(waiting, 'the stop request reached the publisher’s scan lock')
        await publisher.query(toPgPlaceholders(insertLead), params)
        await publisher.query('COMMIT')
        inTransaction = false
        return await stopping
      } finally {
        try { if (inTransaction) await publisher.query('ROLLBACK') }
        finally { publisher.release(); await settled }
      }
    } finally { await writer.close() }
  })()

  assert.deepEqual(stopped, { ok: true, was_running: true, kept_leads: 1 })
  const saved = await getJob(db, tenant, id)
  assert.deepEqual([saved?.status, saved?.error], ['done', 'stopped_early'])
  assert.deepEqual((await listLeads(db, tenant, id)).map(l => l.company), ['Harbor Freight Supply'])
}, { pgMax: 2 })
