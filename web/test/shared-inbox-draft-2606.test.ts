// #2606, from the owner's live test on staging (two searches, December 23): every address found was a clinic's shared info@ inbox, yet
// a lead was approvable and its draft opened "Hi <first name>". The issue's acceptance: a shared inbox never makes a lead Ready or
// approvable, and no draft greets a person unless the address is that person's. The stored rows below are the shape the staging
// dental search saved (a co-owner named on the team page, the inbox the home page prints, a qualification read on the clinic's own
// site), with the clinic, the person and the addresses replaced.
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { addEnrichment } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { COMPANY_INBOX_LABEL, discoverApprove, discoverContact, discoverEmailLabel, discoverState, discoverStateBeforeRouting } from '../lib/discover/card.ts'
import { createDraft } from '../lib/outreach/service.ts'
import { acceptedMailbox, routedDomain } from './helpers/mailbox-evidence.ts'

const tenant = 'shared-inbox-workspace'
const jobId = 'shared-inbox-scan'
const leadId = 'b'.repeat(24)
const domain = 'maplegrovedental.example'
const inboxAddress = `info@${domain}`
const ownAddress = `amira.haddad@${domain}`
const said = 'Dr. Amira Haddad is a general dentist and co-owner of Maple Grove Dental.'
const shared = 'Only a shared inbox (such as info@ or sales@) is published for this lead, and that is not a contact.'

const person = { connector: 'discover', kind: 'person', value: 'Dr. Amira Haddad, co-owner', label: 'named on a public page', source_url: `https://www.${domain}/team` }
const inbox = { connector: 'discover', kind: 'email', value: inboxAddress, label: COMPANY_INBOX_LABEL, source_url: `https://www.${domain}/` }
// stored under the label the run gives it (lib/scan/runner.ts reads discoverEmailLabel)
const own = { connector: 'discover', kind: 'email', value: ownAddress, label: discoverEmailLabel(ownAddress, 'Dr. Amira Haddad', 'co-owner'), source_url: `https://www.${domain}/team` }
const qualification = { connector: 'discover', kind: 'qualification', value: 'MATCH 97/100: Maple Grove Dental - Your Dentist in Oakville', label: 'Qualified against your customer profile', source_url: `https://${domain}/` }

function storedLead(t: TestContext, rows: Record<string, string>[]) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, query, seller, offer)
    VALUES (?, ?, 'Harbourline Supply', 'Dental supply', 'Oakville, Ontario', 'running', 'dental clinics in Oakville, Ontario', 'Harbourline Supply', 'same-day dental supply delivery for clinics')`).run(jobId, tenant)
  db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt, date_status, source_kind, score, confidence, fit, intent, why)
    VALUES (?, ?, 'Dr. Amira Haddad', 'Maple Grove Dental', ?, ?, ?, ?, 'undated', 'discover', 65, 65, 4, 3, ?)`)
    .run(leadId, jobId, domain, said, `https://${domain}/`, said, 'As co-owner of a dental clinic in Oakville, Dr. Haddad would choose the clinic\'s suppliers.')
  const day = new Date().toISOString().slice(0, 10)
  for (const [i, row] of rows.entries()) addEnrichment(db, tenant, leadId, { ...row, confidence: null, source_date: day, retrieved_at: i + 1 } as never)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(jobId)
  return db
}
const drafted = (db: Database.Database) => db.prepare('SELECT to_email, body FROM outreach_messages WHERE tenant_id = ? AND lead_id = ?').get(tenant, leadId) as { to_email: string; body: string } | undefined

test('#2606 the staging dental lead whose only address is the clinic\'s info@ inbox is not approvable and gets no draft', t => {
  const db = storedLead(t, [qualification, person, inbox])
  assert.throws(() => createDraft(db, tenant, leadId, 'Harbourline Supply', { manual: true }), (e: Error & { code?: string }) => e.code === 'no_email_contact')
  assert.equal(drafted(db), undefined)
  const lead = { source_kind: 'discover', name: 'Dr. Amira Haddad', company_domain: domain, fit: 4, intent: 3, signal: said, why: said, date_status: 'undated', enrichments: [qualification, person, inbox] }
  assert.deepEqual(discoverApprove(lead as never), { ok: false, reason: shared })
  assert.equal(discoverContact(lead as never)?.email?.address, inboxAddress, 'the card still shows the clinic\'s inbox')
})

test('#2606 a dated lead whose only address is the company inbox is never Ready, even with positive mail routing', () => {
  const lead = { source_kind: 'discover', name: 'Dr. Amira Haddad', company_domain: domain, company: 'Maple Grove Dental', fit: 4, intent: 4,
    signal: 'Maple Grove Dental is hiring a dental receptionist.', why: said, event_date: new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10),
    event_date_proof: 'page_bound', date_status: 'verified', review_reason: null, enrichments: [person, inbox, acceptedMailbox(inboxAddress)] }
  assert.notEqual(discoverState(lead as never), 'ready_email')
  assert.notEqual(discoverStateBeforeRouting(lead as never), 'ready_email', 'a running search does not count it Ready either, so it keeps researching')
  const noOne = { ...lead, name: null, enrichments: [inbox, routedDomain(domain)] }
  assert.notEqual(discoverState(noOne as never), 'ready_email', 'with nobody named, the inbox is still no contact')
  assert.equal(discoverApprove(noOne as never).ok, false)
})

test('#2606 the person\'s own address beside the inbox is drafted to and greets them by first name', t => {
  const db = storedLead(t, [qualification, person, inbox, own])
  createDraft(db, tenant, leadId, 'Harbourline Supply', { manual: true })
  const m = drafted(db)
  assert.equal(m?.to_email, ownAddress)
  assert.match(m?.body ?? '', /^Hi Amira,\n/)
})

test('#2606 a draft to a shared inbox greets nobody by name', t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, query, seller, offer)
    VALUES (?, ?, 'Harbourline Supply', 'Dental supply', 'Oakville, Ontario', 'running', 'dental clinics hiring', 'Harbourline Supply', 'same-day dental supply delivery for clinics')`).run(jobId, tenant)
  db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, contact, signal, source_url, evidence_excerpt, confidence, score, human_confirmed_at, human_confirmed_from)
    VALUES (?, ?, 'Amira Haddad', 'Maple Grove Dental', ?, 'Maple Grove Dental is hiring a dental receptionist', ?, 'Maple Grove Dental is hiring a dental receptionist', 90, 80, 1800000000, 'test_review')`)
    .run(leadId, jobId, inboxAddress, `https://${domain}/careers`)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(jobId)
  createDraft(db, tenant, leadId, 'Harbourline Supply', { manual: true })
  const m = drafted(db)
  assert.equal(m?.to_email, inboxAddress)
  assert.match(m?.body ?? '', /^Hi there,\n/)
  assert.doesNotMatch(m?.body ?? '', /Amira/)
})
