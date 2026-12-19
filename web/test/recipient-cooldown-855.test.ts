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
import { migrateSequences } from '../lib/outreach/sequences.ts'
import { migrateReplies } from '../lib/outreach/replies.ts'
import { RECIPIENT_COOLDOWN_WORDS, RECIPIENT_CONTACTED_SINCE_WORDS } from '../lib/outreach/recipient-cooldown.ts'
import {
  approve, approveBlockReason, copyOutBlockReason, createDraft, draftBlockReason, editDraft, manualDraftBlockReason, markSentManually,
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

test('#855 send: two plays approved the same recipient; once play A is sent, play B is not sent or offered for copy-out', async () => {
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

const statusOf = (db: Database.Database, id: string) => (db.prepare('SELECT status FROM outreach_messages WHERE id = ?').get(id) as { status: string }).status
const revOf = (db: Database.Database, id: string) => Number((db.prepare('SELECT words_rev FROM outreach_messages WHERE id = ?').get(id) as { words_rev: number }).words_rev)
// The store as another process would change it: `then` runs once, right after the nth read of the cooldown rule.
function afterCooldownRead(db: Database.Database, nth: number, then: () => void): Database.Database {
  let seen = 0
  return new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (prop !== 'prepare') return typeof v === 'function' ? v.bind(target) : v
      return (sql: string) => {
        const st = target.prepare(sql)
        if (!sql.includes('recipient-cooldown')) return st
        return new Proxy(st, { get(s, p) {
          const f = Reflect.get(s, p, s)
          if (p !== 'get') return typeof f === 'function' ? f.bind(s) : f
          return (...args: unknown[]) => { const row = s.get(...args); if (++seen === nth) then(); return row }
        } })
      }
    },
  })
}

test('#855 record: emails the person already sent themselves from two plays are both recorded ("I sent it"), never refused by the cooldown', async () => {
  const db = setup()
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT INTO users (id) VALUES ('A')")
  const at = now()
  saveSettings(db, 'A', { sender_name: 'Pat Smith', postal_address: '1 King St W, Toronto ON M5H 1A1, Canada' })
  const ma = createDraft(db, 'A', playLead(db, 'A', PAT, 'roofing'), 'Acme')
  const mb = createDraft(db, 'A', playLead(db, 'A', PAT, 'dental'), 'Acme')
  const mc = createDraft(db, 'A', playLead(db, 'A', PAT, 'plumbing'), 'Acme')
  for (const m of [ma, mb, mc]) approve(db, 'A', m, false, { copyOut: true })
  assert.equal(await markSentManually(db, 'A', ma, { wordsRev: revOf(db, ma), now: at }), 'recorded')
  // dazl no longer offers B for copy-out, but the send already happened: recording it is not refused
  assert.equal(copyOutBlockReason(db, 'A', mb, { now: at }), 'recipient_cooldown')
  assert.equal(await markSentManually(db, 'A', mb, { wordsRev: revOf(db, mb), now: at }), 'recorded')
  assert.equal(statusOf(db, mb), 'sent', 'recorded, so it can never go out again')
  // the WhatsApp record runs the same checks: it is refused for its own reason (no published number here), not the cooldown
  await assert.rejects(markSentManually(db, 'A', mc, { wordsRev: revOf(db, mc), now: at, whatsapp: '+14165550123' }), /phone_not_published/)
})

test('#855 stale approval: an email approved before another play contacted the recipient is not sent after the cooldown until it is approved again', async () => {
  const db = setup()
  const at = now()
  await mailbox(db, 'A', at)
  const ma = createDraft(db, 'A', playLead(db, 'A', PAT, 'roofing'), 'Acme')
  const mb = createDraft(db, 'A', playLead(db, 'A', PAT, 'dental'), 'Acme')
  approve(db, 'A', ma); approve(db, 'A', mb)
  // B was approved 40 days ago; A went out 35 days ago: the cooldown is over, B's approval is older than the contact
  db.prepare('UPDATE outreach_signal_context SET captured_at = ? WHERE message_id = ?').run(at - 40 * DAY, mb)
  mark(db, ma, 'sent', at - 35 * DAY)
  const sent: string[] = []
  const deps: Deps = { env, master, now: at, baseUrl: 'https://app.test', fetchImpl: tokenOk, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'gm1' } }) as never }
  assert.equal(sendBlockReason(db, 'A', mb, { now: at }), 'recipient_contacted_since_approval')
  assert.equal(copyOutBlockReason(db, 'A', mb, { now: at }), 'recipient_contacted_since_approval')
  await assert.rejects(sendMessage(db, 'A', mb, deps), /recipient_contacted_since_approval/)
  assert.equal(sent.length, 0)
  // the person sees it again: an edit takes the approval off; approving again is allowed (the cooldown is over), and it goes
  editDraft(db, 'A', mb, { subject: 'A quick question', body: 'Read again by the person, then approved a second time.' })
  assert.equal(statusOf(db, mb), 'draft')
  approve(db, 'A', mb)
  assert.equal(sendBlockReason(db, 'A', mb, { now: at }), null)
  assert.equal(await sendMessage(db, 'A', mb, deps), 'sent')
  assert.equal(sent.length, 1)
})

