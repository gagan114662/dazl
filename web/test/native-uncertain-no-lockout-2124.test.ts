// #2124: a native search whose cost is unknown must not lock the owner out of searching.
// Before the fix the uncertain path marked the owner's pending marker failed (updated_at 0), and every later request
// of that owner, on any path, was refused 'accounting_unsettled' until someone cleared the marker by hand. Now the full
// estimate stands as spent in the day and month it was reserved in, and the next independent request is admitted.
// No provider is called anywhere in this file.
import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { PooledGuard, SpendAccountingFailed, SpendGuard } from '../lib/llm/spend-guard.ts'
import { periodOf, poolRows, sharedPool } from '../lib/llm/spend-pool.ts'
import { estimateForBody } from '../lib/scan/estimate-request.ts'
import { reserveNativeSearch } from '../lib/scan/native-search-reserve.ts'
import { runWithScanSpend, scanCapConfig } from '../lib/scan/spend-cap.ts'

const NOW = 1_700_400_000
const LIMIT = 1
const A = 'fixture-a', B = 'fixture-b'

function fixture() {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  const insert = (id: string, tenant: string) => db.prepare(
    "INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts,query) VALUES (?,?,'Fixture','Test','Test','running',1,'Find example companies')"
  ).run(id, tenant)
  insert('first', A); insert('second', A); insert('third', A); insert('other', B)
  const pool = (tenant = A) => sharedPool(db, tenant, { day: LIMIT, month: LIMIT }, () => NOW, 0)
  const reserve = (id: string, usd: number, tenant = A) => runWithScanSpend({
    db, jobId: id, tenantId: tenant, attempt: 1, claudeOnly: true, cap: scanCapConfig({}), requestMaxUsd: 1, accountLimits: null, clock: () => NOW,
  }, () => reserveNativeSearch([new SpendGuard(1), new PooledGuard(pool(tenant))], usd, () => {}))
  const windows = async (tenant = A) => Object.fromEntries((await poolRows(db, tenant)).map(r => [r.period, Math.round(r.reserved_usd * 1e6) / 1e6]))
  const call = (id: string) => db.prepare("SELECT status, reserve_usd, actual_usd FROM scan_spend_calls WHERE scan_job_id=? AND kind='llm.anthropic.web_search'").get(id) as { status: string; reserve_usd: number; actual_usd: number | null }
  // A scan whose search cost is unknown ends failed (lib/scan/runner.ts); a job still running keeps its own fence.
  const fail = (id: string) => db.prepare("UPDATE scan_jobs SET status='failed', error='accounting_uncertain', claimed_at=NULL, finished_at=? WHERE id=?").run(NOW + 2, id)
  const estimate = () => estimateForBody({ query: 'Find example companies' }, { db: sqliteDb(db), tenantId: A, hasOwnKey: true, model: 'claude-sonnet-4-5', enrichmentVendors: [] })
  return { db, pool, reserve, windows, call, estimate, fail }
}
const DAY = periodOf('day', NOW), MONTH = periodOf('month', NOW)

for (const [how, end] of [
  ['settle(null)', (h: { settle(v: number | null): Promise<void> }) => h.settle(null)],
  ['uncertain()', (h: { uncertain(): Promise<void> }) => h.uncertain()],
] as const) {
  test(`#2124 an unknown-cost search (${how}) keeps its full estimate as spent and does not lock the owner out`, async () => {
    const x = fixture()
    try {
      const h = await x.reserve('first', 0.4)
      await end(h as never)
      x.fail('first')
      // The scan's own row stays reserved with no actual amount: never turned into $0.
      assert.deepEqual(x.call('first'), { status: 'reserved', reserve_usd: 0.4, actual_usd: null })
      // The owner's day and month still count the whole estimate, and no pending marker is left behind.
      assert.deepEqual(await x.windows(), { [DAY]: 0.4, [MONTH]: 0.4 })
      // The next, independent search of the same owner is admitted and settles normally.
      const next = await x.reserve('second', 0.3)
      await next.settle(0.1)
      assert.deepEqual(await x.windows(), { [DAY]: 0.5, [MONTH]: 0.5 }, 'unknown 0.40 stays in full; the known call costs what it used')
      // The kept estimate still binds the limit: 0.5 used of 1, so 0.6 does not fit and 0.5 does.
      await assert.rejects(x.reserve('third', 0.6), { reason: 'over_limit' })
      // Another paid path of the owner (no scan) and the estimate route are not paused either.
      await x.pool().reserve(0.05)
      const e = await x.estimate()
      assert.ok(e.ok); assert.notEqual(e.estimate.verdict.reason, 'accounting_unsettled')
    } finally { x.db.close() }
  })
}

test('#2124 control: the uncertain attempt itself pays for nothing more, and another owner is untouched', async () => {
  const x = fixture()
  try {
    const guard = new SpendGuard(1)
    const h = await runWithScanSpend({ db: x.db, jobId: 'first', tenantId: A, attempt: 1, claudeOnly: true, cap: scanCapConfig({}), requestMaxUsd: 1, accountLimits: null, clock: () => NOW },
      async () => { const hold = await reserveNativeSearch([guard, new PooledGuard(x.pool())], 0.4, () => {}); await hold.uncertain(); return hold })
    assert.equal(guard.refused, true, 'the attempt that lost track of a cost makes no further paid request')
    await h.settle(0.01) // a late settle after the outcome was recorded as unknown changes nothing
    x.fail('first')
    assert.deepEqual(await x.windows(), { [DAY]: 0.4, [MONTH]: 0.4 })
    await (await x.reserve('other', 0.2, B)).settle(0.2)
    assert.deepEqual(await x.windows(B), { [DAY]: 0.2, [MONTH]: 0.2 })
  } finally { x.db.close() }
})

test('#2124 control: when the ledger itself cannot be written the owner is still fenced (fail closed)', async () => {
  const x = fixture()
  try {
    const h = await x.reserve('first', 0.4)
    // The store stops answering under the call: the outcome cannot be recorded.
    x.db.exec('ALTER TABLE tenant_spend_pools RENAME TO tsp_down')
    await assert.rejects(h.uncertain(), SpendAccountingFailed)
    x.db.exec('ALTER TABLE tsp_down RENAME TO tenant_spend_pools')
    x.fail('first')
    await assert.rejects(x.reserve('second', 0.1), { reason: 'accounting_unsettled' })
    assert.ok((await poolRows(x.db, A)).some(r => r.period.startsWith('p:') && r.reserved_usd === 0.4), 'the marker and its dollars are kept')
  } finally { x.db.close() }
})
