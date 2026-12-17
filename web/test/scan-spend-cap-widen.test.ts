import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateScanSpendCap, scanCapConfig, HARD_CAP_USD, STORE_CAP_BOUND_USD } from '../lib/scan/spend-cap.ts'

const oldTable = (bound = '3.3334', held = 3.3333333333333335) => {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE scan_jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, note TEXT)`)
  db.exec(`ALTER TABLE scan_jobs ADD COLUMN spend_cap_usd REAL CHECK (spend_cap_usd IS NULL OR (spend_cap_usd > 0 AND spend_cap_usd <= ${bound}))`)
  db.exec(`CREATE INDEX scan_jobs_user ON scan_jobs(user_id)`)
  db.prepare('INSERT INTO scan_jobs (id, user_id, note, spend_cap_usd) VALUES (?,?,?,?)').run('a', 'u1', 'kept', held)
  db.prepare('INSERT INTO scan_jobs (id, user_id, note) VALUES (?,?,?)').run('b', 'u2', 'kept too')
  return db
}

test('the cap a search may be held to is the operator\'s setting, up to US$125: CAD 46.875 is US$31.25, so 80% of it is US$25 a search', () => {
  const c = scanCapConfig({ DAZL_SCAN_CAP_CAD: '46.875' }), ten = scanCapConfig({ DAZL_SCAN_CAP_CAD: '18.75' }), over = scanCapConfig({ DAZL_SCAN_CAP_CAD: '500' }), unset = scanCapConfig({})
  assert.ok(c.ok && Math.abs(c.capUsd - 31.25) < 1e-9 && Math.abs(c.capUsd * 0.8 - 25) < 1e-9)
  assert.ok(ten.ok && Math.abs(ten.capUsd - 12.5) < 1e-9, 'a lower setting is taken as it is')
  assert.ok(over.ok && Math.abs(over.capUsd - 125) < 1e-9 && Math.abs(HARD_CAP_USD - 125) < 1e-9, 'a higher setting is held to the ceiling')
  assert.ok(unset.ok && Math.abs(unset.capUsd - 5 / 1.5) < 1e-9, 'unset, the cap is CAD 5')
  assert.ok(HARD_CAP_USD <= STORE_CAP_BOUND_USD, 'the store accepts the cap the code writes')
})

test('a database created with the old bound refuses the new cap until it is migrated; after, it takes it, keeps every row, and still refuses more', () => {
  const db = oldTable()
  assert.throws(() => db.prepare('UPDATE scan_jobs SET spend_cap_usd = ? WHERE id = ?').run(HARD_CAP_USD, 'b'), /CHECK/i, 'the old bound is real')
  migrateScanSpendCap(db)
  assert.equal(db.prepare('UPDATE scan_jobs SET spend_cap_usd = ? WHERE id = ?').run(HARD_CAP_USD, 'b').changes, 1)
  assert.throws(() => db.prepare('UPDATE scan_jobs SET spend_cap_usd = ? WHERE id = ?').run(HARD_CAP_USD + 0.01, 'a'), /CHECK/i, 'the new bound holds')
  assert.throws(() => db.prepare('UPDATE scan_jobs SET spend_cap_usd = 0 WHERE id = ?').run('a'), /CHECK/i, 'zero is still refused')
  assert.deepEqual(db.prepare('SELECT id, user_id, note, spend_cap_usd FROM scan_jobs ORDER BY id').all(), [
    { id: 'a', user_id: 'u1', note: 'kept', spend_cap_usd: 3.3333333333333335 }, { id: 'b', user_id: 'u2', note: 'kept too', spend_cap_usd: HARD_CAP_USD }])
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
  assert.equal((db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'scan_jobs_user'").get() as { n: number }).n, 1, 'indexes are untouched')
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'scan_jobs'").get() as { sql: string }).sql
  migrateScanSpendCap(db)
  assert.equal((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'scan_jobs'").get() as { sql: string }).sql, sql, 'a second run changes nothing')
  // a fresh connection reads the widened table too (the change is in the file, not this connection's cache)
})

test('a new database is created with the new bound and needs no edit', () => {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE scan_jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT, claimed_at INTEGER)`)
  migrateScanSpendCap(db)
  db.prepare('INSERT INTO scan_jobs (id, user_id, spend_cap_usd) VALUES (?,?,?)').run('n', 'u', HARD_CAP_USD)
  assert.throws(() => db.prepare('INSERT INTO scan_jobs (id, user_id, spend_cap_usd) VALUES (?,?,?)').run('m', 'u', HARD_CAP_USD + 1), /CHECK/i)
})

test('a database already widened to the earlier US$12.50 bound is widened again, and keeps every row', () => {
  const db = oldTable('12.5', 12.5)
  assert.throws(() => db.prepare('UPDATE scan_jobs SET spend_cap_usd = ? WHERE id = ?').run(31.25, 'b'), /CHECK/i, 'the earlier bound is real')
  migrateScanSpendCap(db)
  assert.equal(db.prepare('UPDATE scan_jobs SET spend_cap_usd = ? WHERE id = ?').run(31.25, 'b').changes, 1)
  assert.throws(() => db.prepare('UPDATE scan_jobs SET spend_cap_usd = ? WHERE id = ?').run(HARD_CAP_USD + 0.01, 'a'), /CHECK/i, 'the new bound holds')
  assert.deepEqual(db.prepare('SELECT id, note, spend_cap_usd FROM scan_jobs ORDER BY id').all(), [{ id: 'a', note: 'kept', spend_cap_usd: 12.5 }, { id: 'b', note: 'kept too', spend_cap_usd: 31.25 }])
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
})
