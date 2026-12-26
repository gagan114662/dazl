import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateScan } from '../lib/scan/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { markCompanyFirstBudget } from '../lib/company-first/product-discovery.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { readSavedCompany } from '../lib/scan/saved-company.ts'

test('#2343 groups saved leads and their sourced people by website within the active workspace', async () => {
  const raw = new Database(':memory:')
  try {
    migrateScan(raw)
    migrateConnectors(raw)
    const job = raw.prepare("INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location, created_at) VALUES (?, ?, 'running', 'Example', '-', '-', 1)")
    const finish = raw.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?")

    const lead = raw.prepare(`INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, score, created_at, review_reason, quarantined_at)
      VALUES (?, ?, '', ?, ?, ?, ?, 80, ?, ?, ?)`)
    job.run('active-first', 'active')
    lead.run('a1', 'active-first', 'Sample Works', ' WWW.SAMPLE.EXAMPLE ', 'Opened a location', 'https://sample.example/news', 10, null, null)
    finish.run('active-first')
    job.run('active-second', 'active')
    lead.run('a2', 'active-second', 'Sample Works', 'sample.example', 'Hiring a director', 'https://sample.example/jobs', 20, null, null)
    lead.run('a3', 'active-second', 'Sample Works', 'unrelated.example', 'Unrelated same name', 'https://unrelated.example/news', 30, null, null)
    lead.run('a4', 'active-second', 'Sample Works', 'sample.example', 'Rejected lead', 'https://sample.example/old', 40, null, 40)
    lead.run('a5', 'active-second', 'Sample Works', 'sample.example', 'Low fit', 'https://sample.example/weak', 41, null, null)
    raw.prepare("UPDATE leads SET fit = 1 WHERE id = 'a5'").run()
    lead.run('a6', 'active-second', 'Subdomain Works', 'www.www.sample.example', 'Independent site', 'https://www.www.sample.example/jobs', 45, null, null)
    lead.run('c1', 'active-second', 'Old Works', 'old.example', 'Old signal', 'https://[invalid', 70, 'location_mismatch', null)
    finish.run('active-second')
    job.run('other-job', 'other')
    lead.run('b1', 'other-job', 'Another tenant record', 'sample.example', 'Foreign signal', 'https://sample.example/private', 50, null, null)
    lead.run('b2', 'other-job', 'Other Works', 'other.example', 'Other signal', 'https://other.example/jobs', 60, null, null)
    finish.run('other-job')
    const person = raw.prepare(`INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, source_url, source_date, retrieved_at)
      VALUES (?, ?, ?, 'discover', 'person', ?, ?, '2026-12-26', 1)`)
    person.run('foreign-enrichment', 'a1', 'other', 'Robin Park, CEO', 'https://sample.example/private-team')
    person.run('person-a1', 'a1', 'active', 'Maya Ellis, Founder', 'https://sample.example/team')
    person.run('person-a2', 'a2', 'active', 'Riley Abrams, Director', 'https://sample.example/leadership')
    person.run('foreign-person', 'b1', 'other', 'Robin Park, CEO', 'https://sample.example/private-team')
    person.run('hold-person', 'c1', 'active', 'Elaine Ward, Director', 'https://old.example/about')

    const db = sqliteDb(raw)
    const rows = await readSavedCompany(db, 'active', 'sample.example')
    assert.deepEqual(rows.map(({ id, source, person }) => [id, source, person?.name, person?.source]), [
      ['a2', 'https://sample.example/jobs', 'Riley Abrams', 'https://sample.example/leadership'],
      ['a1', 'https://sample.example/news', 'Maya Ellis', 'https://sample.example/team'],
    ])
    assert.deepEqual(await readSavedCompany(db, 'active', 'other.example'), [])
    assert.deepEqual((await readSavedCompany(db, 'active', 'www.www.sample.example')).map(row => row.id), ['a6'])
    assert.deepEqual(await readSavedCompany(db, 'other', 'sample.example').then(rows => rows.map(row => row.id)), ['b1'])
    assert.deepEqual(await readSavedCompany(db, 'active', 'sample.example/invalid'), [])
    const [unconfirmed] = await readSavedCompany(db, 'active', 'old.example')
    assert.equal(unconfirmed.source, null)
    assert.equal(unconfirmed.person, null)
  } finally {
    raw.close()
  }
})

test('#2343 keeps company-first candidates out before and after final checks with no accepted proof', async () => {
  const raw = new Database(':memory:')
  try {
    migrateAllSqlite(raw)
    const db = sqliteDb(raw)
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status) VALUES ('historical','active','Seller','-','-','running')")
    await db.run("INSERT INTO leads (id,scan_job_id,company,company_domain,signal,source_url) VALUES ('accepted','historical','Sample Works','sample.example','Sourced proof','https://sample.example/news')")
    await db.run("UPDATE scan_jobs SET status='done' WHERE id='historical'")
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,run_budget) VALUES ('current','active','Seller','-','-','running',?)", [markCompanyFirstBudget(null)])
    await db.run("INSERT INTO leads (id,scan_job_id,company,company_domain,signal,source_url,review_reason) VALUES ('candidate','current','Sample Works','sample.example','Unproven proof','https://sample.example/unproven','quote_unconfirmed')")
    const savedIds = async () => (await readSavedCompany(db, 'active', 'sample.example')).map(row => row.id)
    assert.deepEqual(await savedIds(), ['accepted'], 'an unfinished candidate stays out of saved leads')
    await db.run("UPDATE scan_jobs SET status='done',enrich_finished_at=1 WHERE id='current'")
    assert.deepEqual(await savedIds(), ['accepted'], 'an unverified candidate stays out after final checks')
  } finally {
    raw.close()
  }
})
