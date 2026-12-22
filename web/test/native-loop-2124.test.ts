// Pause a real runner at a request boundary, let the reaper take the job, then wake the old worker.
// No network. The provider boundary records how many calls actually left the runner.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { createQueryJob, reapStaleRunningJobs } from '../lib/scan/store.ts'
import { ownerLimits, PENDING_STALE_S, poolRows, scanPoolRows, sharedPool } from '../lib/llm/spend-pool.ts'

const owner = 'fixture-loop'
process.env.DAZL_RUN_MAX_USD_USERS = owner + ':4'
process.env.DAZL_OWNER_MONTH_MAX_USD_USERS = owner + ':20'
process.env.DAZL_HERMES_SEARCH = '0'

for (const guarded of [true, false]) for (const sent of [0, 1, 2]) {
  test(`#2124 native loop after ${sent} dispatches, explicit job guard ${guarded}`, { timeout: 15_000 }, async () => {
    const db = new Database(':memory:')
    const master = randomBytes(32)
    process.env.DAZL_MASTER_KEY = master.toString('base64')
    migrateAllSqlite(db)
    saveKey(db, owner, 'anthropic', 'sk-ant-test', master)
    const id = createQueryJob(db, owner, { query: 'Example businesses in a city', seller: 'Fixture service', runBudget: guarded ? JSON.stringify({ max_usd: 2 }) : null }) as string
    const job = claimKeyedJob(db, id)!
    const pause = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let dispatches = 0
    const running = runJob(db, job, {
      master, discover: true, enrichImpl: null,
      fetchImpl: async () => {
        dispatches++
        if (sent === dispatches) { pause.resolve(); await resume.promise }
        return new Response('{}')
      },
      discoverImpl: async (_input, api) => {
        if (sent === 0) { pause.resolve(); await resume.promise }
        for (let i = 0; i <= sent; ++i) await api.fetch!('https://example.invalid/request', { method: 'POST' })
        throw new Error('old worker dispatched again')
      },
    })
    const receipt = () => db.prepare('SELECT status, actual_usd, reserve_usd FROM scan_spend_calls WHERE scan_job_id=?').get(id) as {status: string; actual_usd: number | null; reserve_usd: number}
    try {
      await Promise.race([pause.promise, running.then(() => assert.fail('runner never reached the boundary'))])
      assert.equal(dispatches, sent)
      const marker = async () => (await poolRows(db, owner)).filter(row => row.period.startsWith('p:'))
      const original = await marker()
      assert.equal(original.length, 1)
      const old = receipt()
      assert.equal(old.status, 'reserved')
      assert.equal(old.actual_usd, null)
      assert.ok(old.reserve_usd > 0)
      db.prepare('UPDATE scan_jobs SET claimed_at=0 WHERE id=?').run(id)
      reapStaleRunningJobs(db)
      const end = db.prepare('SELECT status,error,attempts,finished_at FROM scan_jobs WHERE id=?').get(id) as {status:string; error:string; attempts:number; finished_at:number}
      assert.deepEqual([end.status, end.error, end.attempts], ['failed', 'accounting_uncertain', 1])
      const expiry = end.finished_at + PENDING_STALE_S
      const pending = async (t:number) => (await scanPoolRows(db, owner, t)).filter(r => r.period.startsWith('p:')).length
      assert.equal(await pending(expiry - 1), 1)
      const pool = (jobId:string) => sharedPool(db, owner, ownerLimits(owner)!, () => expiry, 0, jobId)
      const blocked = async (jobId:string) => assert.rejects(pool(jobId).reserve(0.01), {reason: 'accounting_unsettled'})
      await blocked(id)
      const markerId = original[0].period.slice(2)
      await assert.rejects(pool(id).settle(0, null, original[0].updated_at, markerId), { reason: 'ownership_lost' })
      await assert.rejects(pool(id).exhaust(original[0].updated_at, markerId), { reason: 'ownership_lost' })
      // A queued failed-settlement write may resume after the reaper. It must
      // leave the terminal receipt intact and must not stay queued for retry.
      const delayed = pool(id)
      await delayed.markFailed(markerId)
      assert.equal(await delayed.flushFailed(), true)
      assert.deepEqual(await marker(), original)
      await assert.rejects(sharedPool(db, owner, ownerLimits(owner)!, () => expiry, 0, undefined, 'icp_preview').reserve(0.01),
        { reason: 'accounting_unsettled' })
      assert.deepEqual(await marker(), original)
      if (sent > 1) {
        assert.equal(await pending(expiry), 1)
        await blocked('other')
      } else {
        const before = await poolRows(db, owner)
        const stamp = db.prepare('SELECT reason FROM scan_spend_calls WHERE scan_job_id=?').get(id) as {reason: string}
        const set = db.prepare('UPDATE scan_spend_calls SET reason=? WHERE scan_job_id=?')
        set.run(null, id)
        await blocked('other')
        set.run(stamp.reason, id)
        const underfund = db.prepare("UPDATE tenant_spend_pools SET reserved_usd=? WHERE tenant_id=? AND period LIKE 'd:%'")
        underfund.run(old.reserve_usd - 0.01, owner)
        await blocked('other')
        underfund.run(old.reserve_usd, owner)
        assert.equal(await pending(expiry), 0)
        const retryUsd = 0.01
        await pool('other').reserve(retryUsd)
        // The retry can land in a new UTC day or month even when the runner's clock never crosses midnight.
        const retryDay = new Date(expiry * 1000).toISOString().slice(0, 10)
        const retryPeriods = new Set([`d:${retryDay}`, `m:${retryDay.slice(0, 7)}`])
        const after = await poolRows(db, owner)
        assert.deepEqual(new Set(after.map(r => r.period)), new Set([...before.map(r => r.period), ...retryPeriods]))
        for (const row of after) {
          const prior = before.find(r => r.period === row.period)
          if (retryPeriods.has(row.period)) {
            const expected = (prior?.reserved_usd ?? 0) + retryUsd
            assert.ok(Math.abs(row.reserved_usd - expected) < 1e-9, `${row.period}: expected ${expected}, got ${row.reserved_usd}`)
          } else {
            assert.deepEqual(row, prior)
          }
        }
      }
      resume.resolve()
      await running
      assert.equal(dispatches, sent, 'the reaped worker cannot send again')
      assert.deepEqual(receipt(), old)
      assert.deepEqual(await marker(), original)
      if (sent > 1) await blocked('other')
      assert.equal(claimKeyedJob(db, id), null)
    } finally {
      resume.resolve()
      await running.catch(() => {})
      db.close()
    }
  })
}
