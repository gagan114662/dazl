import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { addEnrichment } from '../../lib/connectors/store.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { discoverJobCounts } from '../../lib/discover/state-db.ts'
import { homeReady } from '../../lib/outreach/home-ready.ts'
import { PAGE_PROVEN_EMAIL_LABEL } from '../../lib/discover/card.ts'
import { setScanDb } from './tenant-route-db.ts'

const now = Math.floor(Date.now() / 1000)
const day = new Date((now - 86_400) * 1000).toISOString().slice(0, 10)
const tenant = 'contact-channels-fixture'
const job = 'a'.repeat(24)
const profile = 'https://www.linkedin.com/in/lee-rivera/'
const db = new Database(':memory:')

try {
  migrateAllSqlite(db)
  setScanDb(db)
  db.prepare(`INSERT INTO scan_jobs
    (id, user_id, business_name, industry, location, query, status)
    VALUES (?, ?, 'Workspace', 'services', '-', 'Companies opening another site', 'running')`).run(job, tenant)
  const insert = db.prepare(`INSERT INTO leads
    (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt, event_date,
      event_date_proof, source_kind, score, confidence, fit, intent, created_at)
    VALUES (?, ?, 'Lee Rivera', ?, ?, 'Opening another site', ?, 'Opening another site', ?, ?, 'discover', 85, 85, 4, 4, ?)`)
  for (const [id, company, dated, linkedin] of [
    ['personal', 'Personal profile fixture', true, profile],
    ['work-email', 'Warehouse expansion fixture', true, profile],
    ['company', 'Shared contact fixture', true, 'https://www.linkedin.com/company/shared-fixture/'],
    ['undated', 'Undated signal fixture', false, profile],
  ] as const) {
    const domain = `${id}.example`
    insert.run(id, job, company, domain, `https://${domain}/news`, dated ? day : null, dated ? 'page_bound' : null, now)
    const add = (kind: string, value: string) => addEnrichment(db, tenant, id, {
      kind, value, connector: 'discover', label: kind === 'email' && id === 'work-email' ? PAGE_PROVEN_EMAIL_LABEL : null, confidence: null,
      source_url: `https://${domain}/team`, source_date: day, retrieved_at: now,
    })
    add('person', 'Lee Rivera, Owner')
    add('linkedin', linkedin)
    if (id === 'work-email') add('email', `lee.rivera@${domain}`)
    if (id === 'company') add('email', `info@${domain}`)
  }
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job)

  // Policy since this file was written: 4fb339bc (#2197) READY needs a verified work email (PAGE_PROVEN_EMAIL_LABEL), a grade
  // and a reason; 08e04d2b a named buyer with a confirmed role and their own LinkedIn profile is READY on LinkedIn
  // (SPEC.md step 3: "verified work email or LinkedIn"); #2198 (owner decision) READY needs a dated reason, so the undated
  // LinkedIn lead is held for its date. A company page or a shared inbox is still no contact.
  assert.deepEqual(await discoverJobCounts(sqliteDb(db), tenant, job), {
    found: 4, ready: 2, ready_email: 1, ready_linkedin: 1, ready_request: 0,
    no_contact: 1, review: 0, research: 1, rejected: 0,
  })
  const home = await homeReady(tenant, now)
  assert.equal(home.judged, 4)
  assert.equal(home.ready, 2)
  assert.deepEqual(home.scans, [{ job_id: job, ready: 2 }])
  const ready = home.companies.filter(company => company.ready)
  assert.deepEqual(ready.map(company => company.lead_id).sort(), ['personal', 'work-email'])
  const byEmail = ready.find(company => company.lead_id === 'work-email')!
  assert.equal(byEmail.details?.contact_name, 'Lee Rivera')
  assert.equal(byEmail.details?.email, 'lee.rivera@work-email.example')
  assert.equal(ready.find(company => company.lead_id === 'personal')?.details?.email ?? null, null, 'personal: ready on LinkedIn, never an email recipient')
  assert.equal(home.companies.find(company => company.lead_id === 'company')?.reason, 'no contact found yet')
  // #1592: this search asks for an event (opening another site), so a lead that proves none with its date is named for that.
  assert.equal(home.companies.find(company => company.lead_id === 'undated')?.reason, 'no event found')
} finally {
  db.close()
}
