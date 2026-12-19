// A mailbox check can arrive after a draft, after approval, or during the last await before dispatch.
// These tests use real SQLite stores and an in-process relay. No provider or recipient is contacted.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateSmtpMailboxes, saveSmtpMailbox } from '../lib/email/smtp-store.ts'
import { publishedAddressRefused } from '../lib/journey.ts'
import { migrateEmailGuess } from '../lib/people/email-pattern.ts'
import { createJob, migrateScan } from '../lib/scan/store.ts'
import { withCopyOut } from '../lib/outreach/copy-out.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { approve, approveBlockReason, copyOutBlockReason, createDraft, OutreachError, saveSettings, sendBlockReason, sendMessage, type Deps } from '../lib/outreach/service.ts'

const now = 1_800_000_000
const master = randomBytes(32)
const contact = 'dana@acme.example'
const alternate = 'dana.buyer@acme.example'
const source_url = 'https://acme.example/contact'
const refused = (e: unknown) => e instanceof OutreachError && e.code === 'undeliverable'
const insertCheck = `INSERT INTO lead_enrichments
  (id, tenant_id, lead_id, connector, kind, value, source_url, source_date, retrieved_at)
  VALUES (?, ?, 'lead', 'sitecrawl', ?, ?, ?, '2026-12-19', ?)`
const insertCandidate = `INSERT INTO email_candidates
  (tenant_id, lead_id, person, address, format, verification, checked_at)
  VALUES (?, 'lead', 'Dana Buyer', ?, 'first.last', ?, ?)`

function setup(t: TestContext) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateEmailGuess(db)
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT INTO users (id) VALUES ('A'), ('B')")
  migrateSmtpMailboxes(db)
  saveSettings(db, 'A', { sender_name: 'Pat Smith', postal_address: '100 Example Road, Suite 2, Exampletown EX 00000' })
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running', offer = 'We schedule roofing crews' WHERE id = ?").run(job)
  db.prepare(`INSERT INTO leads (id, scan_job_id, company, name, contact, signal, source_url, evidence_excerpt, confidence, human_confirmed_at)
    VALUES ('lead', ?, 'Acme', 'Dana Buyer', ?, 'Hiring roofers', ?, 'Acme is hiring roofers', 90, ?)`).run(job, contact, source_url, now)
  const draft = () => createDraft(db, 'A', 'lead', 'Seller', { manual: true })
  const check = (value: string, at: number, kind = 'deliverability') =>
    db.prepare(insertCheck).run(randomBytes(12).toString('hex'), 'A', kind, value, source_url, at)
  const candidate = (answer = 'undeliverable', at = now, tenant = 'A') =>
    db.prepare(insertCandidate).run(tenant, contact.toUpperCase(), answer, at)
  return { db, draft, check, candidate }
}

test('#1980 a verifier rejection after drafting prevents approval, including copy-out', t => {
  const { db, draft, candidate, check } = setup(t)
  const id = draft()
  candidate()
  check('@acme.example|mx_found', now + 1)
  assert.equal(approveBlockReason(db, 'A', id, { copyOut: true }), 'undeliverable')
  assert.throws(() => approve(db, 'A', id, false, { copyOut: true }), refused)
  assert.equal(db.prepare('SELECT status FROM outreach_messages WHERE id = ?').pluck().get(id), 'draft')
  check(contact + '|accepted', now + 2)
  approve(db, 'A', id, false, { copyOut: true })
  assert.equal(copyOutBlockReason(db, 'A', id, { now }), null)
})

test('#1980 no MX after approval prevents copying an earlier message', async t => {
  const { db, draft, check } = setup(t)
  const id = draft()
  approve(db, 'A', id, false, { copyOut: true })
  check('@acme.example|no_mx', now)
  assert.equal(copyOutBlockReason(db, 'A', id, { now }), 'undeliverable')
  const view = await withCopyOut(db, 'A', [{ id, status: 'approved' }], { master, now })
  assert.deepEqual(view.messages[0].copy_out, { held: 'undeliverable' })
})

