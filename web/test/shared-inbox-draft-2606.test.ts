// #2606, from the owner's live test on staging (two searches, December 23): every address found was a clinic's shared info@ inbox, yet
// a lead was approvable and its draft opened "Hi <first name>". The issue's acceptance: a shared inbox never makes a lead Ready or
// approvable, and no draft greets a person unless the address is that person's. The stored rows below are the shape the staging
// dental search saved (a co-owner named on the team page, the inbox the home page prints, a qualification read on the clinic's own
// site), with the clinic, the person and the addresses replaced.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { addEnrichment } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { COMPANY_INBOX_LABEL, discoverApprove, discoverContact, discoverEmailLabel, discoverLikelyEmail, discoverLikelyReady, discoverState, discoverStateBeforeRouting, LIKELY_EMAIL_LABEL } from '../lib/discover/card.ts'
import { addressOfPerson } from '../lib/outreach/draft-copy.ts'
import { withCopyOut } from '../lib/outreach/copy-out.ts'
import { approve, approveBlockReason, copyOutBlockReason, createDraft, listMessages, markSentManually, OutreachError, saveSettings, sendBlockReason, sendMessage } from '../lib/outreach/service.ts'
import { acceptedMailbox } from './helpers/mailbox-evidence.ts'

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
const qualification = { connector: 'discover', kind: 'qualification', value: 'MATCH 97/100: Maple Grove Dental - Your Dentist in Cedarford', label: 'Qualified against your customer profile', source_url: `https://${domain}/` }

function storedLead(t: TestContext, rows: Record<string, string>[]) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, query, seller, offer)
    VALUES (?, ?, 'Harbourline Supply', 'Dental supply', 'Cedarford, Ontario', 'running', 'dental clinics in Cedarford, Ontario', 'Harbourline Supply', 'same-day dental supply delivery for clinics')`).run(jobId, tenant)
  db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt, date_status, source_kind, score, confidence, fit, intent, why)
    VALUES (?, ?, 'Dr. Amira Haddad', 'Maple Grove Dental', ?, ?, ?, ?, 'undated', 'discover', 65, 65, 4, 3, ?)`)
    .run(leadId, jobId, domain, said, `https://${domain}/`, said, 'As co-owner of a dental clinic in Cedarford, Dr. Haddad would choose the clinic\'s suppliers.')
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

test('#2606 a dated lead whose only address is the company inbox is never Ready, with or without mail routing', () => {
  const dated = (enrichments: Record<string, string>[]) => ({ source_kind: 'discover', name: 'Dr. Amira Haddad', company_domain: domain, company: 'Maple Grove Dental', fit: 4, intent: 4,
    signal: 'Maple Grove Dental is hiring a dental receptionist.', why: said, event_date: new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10),
    event_date_proof: 'page_bound', date_status: 'verified', review_reason: null, enrichments }) as never
  for (const lead of [dated([person, inbox]), dated([person, inbox, acceptedMailbox(inboxAddress)])]) {
    assert.equal(discoverState(lead), 'no_contact')
    assert.equal(discoverStateBeforeRouting(lead), 'no_contact', 'a running search does not count it Ready either, so it keeps researching')
  }
})

test('#2606 a likely address for the person is still offered when only the inbox is published, and greets them', t => {
  const likelyAddress = `amira.haddad@${domain}`
  const likely = { connector: 'discover', kind: 'likely_email', value: likelyAddress, label: LIKELY_EMAIL_LABEL, source_url: `https://www.${domain}/team` }
  // named without the title: the likely-address rule binds an address to the name as printed (nameBound), where "Dr." reads as a first name
  const untitled = { ...person, value: 'Amira Haddad, co-owner' }
  const lead = { source_kind: 'discover', name: 'Amira Haddad', company_domain: domain, fit: 4, intent: 3, signal: said, why: said, date_status: 'undated', enrichments: [qualification, untitled, inbox, likely] }
  assert.equal(discoverLikelyEmail(lead as never)?.address, likelyAddress)
  assert.equal(discoverLikelyReady(lead as never), true, 'the card offers "Draft to likely email"')
  const db = storedLead(t, [qualification, untitled, inbox, likely])
  createDraft(db, tenant, leadId, 'Harbourline Supply', { manual: true, likely: true })
  const m = drafted(db)
  assert.equal(m?.to_email, likelyAddress)
  assert.match(m?.body ?? '', /^Hi Amira,\n/)
})

