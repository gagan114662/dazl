import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { pgDb, sqliteDb, type Db } from '../lib/db/client.ts'
import { runPgMigrations } from '../lib/db/migrate-pg.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { runLeadEngine } from '../lib/lead-engine/run.ts'
import { SpendGuard } from '../lib/llm/spend-guard.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { reserveNativeSearch } from '../lib/scan/native-search-reserve.ts'
import { assertOwned, type Job } from '../lib/scan/runner.ts'
import { runWithScanSpend, scanCapConfig } from '../lib/scan/spend-cap.ts'
import { cancelJob, createQueryJob } from '../lib/scan/store-db.ts'
import { engine, SID, viewMeasured } from './helpers/lead-engine-fixture.ts'
import { freshSchema, PG_URL, pgSkip } from './helpers/pg-test.ts'

async function claimedScan(db: Db) {
  const user = 'showroom-inventory'
  const id = await createQueryJob(db, user, { query: 'Find Ontario furniture makers opening a second showroom' })
  const job = await bindPendingScan<Job>(db, id, user, { live: true, build: null }, Math.floor(Date.now() / 1000))
  assert.ok(job)
  return job
}

test('[sqlite] #2259: native dispatch waits for the attempt fence after stop', async () => {
  // Native search still requires SQLite. The Db interface supplies the asynchronous fence without bypassing that policy.
  const raw = new Database(':memory:')
  const db = sqliteDb(raw)
  try {
    migrateAllSqlite(raw)
    const job = await claimedScan(db)
    await runWithScanSpend({ db, jobId: job.id, tenantId: job.user_id, attempt: job.attempts,
      cap: scanCapConfig({}), requestMaxUsd: 1, claudeOnly: true, accountLimits: null }, async () => {
      const hold = await reserveNativeSearch([new SpendGuard(1)], 0.4, () => assertOwned(db, job),
        { db, job: job.id, tenant: job.user_id, attempt: job.attempts })
      assert.deepEqual(await cancelJob(db, job.user_id, job.id), { ok: true, was_running: true })
      await assert.rejects(hold.beforeDispatch(), /scan_stopped/)
    })
  } finally { await db.close() }
})

test('[pg] #2259: a claim can await its store before resuming the saved engine search', { skip: pgSkip }, async () => {
  const schema = await freshSchema()
  const db = pgDb({ connectionString: PG_URL!, searchPath: schema.schema, max: 1 })
  try {
    await runPgMigrations(db.pool)
    const job = await claimedScan(db)
    const gateway = engine({ views: [viewMeasured()] })
    const run = await runLeadEngine(gateway.client, {
      customer: 'acct-showroom-inventory', request: job.query ?? '', want: 5, maxUsd: 1, deadlineAt: Date.now() + 120_000,
      searchId: SID, idempotencyKey: job.id, onStarted: () => assert.fail('an existing search must not start again'),
      owned: async (): Promise<'yes'> => { await assertOwned(db, job); return 'yes' },
    })
    assert.equal(gateway.posts(), 0)
    assert.equal(run.stop, 'end_turn')
    assert.equal(run.requests, 1)
    assert.equal(run.accountingUncertain, false)
  } finally { await db.close(); await schema.drop() }
})
