import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateScan } from '../lib/scan/store.ts'
import { claimWatchAlerts, migrateWatch, writeWatchLeads } from '../lib/watch.ts'

const source = JSON.parse(readFileSync(new URL('./fixtures/349-revnu-source.json', import.meta.url), 'utf8')) as { url: string; title: string }
const at = (day: string) => Date.parse(`${day}T12:00:00Z`) / 1000

test('#1593 reruns flag a new dated signal once and share its alert across plays', async () => {
  const raw = new Database(':memory:')
  try {
    migrateScan(raw)
    migrateWatch(raw)
    const db = sqliteDb(raw)
    raw.prepare("INSERT INTO watches (id, user_id, query, icp, next_run_at) VALUES (?, ?, ?, '{}', 0)").run('first', 'tenant', 'funded startups')
    raw.prepare("INSERT INTO watches (id, user_id, query, icp, next_run_at) VALUES (?, ?, ?, '{}', 0)").run('second', 'tenant', 'funded startups')
    const addJob = raw.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, watch_id, created_at) VALUES (?, 'tenant', 'Revnu', '-', '-', 'running', ?, ?)")
    const finishJob = raw.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?")
    const addLead = raw.prepare("INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, score, fit, event_date, event_date_proof) VALUES (?, ?, 'George Jefferson', 'Revnu', NULL, ?, ?, 80, 4, '2026-10-01', 'page_bound')")
    addJob.run('prior', 'first', at('2026-09-30'))
    finishJob.run('prior')
    addJob.run('new', 'first', at('2026-10-02'))
    addLead.run('new-lead', 'new', source.title, source.url)
    addLead.run('z-duplicate-lead', 'new', source.title, source.url)
    finishJob.run('new')
    assert.equal(await writeWatchLeads(db, 'first', 'new'), 1)
    assert.equal(await claimWatchAlerts(db, 'first', 'new', at('2026-10-02')), 1)
    addJob.run('repeat', 'first', at('2026-10-03'))
    addLead.run('repeat-lead', 'repeat', source.title, source.url)
    finishJob.run('repeat')
    assert.equal(await writeWatchLeads(db, 'first', 'repeat'), 0)
    addJob.run('other-play', 'second', at('2026-10-03'))
    addLead.run('other-lead', 'other-play', source.title, source.url)
    finishJob.run('other-play')
    assert.equal(await writeWatchLeads(db, 'second', 'other-play'), 0)
    assert.deepEqual(raw.prepare('SELECT id, watch_new FROM leads ORDER BY id').all(), [
      { id: 'new-lead', watch_new: 1 }, { id: 'other-lead', watch_new: 0 }, { id: 'repeat-lead', watch_new: 0 }, { id: 'z-duplicate-lead', watch_new: 0 },
    ])
  } finally { raw.close() }
})