test('#855 latest contact: a follow-up or a sequence step to the address restarts the 30 days, not only the first email', () => {
  const old = (RECIPIENT_COOLDOWN_DAYS + 10) * DAY
  const base = () => {
    const db = setup(); migrateReplies(db); migrateSequences(db)
    const la = playLead(db, 'A', PAT, 'roofing')
    const ma = createDraft(db, 'A', la, 'Acme')
    mark(db, ma, 'sent', now() - old)
    const b = playLead(db, 'A', PAT, 'dental')
    assert.equal(draftBlockReason(db, 'A', b), null, 'the first email alone is past the cooldown')
    return { db, la, ma, b }
  }
  { // a follow-up the person sent themselves and recorded
    const { db, ma, b } = base()
    db.prepare('UPDATE outreach_messages SET sent_manually_at = sent_at, followup_sent_manually_at = ? WHERE id = ?').run(now() - DAY, ma)
    assert.equal(draftBlockReason(db, 'A', b), 'recipient_cooldown', 'by-hand follow-up')
  }
  // a later step of a sequence: counted once it is sent, being sent or uncertain, in this workspace only
  const step = (status: string, tenant = 'A') => {
    const { db, la, ma, b } = base()
    db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES ('s1', ?, ?, ?, ?, 'active')").run(tenant, la, ma, PAT)
    db.prepare("INSERT INTO sequence_steps (tenant_id, sequence_id, step, subject, body, status, sent_at, claimed_at) VALUES (?, 's1', 2, 'Following up', 'A second note about the same thing.', ?, ?, ?)").run(tenant, status, status === 'sent' ? now() - DAY : null, now() - DAY)
    return draftBlockReason(db, 'A', b)
  }
  for (const status of ['sent', 'sending', 'uncertain']) assert.equal(step(status), 'recipient_cooldown', 'sequence step ' + status)
  assert.equal(step('approved'), null, 'a waiting step is not contact')
  assert.equal(step('sent', 'B'), null, "another workspace's sequence is never read")
  { // an automatic follow-up in the reply thread
    const { db, la, ma, b } = base()
    db.prepare("INSERT INTO followup_threads (tenant_id, thread_id, lead_id, to_email, root_message_id, last_activity_at, followups_sent, last_followup_at) VALUES ('A', 't1', ?, ?, ?, ?, 1, ?)").run(la, PAT, ma, now() - DAY, now() - DAY)
    assert.equal(draftBlockReason(db, 'A', b), 'recipient_cooldown', 'thread follow-up')
  }
})

test('#855 approve re-reads the cooldown under its write lock: a send that lands after the first read still refuses the approval', async () => {
  const db = setup()
  await mailbox(db, 'A', now())
  const ma = createDraft(db, 'A', playLead(db, 'A', PAT, 'roofing'), 'Acme')
  const mb = createDraft(db, 'A', playLead(db, 'A', PAT, 'dental'), 'Acme')
  let landed = false
  const racing = afterCooldownRead(db, 1, () => { mark(db, ma, 'sent', now()); landed = true })
  assert.throws(() => approve(racing, 'A', mb), /recipient_cooldown/)
  assert.equal(landed, true, 'the other play sent between the first read and the write')
  assert.equal(statusOf(db, mb), 'draft')
})

test('#855 the claim re-reads the cooldown in its own transaction: two plays cannot both claim one recipient', async () => {
  const db = setup()
  const at = now()
  await mailbox(db, 'A', at)
  const ma = createDraft(db, 'A', playLead(db, 'A', PAT, 'roofing'), 'Acme')
  const mb = createDraft(db, 'A', playLead(db, 'A', PAT, 'dental'), 'Acme')
  approve(db, 'A', ma); approve(db, 'A', mb)
  const sent: string[] = []
  const deps: Deps = { env, master, now: at, baseUrl: 'https://app.test', fetchImpl: tokenOk, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'gm1' } }) as never }
  let landed = false
  // play A is claimed by another process right after B's pre-claim read found nothing
  const racing = afterCooldownRead(db, 1, () => { mark(db, ma, 'sending', at); landed = true })
  await assert.rejects(sendMessage(racing, 'A', mb, deps), /recipient_cooldown/)
  assert.equal(landed, true)
  assert.equal(sent.length, 0, 'nothing left for play B')
  assert.equal(statusOf(db, mb), 'approved', 'never claimed')
})

test('#855 words: true for a repeat run of the same search and for a contact that was not an email', () => {
  for (const words of [RECIPIENT_COOLDOWN_WORDS, RECIPIENT_CONTACTED_SINCE_WORDS]) {
    assert.doesNotMatch(words, /emailed/i)
    assert.match(words, /earlier run of this search/)
    assert.match(words, /contacted/)
  }
  assert.match(RECIPIENT_COOLDOWN_WORDS, new RegExp(`${RECIPIENT_COOLDOWN_DAYS} days`))
})

