// #855 (part of #727): a recipient contacted by play A is blocked in play B within the cooldown: not drafted to, not
// approved, not sent to, and not recorded as sent by hand. A play here is one search (scan job), as everywhere in outreach.
import { seedOffers } from './helpers/seed-offer.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { completeOAuth, startOAuth } from '../lib/gmail/oauth.ts'
import {
  approve, approveBlockReason, copyOutBlockReason, createDraft, draftBlockReason, manualDraftBlockReason, markSentManually,
  RECIPIENT_COOLDOWN_DAYS, saveSettings, sendBlockReason, sendMessage, type Deps,
} from '../lib/outreach/service.ts'

const DAY = 86400
const now = () => Math.floor(Date.now() / 1000)
const master = randomBytes(32)
const env = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'csecret', PUBLIC_BASE_URL: 'https://app.test' }
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status })
const tokenOk = (async (url: string) => (String(url).includes('token') ? json({ access_token: 'at-1' }) : json({}, 404))) as unknown as typeof fetch
const idToken = (email: string) => 'x.' + Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url') + '.y'

function setup() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); seedOffers(db); migrateConnectors(db)
  return db
}
function play(db: Database.Database, tenant: string, industry: string) {
  const job = createJob(db, tenant, { business_name: 'Acme', industry, location: 'Toronto' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  return job
}
function leadIn(db: Database.Database, job: string, contact: string) {
  const id = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence, fit, intent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, job, 'Northside Builders', contact, 'Hiring five roofers', 'https://news.example/a', 'Northside Builders is hiring five roofers', 85, null, null)
  db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE id=?").run(id)
  return id
}
// One lead in its own play, addressed to `contact`.
const playLead = (db: Database.Database, tenant: string, contact: string, industry: string) => leadIn(db, play(db, tenant, industry), contact)
const mark = (db: Database.Database, msgId: string, status: string, at: number) =>
  db.prepare('UPDATE outreach_messages SET status = ?, sent_at = ?, claimed_at = ? WHERE id = ?').run(status, status === 'sent' ? at : null, at, msgId)
async function mailbox(db: Database.Database, tenant: string, at: number) {
  saveSettings(db, tenant, { sender_name: 'Pat Smith', postal_address: '1 King St W, Toronto ON M5H 1A1, Canada' })
  const state = new URL(startOAuth(db, tenant, { env, now: at })).searchParams.get('state')!
  await completeOAuth(db, tenant, 'code', state, { env, master, now: at, fetchImpl: (async () => json({ refresh_token: 'rt-secret-123', scope: 'openid email https://www.googleapis.com/auth/gmail.send', id_token: idToken('me@acme.example') })) as unknown as typeof fetch })
}
const PAT = 'pat.lee@northside.example'

test('#855 draft: a recipient play A emailed yesterday is not drafted to from play B (recipient_cooldown)', () => {
  for (const status of ['sent', 'sending', 'uncertain']) {
    const db = setup()
    const a = playLead(db, 'A', PAT, 'roofing')
    const b = playLead(db, 'A', 'Pat.Lee@Northside.example', 'dental')
    mark(db, createDraft(db, 'A', a, 'Acme'), status, now() - DAY)
    assert.equal(draftBlockReason(db, 'A', b), 'recipient_cooldown', status)
    assert.equal(manualDraftBlockReason(db, 'A', b), 'recipient_cooldown', status)
    assert.throws(() => createDraft(db, 'A', b, 'Acme'), /recipient_cooldown/)
    assert.throws(() => createDraft(db, 'A', b, 'Acme', { manual: true }), /recipient_cooldown/)
    assert.equal((db.prepare('SELECT count(*) AS n FROM outreach_messages WHERE lead_id = ?').get(b) as { n: number }).n, 0, 'nothing drafted')
  }
})

test('#855 approve: a draft play B made before play A sent is not approved within the cooldown', async () => {
  const db = setup()
  await mailbox(db, 'A', now())
  const a = playLead(db, 'A', PAT, 'roofing')
  const b = playLead(db, 'A', PAT, 'dental')
  const ma = createDraft(db, 'A', a, 'Acme')
  const mb = createDraft(db, 'A', b, 'Acme')
  assert.equal(approveBlockReason(db, 'A', mb), null)
  mark(db, ma, 'sent', now() - 60)
  assert.equal(approveBlockReason(db, 'A', mb), 'recipient_cooldown')
  assert.throws(() => approve(db, 'A', mb), /recipient_cooldown/)
  assert.equal((db.prepare('SELECT status FROM outreach_messages WHERE id = ?').get(mb) as { status: string }).status, 'draft')
})

test('#855 send: two plays approved the same recipient; once play A is sent, play B is not sent or recorded as sent', async () => {
  const db = setup()
  const at = now()
  await mailbox(db, 'A', at)
  const ma = createDraft(db, 'A', playLead(db, 'A', PAT, 'roofing'), 'Acme')
  const mb = createDraft(db, 'A', playLead(db, 'A', PAT, 'dental'), 'Acme')
  approve(db, 'A', ma); approve(db, 'A', mb)
  const sent: string[] = []
  const deps: Deps = { env, master, now: at, baseUrl: 'https://app.test', fetchImpl: tokenOk, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'gm1' } }) as never }
  assert.equal(sendBlockReason(db, 'A', mb, { now: at }), null)
  assert.equal(await sendMessage(db, 'A', ma, deps), 'sent')
  assert.equal(sendBlockReason(db, 'A', mb, { now: at }), 'recipient_cooldown')
  assert.equal(copyOutBlockReason(db, 'A', mb, { now: at }), 'recipient_cooldown')
  await assert.rejects(sendMessage(db, 'A', mb, deps), /recipient_cooldown/)
  const rev = (db.prepare('SELECT words_rev FROM outreach_messages WHERE id = ?').get(mb) as { words_rev: number }).words_rev
  await assert.rejects(markSentManually(db, 'A', mb, { wordsRev: Number(rev), now: at }), /recipient_cooldown/)
  assert.equal(sent.length, 1, 'one email left for this recipient')
  assert.equal((db.prepare('SELECT status FROM outreach_messages WHERE id = ?').get(mb) as { status: string }).status, 'approved')
  // a retry of the email that did go is still the idempotent "sent"
  assert.equal(await sendMessage(db, 'A', ma, deps), 'sent')
})