test('#1980 a published, accepted alternate preserves lead eligibility without retargeting the rejected draft', t => {
  const { db, draft, check } = setup(t)
  const id = draft()
  check(contact + '|rejected', now)
  check(alternate, now, 'email')
  check(alternate + '|accepted', now + 1)
  const enrichments = db.prepare('SELECT * FROM lead_enrichments').all() as Parameters<typeof publishedAddressRefused>[0]['enrichments']
  assert.equal(publishedAddressRefused({ contact, source_url, evidence_excerpt: '', enrichments }), false)
  assert.throws(() => approve(db, 'A', id, false, { copyOut: true }), refused)
  assert.equal(db.prepare('SELECT to_email FROM outreach_messages WHERE id = ?').pluck().get(id), contact)
})

test('#1980 unverified and cross-tenant verdicts leave an eligible draft alone', t => {
  const { db, draft, candidate, check } = setup(t)
  candidate('undeliverable', now, 'B')
  check('@acme.example|catch_all', now)
  const id = draft()
  approve(db, 'A', id, false, { copyOut: true })
  assert.equal(copyOutBlockReason(db, 'A', id, { now }), null)
})

test('#1980 a refusal during SMTP lookup releases the claim with zero handoffs, then a newer acceptance allows retry', async t => {
  const { db, draft, candidate, check } = setup(t)
  await saveSmtpMailbox(sqliteDb(db), 'A', { host: 'smtp.acme.example', port: 465, username: 'pat@acme.example', password: 'local-test-only' }, master)
  const id = draft()
  approve(db, 'A', id)
  let lookups = 0
  const handoffs: string[] = []
  const deps: Deps = { master, now, baseUrl: 'https://app.test', smtp: {
    lookup: async () => { if (++lookups === 1) candidate(); return [{ address: '8.8.8.8', family: 4 }] },
    connect: () => ({
      sendMail: async message => {
        handoffs.push(message.envelope.to)
        return { accepted: [message.envelope.to], messageId: '<relay@acme.example>' }
      },
      close: () => {},
    }),
  } }
  await assert.rejects(sendMessage(db, 'A', id, deps), refused)
  assert.deepEqual(handoffs, [])
  assert.deepEqual(db.prepare('SELECT status, claimed_at, sent_at, error FROM outreach_messages WHERE id = ?').get(id),
    { status: 'approved', claimed_at: null, sent_at: null, error: 'undeliverable' })
  assert.equal(sendBlockReason(db, 'A', id, { now }), 'undeliverable')
  await assert.rejects(sendMessage(db, 'A', id, deps), refused)
  assert.equal(lookups, 1)
  check(contact + '|accepted', now + 1)
  assert.equal(await sendMessage(db, 'A', id, deps), 'sent')
  assert.deepEqual(handoffs, [contact])
})

for (const inaccessible of ['mailbox', 'delivery'] as const) {
  test('#2359 an unreadable ' + inaccessible + ' check holds approval and copy-out without exposing an address', async t => {
    const { db, draft } = setup(t)
    const id = draft()
    const breakRead = () => db.exec(inaccessible === 'mailbox'
      ? 'ALTER TABLE email_candidates RENAME COLUMN address TO unavailable'
      : 'ALTER TABLE lead_enrichments RENAME COLUMN retrieved_at TO unavailable')
    const restore = () => db.exec(inaccessible === 'mailbox'
      ? 'ALTER TABLE email_candidates RENAME COLUMN unavailable TO address'
      : 'ALTER TABLE lead_enrichments RENAME COLUMN unavailable TO retrieved_at')
    breakRead()
    assert.equal(approveBlockReason(db, 'A', id, { copyOut: true }), 'authority_unreadable')
    assert.throws(() => approve(db, 'A', id, false, { copyOut: true }),
      (e: unknown) => e instanceof OutreachError && e.code === 'authority_unreadable')
    assert.deepEqual(db.prepare('SELECT status, approved_hash FROM outreach_messages WHERE id = ?').get(id),
      { status: 'draft', approved_hash: null })
    restore()
    approve(db, 'A', id, false, { copyOut: true })
    breakRead()
    assert.equal(copyOutBlockReason(db, 'A', id, { now }), 'authority_unreadable')
    const view = await withCopyOut(db, 'A', [{ id, status: 'approved' }], { master, now })
    assert.deepEqual(view.messages[0].copy_out, { held: 'authority_unreadable' })
    assert.equal(db.prepare('SELECT sent_at FROM outreach_messages WHERE id = ?').pluck().get(id), null)
  })
}