test('#2606 a draft greets by name only at an address shaped like that person\'s own name', () => {
  const own: [string, string][] = [['amira.haddad@clinic.example', 'Dr. Amira Haddad'], ['ahaddad@clinic.example', 'Dr. Amira Haddad'], ['amira@clinic.example', 'Dr. Amira Haddad'],
    ['dr.haddad@clinic.example', 'Dr. Amira Haddad'], ['dana.ruiz@clinic.example', 'Dana Ruiz Jr.'], ['jose.nunez@clinic.example', 'José Núñez'], ['ann.lee@clinic.example', 'Ann Lee']]
  for (const [email, name] of own) assert.equal(addressOfPerson(email, name), true, `${email} is ${name}'s`)
  const notOwn: [string | null, string | null][] = [['info@clinic.example', 'Dr. Amira Haddad'], ['reception@clinic.example', 'Dr. Amira Haddad'], ['joanne@clinic.example', 'Ann Lee'],
    ['colleen.smith@clinic.example', 'Ann Lee'], ['jordan.kim@clinic.example', 'Dan Ruiz'], ['danielle@clinic.example', 'Dan Ruiz'], ['amira.haddad@clinic.example', ''], [null, 'Dr. Amira Haddad']]
  for (const [email, name] of notOwn) assert.equal(addressOfPerson(email, name), false, `${email} is not ${name}'s`)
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
    VALUES (?, ?, 'Harbourline Supply', 'Dental supply', 'Cedarford, Ontario', 'running', 'dental clinics hiring', 'Harbourline Supply', 'same-day dental supply delivery for clinics')`).run(jobId, tenant)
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

// #1926 (a lead dazl says not to email must not have an approvable draft): a release before #2606 drafted this lead to the clinic's
// inbox and counted it Ready. Its saved draft, written as that release wrote it, keeps its words and is not approved, copied out,
// recorded as sent or sent. The person's own address and the likely address they asked for still go ahead.
const savedDraft = (db: Database.Database, id: string, to: string, status: 'draft' | 'approved') => {
  const subject = 'Same-day supplies for Maple Grove Dental'
  const body = 'Hi Amira,\n\nAt Harbourline Supply we deliver dental supplies to clinics in Cedarford the same day.\n\nWould a short call next week help?'
  // the approval as approve() stores it: the hash of the exact recipient and words
  const approvedHash = status === 'approved' ? createHash('sha256').update(JSON.stringify([to, subject, body])).digest('hex') : null
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, approved_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, tenant, leadId, to, subject, body, status, approvedHash)
  return () => db.prepare('SELECT status, to_email, subject, body FROM outreach_messages WHERE id = ?').get(id)
}
const sender = (db: Database.Database) => saveSettings(db, tenant, { sender_name: 'Pat Example', postal_address: '100 Example Road, Exampletown EX 00000' })
const refused = (code: string) => (e: unknown) => e instanceof OutreachError && e.code === code
const inboxShapes: [string, Record<string, string>[], string][] = [
  ['the info@ inbox the home page prints', [qualification, person, inbox], inboxAddress],
  // #2251: the site prints one mailbox for several staff and in its footer, so it is the clinic's even though it spells her name
  ['a mailbox printed for several staff and in the footer', [qualification, person, { ...inbox, value: `amira@${domain}` }], `amira@${domain}`],
  // stored by a release before #1250, which kept a shared inbox under the plain published label
  ['an info@ inbox stored under the older published label', [qualification, person, { ...inbox, label: 'published on a public page' }], inboxAddress],
]

for (const [shape, rows, to] of inboxShapes) {
  test(`#1926 a draft saved before #2606 to ${shape} cannot be approved, and Outreach says why`, t => {
    const db = storedLead(t, rows)
    sender(db)
    const id = 'c'.repeat(24)
    const stored = savedDraft(db, id, to, 'draft')
    const before = stored()
    for (const copyOut of [false, true]) assert.equal(approveBlockReason(db, tenant, id, { skipAccount: true, copyOut }), 'lead_shared_inbox')
    assert.throws(() => approve(db, tenant, id, false, { copyOut: true }), refused('lead_shared_inbox'))
    assert.equal(listMessages(db, tenant).find(m => m.id === id)?.approval_hold, 'lead_shared_inbox')
    assert.deepEqual(stored(), before)
  })
}

test('#1926 an approved email to the clinic\'s info@ inbox from before #2606 is not copied out, recorded as sent or sent', async t => {
  const db = storedLead(t, [qualification, person, inbox])
  sender(db)
  const id = 'd'.repeat(24)
  const stored = savedDraft(db, id, inboxAddress, 'approved')
  const before = stored()
  assert.equal(copyOutBlockReason(db, tenant, id), 'lead_shared_inbox')
  assert.deepEqual((await withCopyOut(db, tenant, listMessages(db, tenant))).messages.find(m => m.id === id)?.copy_out, { held: 'lead_shared_inbox' })
  await assert.rejects(markSentManually(db, tenant, id, { wordsRev: 0 }), refused('lead_shared_inbox'))
  assert.equal(sendBlockReason(db, tenant, id, { skipAccount: true }), 'lead_shared_inbox')
  await assert.rejects(sendMessage(db, tenant, id), refused('lead_shared_inbox'))
  assert.deepEqual(stored(), before)
})

test('#1926 a draft to the person\'s own address or to the likely address they asked for is not held as a shared inbox', t => {
  const ownDb = storedLead(t, [qualification, person, inbox, own])
  const ownDraft = createDraft(ownDb, tenant, leadId, 'Harbourline Supply', { manual: true })
  assert.equal(approveBlockReason(ownDb, tenant, ownDraft, { skipAccount: true, copyOut: true }), null)

  const likely = { connector: 'discover', kind: 'likely_email', value: `amira.haddad@${domain}`, label: LIKELY_EMAIL_LABEL, source_url: `https://www.${domain}/team` }
  const likelyDb = storedLead(t, [qualification, { ...person, value: 'Amira Haddad, co-owner' }, inbox, likely])
  likelyDb.prepare("UPDATE leads SET name = 'Amira Haddad' WHERE id = ?").run(leadId)
  const likelyDraft = createDraft(likelyDb, tenant, leadId, 'Harbourline Supply', { manual: true, likely: true })
  assert.equal(approveBlockReason(likelyDb, tenant, likelyDraft, { skipAccount: true, copyOut: true }), null)
})