test('#855 not blocked: past the cooldown, another address, another workspace, the same play, or an email that never went', () => {
  // play A holds one message to the address in `status`, `ago` seconds old; the answer is for a lead of another play
  const other = (status: string, ago: number) => {
    const db = setup()
    mark(db, createDraft(db, 'A', playLead(db, 'A', PAT, 'roofing'), 'Acme'), status, now() - ago)
    return { db, reason: draftBlockReason(db, 'A', playLead(db, 'A', PAT, 'dental')) }
  }
  // drafted, approved or skipped in play A is not contact
  for (const status of ['draft', 'approved', 'skipped']) assert.equal(other(status, 60).reason, null, status)
  assert.equal(other('sent', (RECIPIENT_COOLDOWN_DAYS + 1) * DAY).reason, null, 'the cooldown ended')
  const { db, reason } = other('sent', (RECIPIENT_COOLDOWN_DAYS - 1) * DAY)
  assert.equal(reason, 'recipient_cooldown', 'still inside the cooldown')
  assert.equal(draftBlockReason(db, 'A', playLead(db, 'A', 'sam.roy@southside.example', 'dental')), null, 'another address')
  // another workspace with the same address is never read
  assert.equal(draftBlockReason(db, 'B', playLead(db, 'B', PAT, 'dental')), null, 'another workspace')
  // a second lead of the SAME play keeps the existing per-recipient rules
  const job = play(db, 'A', 'roofing'), SAME = 'kim.ray@eastside.example'
  mark(db, createDraft(db, 'A', leadIn(db, job, SAME), 'Acme'), 'sent', now() - 60)
  assert.equal(draftBlockReason(db, 'A', leadIn(db, job, SAME)), null, 'same play')
  assert.equal(draftBlockReason(db, 'A', playLead(db, 'A', SAME, 'dental')), 'recipient_cooldown', 'and another play is held')
})