test('#855 order: an address that opted out or bounced still reports suppressed inside another play\'s cooldown, at draft, approve, copy-out, send and claim', async () => {
  const db = setup()
  const at = now()
  await mailbox(db, 'A', at)
  const ma = createDraft(db, 'A', playLead(db, 'A', PAT, 'roofing'), 'Acme')
  const drafted = createDraft(db, 'A', playLead(db, 'A', PAT, 'dental'), 'Acme')
  const approved = createDraft(db, 'A', playLead(db, 'A', PAT, 'plumbing'), 'Acme')
  const raced = createDraft(db, 'A', playLead(db, 'A', PAT, 'fencing'), 'Acme')
  const fresh = playLead(db, 'A', PAT, 'paving')
  approve(db, 'A', ma); approve(db, 'A', approved); approve(db, 'A', raced)
  const sent: string[] = []
  const deps: Deps = { env, master, now: at, baseUrl: 'https://app.test', fetchImpl: tokenOk, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'gm1' } }) as never }
  assert.equal(await sendMessage(db, 'A', ma, deps), 'sent')
  assert.equal(sendBlockReason(db, 'A', approved, { now: at }), 'recipient_cooldown', 'in the cooldown before the opt-out')
  // the recipient opts out; nothing else changes (raw insert: suppress() itself would skip the waiting messages)
  db.prepare("INSERT INTO suppressions (tenant_id, email, reason) VALUES ('A', ?, 'unsubscribe')").run(PAT)
  assert.equal(draftBlockReason(db, 'A', fresh), 'suppressed')
  assert.equal(manualDraftBlockReason(db, 'A', fresh), 'suppressed')
  assert.throws(() => createDraft(db, 'A', fresh, 'Acme'), /suppressed/)
  assert.equal(approveBlockReason(db, 'A', drafted), 'suppressed')
  assert.throws(() => approve(db, 'A', drafted), /suppressed/)
  assert.equal(sendBlockReason(db, 'A', approved, { now: at }), 'suppressed')
  assert.equal(copyOutBlockReason(db, 'A', approved, { now: at }), 'suppressed')
  await assert.rejects(sendMessage(db, 'A', approved, deps), /suppressed/)
  assert.equal(statusOf(db, approved), 'skipped', 'refused for good, as an opt-out always is')
  // the same at the claim: the cooldown read inside the claim transaction does not answer for an opted-out address
  const viaClaim = afterCooldownRead(db, 1, () => {})
  await assert.rejects(sendMessage(viaClaim, 'A', raced, deps), /suppressed/)
  assert.equal(statusOf(db, raced), 'skipped')
  assert.equal(sent.length, 1)
})

test('#855 order: the other holds answer before the cooldown (changed words, a lead hold, missing sender details)', async () => {
  const db = setup()
  const at = now()
  await mailbox(db, 'A', at)
  const ma = createDraft(db, 'A', playLead(db, 'A', PAT, 'roofing'), 'Acme')
  const lb = playLead(db, 'A', PAT, 'dental'), lc = playLead(db, 'A', PAT, 'plumbing')
  const mb = createDraft(db, 'A', lb, 'Acme'), mc = createDraft(db, 'A', lc, 'Acme')
  approve(db, 'A', ma); approve(db, 'A', mb)
  const deps: Deps = { env, master, now: at, baseUrl: 'https://app.test', fetchImpl: tokenOk, sendFn: (async () => ({ id: 'gm1' })) as never }
  assert.equal(await sendMessage(db, 'A', ma, deps), 'sent')
  assert.equal(sendBlockReason(db, 'A', mb, { now: at }), 'recipient_cooldown')
  // approve: the lead's own hold (its confirmation withdrawn) is said first
  assert.equal(approveBlockReason(db, 'A', mc), 'recipient_cooldown')
  db.prepare('UPDATE leads SET human_confirmed_at = NULL, human_confirmed_from = NULL, confidence = NULL WHERE id = ?').run(lc)
  assert.notEqual(approveBlockReason(db, 'A', mc), 'recipient_cooldown')
  assert.throws(() => approve(db, 'A', mc), (e: Error & { code?: string }) => e.code !== 'recipient_cooldown')
  // send: words changed since approval
  db.prepare("UPDATE outreach_messages SET approved_hash = 'stale' WHERE id = ?").run(mb)
  assert.equal(sendBlockReason(db, 'A', mb, { now: at }), 'changed_since_approval')
  assert.equal(copyOutBlockReason(db, 'A', mb, { now: at }), 'changed_since_approval')
  await assert.rejects(sendMessage(db, 'A', mb, deps), /changed_since_approval/)
  assert.equal(statusOf(db, mb), 'approved')
})
