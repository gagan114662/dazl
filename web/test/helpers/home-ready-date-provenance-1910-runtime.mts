import { acceptedMailbox } from './mailbox-evidence.ts'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { addEnrichment } from '../../lib/connectors/store.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { homeReady } from '../../lib/outreach/home-ready.ts'
import { PAGE_PROVEN_EMAIL_LABEL } from '../../lib/discover/card.ts'
import { setScanDb } from './tenant-route-db.ts'

const now = Math.floor(Date.now() / 1000)
const day = new Date((now - 86_400) * 1000).toISOString().slice(0, 10)
const tenant = 'home-ready-date-fixture'
const job = 'a'.repeat(24)
const db = new Database(':memory:')
try {
  migrateAllSqlite(db)
  setScanDb(db)
  db.prepare(`INSERT INTO scan_jobs
    (id, user_id, business_name, industry, location, query, status)
    VALUES (?, ?, 'Workspace', 'services', '-', 'Companies opening another site', 'running')`).run(job, tenant)

  const insert = db.prepare(`INSERT INTO leads
    (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt, event_date,
      event_date_proof, date_status, timing_note, source_kind, score, confidence, fit, intent, created_at)
    VALUES (?, ?, 'Lee Rivera', ?, ?, 'Opening another site', ?, 'Opening another site', ?,
      ?, 'unverified', ?, 'discover', 85, 85, 4, 4, ?)`)
  for (const [id, company, dateProof, timingNote] of [
    ['source-dated', 'Source fixture', 'page_bound', null],
    ['index-dated', 'Index fixture', null, 'The page prints no date. This is the day the search index dates the page.'],
  ] as const) {
    const host = `${id}.example`
    const source = `https://${host}/news`
    insert.run(id, job, company, host, source, day, dateProof, timingNote, now)
    for (const [kind, value] of [['person', 'Lee Rivera, Owner'], ['email', `lee.rivera@${host}`]]) {
      addEnrichment(db, tenant, id, {
        connector: 'discover', kind, value, label: kind === 'email' ? PAGE_PROVEN_EMAIL_LABEL : 'named on a public page', confidence: null,
        source_url: `https://${host}/team`, source_date: day, retrieved_at: now,
      })
    }
    addEnrichment(db, tenant, id, acceptedMailbox(`lee.rivera@${host}`, now))
  }
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job)

  // READY needs a verified work email (PAGE_PROVEN_EMAIL_LABEL, set above), a grade and a reason (4fb339bc), and a dated reason
  // (#2198, owner decision): a date only the search index gives is not one, so the index-dated lead is held for its date again.
  // The source-dated lead is READY, and HOT for its machine-proven event day.
  const results = await homeReady(tenant, now)
  assert.equal(results.judged, 2)
  assert.equal(results.ready, 1)
  assert.deepEqual(results.scans, [{ job_id: job, ready: 1 }])
  assert.deepEqual(results.companies.map(company => [company.lead_id, company.ready, company.heat ?? null]),
    [['source-dated', true, 'HOT'], ['index-dated', false, null]])
  assert.deepEqual(results.held.map(({ count, reason }) => ({ count, reason })), [
    { count: 1, reason: 'no event found' }, // #1592: this search asks for an event, and a search index's day proves none
  ])
} finally {
  db.close()
}
