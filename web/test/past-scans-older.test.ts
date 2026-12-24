// A returning customer can open every past search, not only the newest 20: GET /api/scan/jobs?before=<search id> reads the
// searches older than that one (lib/scan/history-jobs.ts historyPage), newest first, and says whether more remain.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { createJob, migrateScan } from '../lib/scan/store.ts'
import { historyPage } from '../lib/scan/history-jobs.ts'

function searches(count: number, tenant = 'A') {
  const db = new Database(':memory:')
  migrateScan(db)
  const ids: string[] = []
  for (let i = 0; i < count; i++) {
    const id = createJob(db, tenant, { business_name: 'Example', industry: 'test', location: 'test' })
    db.prepare('UPDATE scan_jobs SET query = ?, created_at = ? WHERE id = ?').run(`Example search ${i}`, 1_000 + Math.floor(i / 2), id)
    ids.push(id)
  }
  return { db, ids }
}

test('past scans page from the newest 20 to the oldest search, each search once, ties in the same second included', async () => {
  const { db, ids } = searches(45)
  createJob(db, 'B', { business_name: 'Example', industry: 'test', location: 'test' })
  const store = sqliteDb(db)
  const first = await historyPage(store, 'A')
  assert.equal(first.jobs.length, 20)
  assert.equal(first.more, true)
  const second = await historyPage(store, 'A', first.jobs.at(-1)!.id)
  assert.equal(second.jobs.length, 20)
  assert.equal(second.more, true)
  const third = await historyPage(store, 'A', second.jobs.at(-1)!.id)
  assert.equal(third.jobs.length, 5)
  assert.equal(third.more, false)
  assert.deepEqual([...first.jobs, ...second.jobs, ...third.jobs].map(j => j.id), [...ids].reverse())
  // an older page carries what a card needs, as the first page does
  assert.equal(third.jobs.at(-1)!.query, 'Example search 0')
  assert.equal(third.jobs.at(-1)!.lead_count, 0)
  assert.equal(third.jobs.at(-1)!.can_retry, true)
})

test('exactly 20 searches read as one page with nothing more, and a search of another account reads nothing', async () => {
  const { db, ids } = searches(20)
  const store = sqliteDb(db)
  const only = await historyPage(store, 'A')
  assert.equal(only.jobs.length, 20)
  assert.equal(only.more, false)
  assert.deepEqual(await historyPage(store, 'B', ids[10]), { jobs: [], more: false })
  assert.deepEqual(await historyPage(store, 'A', 'f'.repeat(24)), { jobs: [], more: false })
})
