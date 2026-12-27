// GetFoolish/dazl-qa#32: a scan ended by bulk SQL outside the runner (the stale-scan reapers and the shutdown
// hand-back) reports the same ONE event an ordinary failed scan reports (lib/scan/failure-report.ts
// reportScanFailure), once per job and attempt. A scan the reaper or the hand-back only puts back to 'pending' is not
// an ending and reports nothing; a reaped staging check and the expected endings stay unreported.
// In-memory stores, synthetic rows, a stub reporter: no network, no paid call.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { bothEngines } from './helpers/engines.ts'
import * as Legacy from '../lib/scan/store.ts'
import * as S from '../lib/scan/store-db.ts'
import { reapStaleScans } from '../lib/queue/scan-claimer.ts'
import { trialDay } from '../lib/billing/trial-budget.ts'
import { requeueInFlightForShutdown, trackInFlight } from '../lib/scan/runner.ts'
import { reportScanFailure, resetScanFailureReports, setScanFailureReporter, type ScanFailureEvent } from '../lib/scan/failure-report.ts'

const A = 'a'.repeat(32), T0 = 1_800_000_000
function stub() {
  const seen: ScanFailureEvent[] = []
  resetScanFailureReports()
  const restore = setScanFailureReporter(e => { seen.push(e) })
  return { seen, restore }
}
const byJob = (seen: ScanFailureEvent[]) => [...seen].sort((a, b) => a.job.localeCompare(b.job))

// ---- the synchronous SQLite store (production): reapStaleJobs and the shutdown hand-back ----
const mk = () => { const db = new Database(':memory:'); Legacy.migrateScan(db); return db }
const LONG_AGO = () => Math.floor(Date.now() / 1000) - 10 * 3600
const job = (db: Database.Database, id: string, attempts: number, claimedAt = LONG_AGO()) =>
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts, claimed_at, created_at) VALUES (?, ?, 'Biz', 'software', 'Toronto', 'running', ?, ?, ?)").run(id, A, attempts, claimedAt, T0)
const call = (db: Database.Database, id: string, status: string) =>
  db.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, status, created_at) VALUES (?, ?, ?, 1, 'llm.anthropic', 0.01, ?, ?)").run(`${id}-c`, A, id, status, T0)
const st = (db: Database.Database, id: string) => db.prepare('SELECT status, error FROM scan_jobs WHERE id = ?').get(id)

test('sync reaper: a last-attempt scan ends timeout and one holding a reserved paid call ends accounting_uncertain; each reports once; a re-queued scan reports nothing', () => {
  const s = stub()
  try {
    const db = mk()
    job(db, 'last', 3); job(db, 'unsettled', 1); call(db, 'unsettled', 'reserved'); job(db, 'retry', 1); job(db, 'live', 1, Math.floor(Date.now() / 1000))
    Legacy.reapStaleJobs(db)
    assert.deepEqual(st(db, 'last'), { status: 'failed', error: 'timeout' })
    assert.deepEqual(st(db, 'unsettled'), { status: 'failed', error: 'accounting_uncertain' })
    assert.deepEqual(st(db, 'retry'), { status: 'pending', error: null })
    assert.deepEqual(st(db, 'live'), { status: 'running', error: null })
    assert.deepEqual(byJob(s.seen), [
      { code: 'timeout', job: 'last', attempt: 3, provider_error: 'none' },
      { code: 'accounting_uncertain', job: 'unsettled', attempt: 1, provider_error: 'uncertain' },
    ])
    Legacy.reapStaleJobs(db); Legacy.getJob(db, A, 'last')   // every status read runs the reaper again
    assert.equal(s.seen.length, 2, 'a later reaper pass reports nothing more')
  } finally { s.restore() }
})

test('sync reaper: a reaped staging check (staging_check_interrupted) is not reported', () => {
  const s = stub()
  try {
    const db = mk()
    db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts, claimed_at, created_at) VALUES ('chk', ?, 'dazl real-company Find work email check (staging test)', 'staging check', 'staging check', 'running', 0, NULL, ?)").run(A, LONG_AGO())
    Legacy.reapStaleJobs(db)
    assert.deepEqual(st(db, 'chk'), { status: 'failed', error: 'staging_check_interrupted' })
    assert.deepEqual(s.seen, [])
  } finally { s.restore() }
})

test('shutdown hand-back: a scan it ends (last attempt: timeout; reserved paid call: accounting_uncertain) reports once; a scan handed back to pending reports nothing', () => {
  const s = stub()
  try {
    const db = mk()
    const now = Math.floor(Date.now() / 1000)
    // 'unsettled': an EARLIER attempt's paid call is still reserved (this attempt's own model call would be recorded 'kept' and the scan handed back, #1157)
    job(db, 'last', 3, now); job(db, 'unsettled', 2, now); call(db, 'unsettled', 'reserved'); job(db, 'handed', 1, now)
    const offs = [{ id: 'last', attempts: 3 }, { id: 'unsettled', attempts: 2 }, { id: 'handed', attempts: 1 }].map(j => trackInFlight({ ...j, user_id: A } as never))
    try {
      assert.equal(requeueInFlightForShutdown(db), 1)
      assert.deepEqual(st(db, 'last'), { status: 'failed', error: 'timeout' })
      assert.deepEqual(st(db, 'unsettled'), { status: 'failed', error: 'accounting_uncertain' })
      assert.deepEqual(st(db, 'handed'), { status: 'pending', error: null })
      assert.deepEqual(byJob(s.seen), [
        { code: 'timeout', job: 'last', attempt: 3, provider_error: 'none' },
        { code: 'accounting_uncertain', job: 'unsettled', attempt: 2, provider_error: 'uncertain' },
      ])
      requeueInFlightForShutdown(db); Legacy.reapStaleJobs(db)
      assert.equal(s.seen.length, 2, 'a second hand-back and a reaper pass report nothing more')
    } finally { for (const off of offs) off() }
  } finally { s.restore() }
})

