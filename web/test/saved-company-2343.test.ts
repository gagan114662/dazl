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
    const today = new Date().toISOString().slice(0, 10)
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
    lead.run('gate-held', 'active-second', 'Sample Works', 'sample.example', 'Unverified signal', 'https://sample.example/unchecked', 46, null, null)
    lead.run('confirmed-hold', 'active-second', 'Old Works', 'old.example', 'Looked at the source', 'https://old.example/where', 72, null, null)
    raw.prepare("UPDATE leads SET human_confirmed_at = 1, human_confirmed_from = 'location_mismatch' WHERE id = 'confirmed-hold'").run()
    lead.run('ungraded', 'active-second', 'Sample Works', 'sample.example', 'Unknown event timing', 'https://sample.example/ungraded', 55, null, null)
    const date = raw.prepare("UPDATE leads SET intent = 3, event_date = ?, event_date_proof = 'page_bound' WHERE id = ?")
    for (const id of ['a1', 'a2', 'a6', 'ungraded']) date.run(today, id)
    raw.prepare("UPDATE leads SET intent = NULL WHERE id = 'ungraded'").run()
    finish.run('active-second')
    job.run('other-job', 'other')
    lead.run('b1', 'other-job', 'Another tenant record', 'sample.example', 'Foreign signal', 'https://sample.example/private', 50, null, null)
    lead.run('b2', 'other-job', 'Other Works', 'other.example', 'Other signal', 'https://other.example/jobs', 60, null, null)
    finish.run('other-job')
    const person = raw.prepare(`INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, source_url, source_date, retrieved_at)
      VALUES (?, ?, ?, 'discover', 'person', ?, ?, '2026-12-26', 1)`)
    person.run('foreign-enrichment', 'a1', 'other', 'Fixture Foreign, CEO', 'https://sample.example/private-team')
    person.run('person-a1', 'a1', 'active', 'Fixture Alpha, Founder', 'https://sample.example/team')
    person.run('person-a2', 'a2', 'active', 'Fixture Beta, Director', 'https://sample.example/leadership')
    person.run('foreign-person', 'b1', 'other', 'Fixture Foreign, CEO', 'https://sample.example/private-team')
    person.run('hold-person', 'c1', 'active', 'Fixture Held, Director', 'https://old.example/about')

    raw.prepare(`INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, source_url, source_date, retrieved_at)
      VALUES ('gate-marker', 'gate-held', 'active', 'scan:gate', 'gate_failed', 'fixture', 'https://sample.example/unchecked', '2026-12-26', 1)`).run()
    const db = sqliteDb(raw)
    const results = await readSavedCompany(db, 'active', 'sample.example')
    const rows = results.filter(row => !row.holdReason)
    assert.deepEqual(results.filter(row => row.holdReason).map(row => [row.id, row.holdReason, row.holdState, row.person]), [
      ['ungraded', 'event_timing_unconfirmed', 'research', null],
      ['gate-held', 'sales_hiring_check_failed', 'research', null],
    ])
    assert.deepEqual(rows.map(({ id, source, person }) => [id, source, person?.name, person?.source]), [
      ['a2', 'https://sample.example/jobs', 'Fixture Beta', 'https://sample.example/leadership'],
      ['a1', 'https://sample.example/news', 'Fixture Alpha', 'https://sample.example/team'],
    ])
    assert.deepEqual(await readSavedCompany(db, 'active', 'other.example'), [])
    assert.deepEqual((await readSavedCompany(db, 'active', 'www.www.sample.example')).map(row => row.id), ['a6'])
    assert.deepEqual(await readSavedCompany(db, 'other', 'sample.example').then(rows => rows.map(row => row.id)), ['b1'])
    assert.deepEqual(await readSavedCompany(db, 'active', 'sample.example/invalid'), [])
    const [confirmed, unconfirmed] = await readSavedCompany(db, 'active', 'old.example')
    assert.equal(confirmed.holdReason, 'location_mismatch')
    assert.equal(confirmed.holdState, 'research')
    assert.match(confirmed.holdNote ?? '', /different location/)
    assert.equal(confirmed.person, null)
    assert.equal(unconfirmed.holdReason, 'location_mismatch')
    assert.equal(unconfirmed.source, null)
    assert.equal(unconfirmed.person, null)
  } finally {
    raw.close()
  }
})

test('#2343 a Discovery profile match replaces the default date requirement, not fit grading or an explicit window', async () => {
  const raw = new Database(':memory:')
  try {
    migrateAllSqlite(raw)
    const db = sqliteDb(raw)
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status) VALUES ('broad','active','Seller','-','-','running')")
    const add = (id: string, job: string, fit: number | null) => db.run(
      "INSERT INTO leads (id,scan_job_id,company,company_domain,signal,source_url,source_kind,fit) VALUES (?,?,'Fixture Works','fixture.example','Operates three clinics with online booking','https://fixture.example/proof','discover',?)", [id, job, fit])
    await add('undated', 'broad', 4)
    await add('qualified', 'broad', 4)
    await add('ungraded-match', 'broad', null)
    await db.run("UPDATE scan_jobs SET status='done' WHERE id='broad'")
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,icp) VALUES ('window','active','Seller','-','-','running',?)", [JSON.stringify({ window_days: 30 })])
    await add('explicit-window', 'window', 4)
    await db.run("UPDATE scan_jobs SET status='done' WHERE id='window'")
    const qualify = (id: string, tenant: string) => db.run(
      "INSERT INTO lead_enrichments (id,lead_id,tenant_id,connector,kind,value,source_url,source_date,retrieved_at) VALUES (?,?,?,'discover','qualification','MATCH 86/100: Fixture profile','https://fixture.example/proof',?,1)", [id + ':' + tenant, id, tenant, '2026-12-26'])
    await qualify('undated', 'other')
    await qualify('qualified', 'active')
    await qualify('ungraded-match', 'active')
    await qualify('explicit-window', 'active')
    const rows = new Map((await readSavedCompany(db, 'active', 'fixture.example')).map(row => [row.id, row]))
    assert.equal(rows.get('qualified')?.holdReason, null)
    const ungraded = rows.get('ungraded-match')
    assert.equal(ungraded?.holdState, 'research')
    assert.ok(ungraded.holdReason)
    assert.match(ungraded.holdNote ?? '', /profile fit has not been checked yet/i)
    assert.equal(rows.get('undated')?.holdState, 'research')
    assert.match(rows.get('undated')?.holdNote ?? '', /signal has no date/)
    assert.equal(rows.get('explicit-window')?.holdReason, 'outside_window_undated')
    assert.match(rows.get('explicit-window')?.holdNote ?? '', /your time window/)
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
    await db.run("UPDATE leads SET intent=3, event_date=?, event_date_proof='page_bound' WHERE id='accepted'", [new Date().toISOString().slice(0, 10)])
    const savedIds = async () => (await readSavedCompany(db, 'active', 'sample.example')).map(row => row.id)
    assert.deepEqual(await savedIds(), ['accepted'], 'an unfinished candidate stays out of saved leads')
    await db.run("UPDATE scan_jobs SET status='done',enrich_finished_at=1 WHERE id='current'")
    assert.deepEqual(await savedIds(), ['accepted'], 'an unverified candidate stays out after final checks')
  } finally {
    raw.close()
  }
})
