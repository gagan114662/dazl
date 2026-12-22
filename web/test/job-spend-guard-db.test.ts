import assert from 'node:assert/strict'
import { pgDb, type Db } from '../lib/db/client.ts'
import { reserveAllUsd, settleAll, SpendRefused } from '../lib/llm/spend-guard.ts'
import { scanJobSpendGuard } from '../lib/scan/job-spend-guard.ts'
import { bindPendingScan, handBackScanStep, type ScanAttempt } from '../lib/scan/lifecycle-sql.ts'
import { createQueryJob } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

const tenant = 'office-supplies-oakville'
const query = 'Find Oakville offices moving into a larger space'
type ReservedJob = ScanAttempt & { spend_reserved_usd: number | null }

async function claimed(db: Db) {
  const now = Math.floor(Date.now() / 1000)
  const id = await createQueryJob(db, tenant, { query }, now)
  const job = await bindPendingScan<ReservedJob>(db, id, tenant, { live: true, build: null }, now)
  assert.ok(job)
  return job
}

const reservation = (db: Db, job: ScanAttempt) => db.get<{ spend_reserved_usd: number | null }>(
  'SELECT spend_reserved_usd FROM scan_jobs WHERE id = ? AND user_id = ?', [job.id, job.user_id])

bothEngines('#2259: concurrent steps wait for the attempt’s durable spend guard without losing a reservation', async ({ db, url, schema }) => {
  const job = await claimed(db)
  const reader = url ? pgDb({ connectionString: url, searchPath: schema }) : db
  const firstWrite = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  let writes = 0
  const scoped: Db = { ...db, async run(sql, params) {
    if (++writes === 1) { firstWrite.resolve(); await finish.promise }
    return db.run(sql, params)
  } }
  const guard = scanJobSpendGuard(scoped, job, 0.25)
  let cleared = 0
  const book = async () => { const hold = await reserveAllUsd([guard], 0.125); cleared++; return hold }
  const first = book(), second = book()
  try {
    try {
      await firstWrite.promise
      assert.equal(cleared, 0, 'no spend is cleared while the first write is waiting')
      assert.deepEqual(await reservation(reader, job), { spend_reserved_usd: null })
    } finally { finish.resolve() }
    const [a, b] = await Promise.all([first, second])
    assert.equal(cleared, 2)
    assert.deepEqual(await reservation(reader, job), { spend_reserved_usd: 0.25 })
    await Promise.all([settleAll([guard], -0.0625, 0.0625, a), settleAll([guard], -0.0625, 0.0625, b)])
    assert.deepEqual(await reservation(reader, job), { spend_reserved_usd: 0.125 })
    const later = await reserveAllUsd([guard], 0.125)
    assert.equal(later.usd, 0.125)
    assert.deepEqual(await reservation(reader, job), { spend_reserved_usd: 0.25 })
    await assert.rejects(reserveAllUsd([guard], 0.125), (e: unknown) => e instanceof SpendRefused && e.reason === 'over_limit')
  } finally { await Promise.allSettled([first, second]); if (reader !== db) await reader.close() }
})

bothEngines('#2259: a reclaimed search refuses spend requested by the old attempt', async ({ db }) => {
  const first = await claimed(db)
  const oldGuard = scanJobSpendGuard(db, first, 0.25)
  const now = Math.floor(Date.now() / 1000)
  const handBack = await db.tx(t => handBackScanStep(t, first, 3, false, now))
  assert.equal(handBack.requeued, true)
  const second = await bindPendingScan<ReservedJob>(db, first.id, tenant, { live: true, build: null }, now)
  assert.equal(second?.attempts, 2)
  assert.ok(second)
  const currentGuard = scanJobSpendGuard(db, second, 0.25)
  await reserveAllUsd([currentGuard], 0.125)
  await assert.rejects(reserveAllUsd([oldGuard], 0.0625), (e: unknown) => e instanceof SpendRefused && e.reason === 'ownership_lost')
  assert.deepEqual(await reservation(db, second), { spend_reserved_usd: 0.125 })
  assert.equal(oldGuard.reservedUsd, 0)
})
