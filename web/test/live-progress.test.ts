// A running search reports in before its first lead: how many companies it found, how many it is checking, and their names.
import test from 'node:test'
import assert from 'node:assert/strict'
import { LiveProgressTracker, liveProgressLine, parseLiveProgress, type LiveProgress } from '../lib/scan/live-progress.ts'

test('the tracker counts found, checking and confirmed, and lists only companies still being checked or waiting', async () => {
  const said: LiveProgress[] = []
  const t = new LiveProgressTracker(p => { said.push(p) })
  await t.found(['A Offices', 'B Offices', 'C Offices'])
  assert.deepEqual(said.at(-1), { found: 3, checking: 0, confirmed: 0, companies: [{ name: 'A Offices', state: 'waiting' }, { name: 'B Offices', state: 'waiting' }, { name: 'C Offices', state: 'waiting' }] })
  await t.checking('B Offices')
  assert.deepEqual(said.at(-1)!.companies[0], { name: 'B Offices', state: 'checking' }, 'the one being checked comes first')
  await t.done('B Offices', true); await t.checking('A Offices'); await t.done('A Offices', false)
  assert.deepEqual(said.at(-1), { found: 3, checking: 0, confirmed: 1, companies: [{ name: 'C Offices', state: 'waiting' }] }, 'a confirmed company is a lead and a ruled-out one is gone: neither stays in the list')
  await t.found(['C Offices'])
  assert.equal(said.at(-1)!.found, 3, 'a company found twice is counted once')
})
test('a failing listener never fails the search', async () => {
  const t = new LiveProgressTracker(() => { throw new Error('store is busy') })
  await t.found(['A Offices']); await t.checking('A Offices')
})
test('the line reads like a person reporting in, and says nothing before a company is found', () => {
  assert.equal(liveProgressLine(null), null)
  assert.equal(liveProgressLine({ found: 0, checking: 0, confirmed: 0, companies: [] }), null)
  assert.equal(liveProgressLine({ found: 14, checking: 6, confirmed: 0, companies: [] }), 'Found 14 companies, checking proof on 6...')
  assert.equal(liveProgressLine({ found: 1, checking: 1, confirmed: 0, companies: [] }), 'Found 1 company, checking proof on 1...')
  assert.equal(liveProgressLine({ found: 20, checking: 3, confirmed: 5, companies: [] }), 'Found 20 companies, checking proof on 3, 5 confirmed so far...')
  assert.equal(liveProgressLine({ found: 20, checking: 0, confirmed: 5, companies: [] }), 'Found 20 companies, 5 confirmed so far.')
})
test('stored progress is read back only when it is well formed', () => {
  const p = { found: 2, checking: 1, confirmed: 0, companies: [{ name: 'A Offices', state: 'checking' }, { name: 'B Offices', state: 'waiting' }] }
  assert.deepEqual(parseLiveProgress(JSON.stringify(p)), p)
  for (const bad of [null, '', 'not json', '[]', JSON.stringify({ found: -1, checking: 0, confirmed: 0, companies: [] }), JSON.stringify({ found: 1, checking: 0, confirmed: 0 })]) assert.equal(parseLiveProgress(bad), null)
  assert.deepEqual(parseLiveProgress(JSON.stringify({ ...p, companies: [{ name: 'A', state: 'confirmed' }, { name: 5, state: 'waiting' }] }))!.companies, [], 'only companies still open are listed')
})

// Stored by the running attempt only, and served by the status read while the search runs.
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import * as runner from '../lib/scan/runner.ts'
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- private module internals reached by name in a test
type Internal = (...args: any[]) => any
const JOB = 'a'.repeat(24)
const seed = () => {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts,query,claimed_at) VALUES(?,'owner-a','Buyer search','offices','Oakville','running',1,'offices Oakville',CAST(strftime('%s','now') AS INTEGER))").run(JOB)
  return { db, job: { id: JOB, user_id: 'owner-a', attempts: 1, query: 'offices Oakville', icp: null, csv_domain: null } }
}
const progress: LiveProgress = { found: 14, checking: 6, confirmed: 0, companies: [{ name: 'A Offices', state: 'checking' }, { name: 'B Offices', state: 'waiting' }] }
test('the running attempt saves its progress and the status read serves it; a stale attempt or another tenant cannot write it', async () => {
  const save = (runner as unknown as Record<string, Internal>).saveLiveProgress
  assert.equal(typeof save, 'function')
  const { db, job } = seed()
  for (const change of [{ attempts: 2 }, { user_id: 'owner-b' }]) save(db, { ...job, ...change }, progress)
  assert.equal(db.prepare('SELECT live_progress FROM scan_jobs').pluck().get(), null)
  assert.equal((await readScanStatus(sqliteDb(db), 'owner-a', JOB))!.live, null, 'nothing to say yet')
  save(db, job, progress)
  assert.deepEqual((await readScanStatus(sqliteDb(db), 'owner-a', JOB))!.live, progress)
  assert.equal(await readScanStatus(sqliteDb(db), 'owner-b', JOB), undefined, 'another tenant sees nothing')
  db.prepare("UPDATE scan_jobs SET status='done', finished_at=CAST(strftime('%s','now') AS INTEGER) WHERE id=?").run(JOB)
  assert.equal((await readScanStatus(sqliteDb(db), 'owner-a', JOB))!.live, null, 'a finished search shows its leads, not progress')
  db.close()
})
