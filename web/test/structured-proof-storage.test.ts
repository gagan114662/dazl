import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createQueryJob, migrateScan } from '../lib/scan/store.ts'

for (const existing of [false, true]) {
  test('structured proof survives insert-or-ignore on ' + (existing ? 'an upgraded database' : 'a fresh database'), t => {
    const db = new Database(':memory:')
    t.after(() => db.close())
    if (existing) {
      db.exec(`CREATE TABLE "leads" (
        id TEXT PRIMARY KEY, scan_job_id TEXT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
        name TEXT, company TEXT, contact TEXT, signal TEXT, source_url TEXT, score INTEGER, created_at INTEGER DEFAULT 1,
        event_date_proof TEXT CHECK (event_date_proof IS NULL OR event_date_proof IN ('page_bound','ats_structured'))
      )
      `)
      db.exec(`CREATE INDEX old_lead_company ON leads(company);
        CREATE VIEW old_companies AS SELECT company FROM leads;
        CREATE TRIGGER old_guard BEFORE DELETE ON leads BEGIN SELECT RAISE(ABORT, 'protected row'); END;`)
    }
    migrateAllSqlite(db)
    const job = createQueryJob(db, 'T', { query: 'Dental clinics expanding', seller: 'Clinic fit-out contractor' })
    db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
    const save = (proof: string) => db.prepare(`INSERT OR IGNORE INTO leads
      (id, scan_job_id, company, signal, source_url, event_date, event_date_proof)
      VALUES (?, ?, 'Test Clinic', 'New clinic', 'https://clinic.example/news', '2026-12-10', ?)`).run(proof, job, proof).changes
    assert.equal(save('page_bound'), 1)
    assert.equal(save('ats_structured'), 1)
    assert.equal(save('page_structured'), 1)
    assert.equal(save('unrelated_date'), 0)
    migrateScan(db)
    assert.deepEqual(db.prepare('SELECT event_date_proof FROM leads ORDER BY id').pluck().all(), ['ats_structured', 'page_bound', 'page_structured'])
    if (existing) {
      assert.equal(db.prepare('SELECT count(*) FROM old_companies').pluck().get(), 3)
      assert.equal(db.prepare('SELECT count(*) FROM leads INDEXED BY old_lead_company').pluck().get(), 3)
      assert.throws(() => db.exec("DELETE FROM leads WHERE id = 'page_bound'"), /protected row|cannot|immutable|delete/i)
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'old_guard'").get())
    }
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  })
}