test('shutdown hand-back: an ending that is rolled back reports nothing', (t) => {
  const db = mk(), s = stub()
  try {
    const now = Math.floor(Date.now() / 1000)
    job(db, 'last', 3, now)
    db.prepare("UPDATE scan_jobs SET funded_by = 'trial' WHERE id = ?").run('last')
    db.prepare('INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('last-booking', A, 'last', 0.30, trialDay(now, 'UTC'), now)
    // The job's ending must be written before the following settlement can fail and roll it back.
    db.exec(`CREATE TRIGGER fail_trial_settlement BEFORE UPDATE OF settled_at ON trial_reservations
      BEGIN SELECT RAISE(ABORT, 'trial settlement write failed'); END;`)
    const errors = t.mock.method(console, 'error', () => {})
    const off = trackInFlight({ id: 'last', attempts: 3, user_id: A } as never)
    try { requeueInFlightForShutdown(db) } finally { off() }
    assert.match(String(errors.mock.calls[0]?.arguments[0]), /trial settlement write failed/)
    assert.deepEqual(st(db, 'last'), { status: 'running', error: null }, 'the ending was rolled back (the lease reaper ends it later)')
    assert.deepEqual(s.seen, [])
  } finally { s.restore(); db.close() }
})

// ---- the Db-layer reapers (both engines) ----
async function stale(db: Parameters<typeof S.createJob>[0], attempts: number, reserved: boolean) {
  const id = await S.createJob(db, A, { business_name: 'Biz', industry: 'software', location: 'Toronto' }, null, T0)
  await db.run("UPDATE scan_jobs SET status = 'running', attempts = ?, claimed_at = ? WHERE id = ?", [attempts, T0, id])
  if (reserved) await db.run('INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, status, created_at) VALUES (?, ?, ?, ?, ?, 0.01, ?, ?)', [`${id}-0`, A, id, attempts, 'llm.anthropic', 'reserved', T0])
  return id
}
const seedUser = (db: Parameters<typeof S.createJob>[0]) => db.run("INSERT INTO users (id, email, password_hash, salt) VALUES (?, 'a@example.test', 'x', 'y') ON CONFLICT DO NOTHING", [A]).catch(() => {})

bothEngines('Db-layer reaper (store-db reapStaleJobs): the scans it ends report once each; the re-queued one does not; the count it returns is unchanged', async ({ db }) => {
  const s = stub()
  try {
    await seedUser(db)
    const last = await stale(db, 3, false), unsettled = await stale(db, 2, true), retry = await stale(db, 1, false)
    assert.equal(await S.reapStaleJobs(db, T0 + 10 * 3600), 3)
    assert.equal((await db.get<{ status: string }>('SELECT status FROM scan_jobs WHERE id = ?', [retry]))!.status, 'pending')
    assert.deepEqual(byJob(s.seen), byJob([
      { code: 'timeout', job: last, attempt: 3, provider_error: 'none' },
      { code: 'accounting_uncertain', job: unsettled, attempt: 2, provider_error: 'uncertain' },
    ]))
    assert.equal(await S.reapStaleJobs(db, T0 + 10 * 3600), 0)
    assert.equal(s.seen.length, 2)
  } finally { s.restore() }
})

bothEngines('shared-queue reaper (scan-claimer reapStaleScans): the scans it ends report once each; the re-queued one does not', async ({ db }) => {
  const s = stub()
  try {
    await seedUser(db)
    const last = await stale(db, 3, false), unsettled = await stale(db, 1, true), retry = await stale(db, 1, false)
    assert.equal(await reapStaleScans(db, 60, T0 + 3600), 3)
    assert.equal((await db.get<{ status: string }>('SELECT status FROM scan_jobs WHERE id = ?', [retry]))!.status, 'pending')
    assert.deepEqual(byJob(s.seen), byJob([
      { code: 'timeout', job: last, attempt: 3, provider_error: 'none' },
      { code: 'accounting_uncertain', job: unsettled, attempt: 1, provider_error: 'uncertain' },
    ]))
    await reapStaleScans(db, 60, T0 + 3600)
    assert.equal(s.seen.length, 2)
  } finally { s.restore() }
})

test('the expected endings stay unreported: nothing found, a spending stop, a user cancel', () => {
  const s = stub()
  try {
    for (const code of ['no_candidates', 'no_discovery', 'budget_stopped', 'cancelled']) assert.equal(reportScanFailure({ id: `job-${code}`, attempts: 1 }, code, null), false, code)
    assert.deepEqual(s.seen, [])
  } finally { s.restore() }
})
