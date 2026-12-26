// Copy-out (Refs #2198): with no mailbox connected, an approved email can be copied out or opened in the person's own email
// app, sent by them, and recorded with "I sent it". Every send guard still decides whether it may be copied out and
// recorded; the record is idempotent and tenant-scoped; a never-approved draft is never marked sent; and the follow-up after
// such a send is never sent by dazl, only shown as another email to copy out when the reply-freshness guard allows it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateReplies } from '../lib/outreach/replies.ts'
import { migrateSequences, createSequence } from '../lib/outreach/sequences.ts'
import { migrateSchedulerRuns } from '../lib/ops/scheduler-runs.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateSmtpMailboxes, saveSmtpMailbox } from '../lib/email/smtp-store.ts'
import { approve, approveBlockReason, copyOutBlockReason, copyOutEmail, editDraft, markSentManually, OutreachError, saveSettings, sendBlockReason, sentToday } from '../lib/outreach/service.ts'
import { manualFollowup, markFollowupSentManually, withCopyOut } from '../lib/outreach/copy-out.ts'
import { accountSendCount } from '../lib/outreach/send-budget.ts'
import { GAPS_S } from '../lib/outreach/sequences.ts'

const NOW = 1_800_000_000
const master = randomBytes(32)
const ADDRESS = '100 Example Road, Suite 2, Exampletown EX 00000'
const code = (c: string) => (e: unknown) => e instanceof OutreachError && e.code === c

function setup(o: { replyTables?: boolean } = {}) {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateSequences(db)
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT INTO users (id) VALUES ('A'), ('B')")
  migrateSmtpMailboxes(db)
  // The reply-freshness guard consults these stores; a store without them has nothing to consult (store.ts replySafetyStale).
  if (o.replyTables) { migrateReplies(db); migrateSchedulerRuns(db) }
  return db
}

function addDraft(db: Database.Database, tenant = 'A', email = 'lead@acme.example') {
  saveSettings(db, tenant, { sender_name: 'Pat Smith', postal_address: ADDRESS })
  const job = createJob(db, tenant, { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, name, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(lead, job, 'Acme', 'Jordan Lee', email, 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, lead)
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(mid, tenant, lead, email, 'A quick question', 'Hi Jordan,\n\nThis is a draft message for review, about your roofing crew & schedule.\n\nThanks,')
  return { lead, mid }
}
const rev = (db: Database.Database, id: string) => (db.prepare('SELECT words_rev FROM outreach_messages WHERE id = ?').get(id) as { words_rev: number }).words_rev
const row = (db: Database.Database, id: string) => db.prepare('SELECT status, sent_at, claimed_at, sent_manually_at, followup_sent_manually_at, gmail_id, smtp_message_id, error FROM outreach_messages WHERE id = ?').get(id) as { status: string; sent_at: number | null; claimed_at: number | null; sent_manually_at: number | null; followup_sent_manually_at: number | null; gmail_id: string | null; smtp_message_id: string | null; error: string | null }
const approvedCopy = (db: Database.Database, tenant = 'A', email?: string) => { const d = addDraft(db, tenant, email); approve(db, tenant, d.mid, false, { copyOut: true }); return d }

test('approval for copy-out needs no mailbox, and nothing else is skipped; a plain approve still needs one', () => {
  const db = setup()
  const { mid } = addDraft(db)
  assert.equal(approveBlockReason(db, 'A', mid), 'gmail_not_connected', 'a plain approve still refuses with no mailbox')
  assert.throws(() => approve(db, 'A', mid), code('gmail_not_connected'))
  assert.equal(approveBlockReason(db, 'A', mid, { copyOut: true }), null)
  approve(db, 'A', mid, false, { copyOut: true })
  assert.equal(row(db, mid).status, 'approved')
  assert.equal(sendBlockReason(db, 'A', mid, { now: NOW }), 'gmail_not_connected', 'dazl itself still cannot send it')
  // the sender details are still required (the footer goes into the copied email), and so is every lead hold
  const other = addDraft(db, 'A', 'other@acme.example')
  db.prepare("DELETE FROM outreach_settings WHERE tenant_id = 'A'").run()
  assert.throws(() => approve(db, 'A', other.mid, false, { copyOut: true }), code('sender_identity_missing'))
  saveSettings(db, 'A', { sender_name: 'Pat Smith', postal_address: ADDRESS })
  db.prepare("UPDATE leads SET source_kind = 'discover', event_date = NULL WHERE id = ?").run(other.lead)
  assert.throws(() => approve(db, 'A', other.mid, false, { copyOut: true }), code('lead_currentness_unconfirmed'), 'the ready-needs-a-dated-reason rule still holds approval')
})

test('the copied email is exactly what a Send would put in the body: approved words, name, address and the unsubscribe link', () => {
  const db = setup()
  const { mid } = approvedCopy(db)
  assert.equal(copyOutBlockReason(db, 'A', mid, { now: NOW }), null)
  const e = copyOutEmail(db, 'A', mid, { master, baseUrl: 'https://app.test' })!
  assert.equal(e.to, 'lead@acme.example')
  assert.equal(e.subject, 'A quick question')
  assert.match(e.body, /^Hi Jordan,\n\nThis is a draft message for review, about your roofing crew & schedule\.\n\nThanks,\n\n--\nPat Smith\n100 Example Road/)
  assert.match(e.body, new RegExp(`unsubscribe here: https://app\\.test/api/unsubscribe\\?t=${mid}\\.[a-f0-9]{32}\\n$`))
  assert.equal(e.words_rev, rev(db, mid))
})

test('I sent it: records the send once, as sent by the person, and counts it; a repeat records nothing', async () => {
  const db = setup()
  const { mid } = approvedCopy(db)
  assert.equal(sentToday(db, 'A', NOW), 0)
  assert.equal(await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW }), 'recorded')
  const r = row(db, mid)
  assert.equal(r.status, 'sent')
  assert.equal(r.sent_at, NOW)
  assert.equal(r.claimed_at, NOW)
  assert.equal(r.sent_manually_at, NOW)
  assert.equal(r.gmail_id, null, 'reply sync reads only what a connected mailbox sent, so it never reads this one')
  assert.equal(r.smtp_message_id, null)
  assert.equal(sentToday(db, 'A', NOW), 1, 'the day\'s count sees the contact')
  assert.equal(accountSendCount(db, 'A', NOW), 1, 'and so does the shared rolling budget')
  assert.equal(await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW + 5 }), 'already_sent')
  assert.equal(row(db, mid).sent_manually_at, NOW, 'the repeat changed nothing')
  // two presses at once: one records, the other finds it already sent
  const two = approvedCopy(db, 'A', 'two@acme.example')
  const both = await Promise.all([markSentManually(db, 'A', two.mid, { wordsRev: rev(db, two.mid), now: NOW }), markSentManually(db, 'A', two.mid, { wordsRev: rev(db, two.mid), now: NOW })])
  assert.deepEqual(both.sort(), ['already_sent', 'recorded'])
  assert.equal(sentToday(db, 'A', NOW), 2)
  assert.throws(() => db.prepare("UPDATE outreach_messages SET status = 'approved' WHERE id = ?").run(mid), /final outreach status/, 'a recorded send can never become sendable again')
  assert.throws(() => createSequence(db, 'A', mid), /not_a_draft/, 'no sequence (and so no automatic follow-up) can be built on it')
})

test('a never-approved draft is never marked sent, and neither is a skipped one', async () => {
  const db = setup()
  const { mid } = addDraft(db)
  assert.equal(copyOutBlockReason(db, 'A', mid, { now: NOW }), 'not_approved')
  await assert.rejects(markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW }), code('not_approved'))
  assert.equal(row(db, mid).status, 'draft')
  db.prepare("UPDATE outreach_messages SET status = 'skipped' WHERE id = ?").run(mid)
  await assert.rejects(markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW }), code('not_approved'))
  assert.equal(row(db, mid).status, 'skipped')
})

test('words changed since approval: an edit, a stale copy or a tampered row is refused and nothing is recorded', async () => {
  const db = setup()
  const { mid } = approvedCopy(db)
  const copied = rev(db, mid)
  editDraft(db, 'A', mid, { subject: 'A new subject', body: 'Different words after the copy was taken, long enough.' })
  await assert.rejects(markSentManually(db, 'A', mid, { wordsRev: copied, now: NOW }), code('not_approved'), 'the edit dropped the approval')
  approve(db, 'A', mid, false, { copyOut: true })
  await assert.rejects(markSentManually(db, 'A', mid, { wordsRev: copied, now: NOW }), code('changed_since_approval'), 'the words copied are not the words approved now')
  assert.equal(row(db, mid).status, 'approved')
  // a row whose words no longer match its approval (any writer bumps words_rev; the approval hash is checked too)
  db.prepare("UPDATE outreach_messages SET body = 'Tampered words that were never approved here.', words_rev = words_rev + 1 WHERE id = ?").run(mid)
  assert.equal(copyOutBlockReason(db, 'A', mid, { now: NOW }), 'changed_since_approval')
  await assert.rejects(markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW }), code('changed_since_approval'))
  assert.equal(row(db, mid).status, 'approved')
})

test('every send guard applies before copy-out is offered and again when it is recorded', async () => {
  const cases: [string, (db: Database.Database, d: { lead: string; mid: string }) => void, string][] = [
    ['unsubscribed', (db) => { db.prepare("INSERT INTO suppressions (tenant_id, email, reason) VALUES ('A', 'lead@acme.example', 'unsubscribe')").run() }, 'suppressed'],
    ['the lead has no dated reason', (db, d) => { db.prepare("UPDATE leads SET source_kind = 'discover', event_date = NULL WHERE id = ?").run(d.lead) }, 'lead_currentness_unconfirmed'],
    ['the lead confirmation was withdrawn', (db, d) => { db.prepare('UPDATE leads SET human_confirmed_at = NULL, evidence_excerpt = NULL, confidence = NULL WHERE id = ?').run(d.lead) }, 'lead_evidence_withdrawn'],
    ['sending is paused', (db) => { db.exec("CREATE TABLE autopilot_settings (tenant_id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0); INSERT INTO autopilot_settings VALUES ('A', 1)") }, 'paused'],
    ['another send is unresolved', (db) => { db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status) VALUES (?, 'A', 'other-lead', 'x@acme.example', 'S', 'An earlier email whose outcome is unknown.', 'uncertain')").run(randomBytes(12).toString('hex')) }, 'already_uncertain'],
    ['the sender details were removed', (db) => { db.prepare("DELETE FROM outreach_settings WHERE tenant_id = 'A'").run() }, 'sender_identity_missing'],
    ['the email starts a sequence', (db, d) => { db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES (?, 'A', ?, ?, 'lead@acme.example', 'approved')").run(randomBytes(12).toString('hex'), d.lead, d.mid) }, 'copy_out_sequence'],
    ['the day\'s limit is reached', (db) => { for (let i = 0; i < 20; i++) db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, claimed_at, sent_at) VALUES (?, 'A', ?, 'x@acme.example', 'S', 'An email already sent today, long enough.', 'sent', ?, ?)").run(randomBytes(12).toString('hex'), `sent-${i}`, NOW, NOW) }, 'daily_cap'],
  ]
  for (const [name, hold, want] of cases) {
    const db = setup()
    const d = approvedCopy(db)
    hold(db, d)
    assert.equal(copyOutBlockReason(db, 'A', d.mid, { now: NOW }), want, `${name}: not offered`)
    const listed = (await withCopyOut(db, 'A', [{ id: d.mid, status: 'approved' }], { master, now: NOW })).messages[0]
    assert.deepEqual(listed.copy_out, { held: want }, `${name}: the list carries the reason, not the email`)
    await assert.rejects(markSentManually(db, 'A', d.mid, { wordsRev: rev(db, d.mid), now: NOW }), code(want), `${name}: not recorded`)
    assert.equal(row(db, d.mid).status, 'approved', `${name}: nothing changed`)
  }
})

test('an address emailed before is held while dazl cannot check for their reply or unsubscribe', async () => {
  const db = setup({ replyTables: true })
  const first = approvedCopy(db)
  await markSentManually(db, 'A', first.mid, { wordsRev: rev(db, first.mid), now: NOW })
  // a second lead at the same address, in the same search (#855: another search's lead is held by the recipient cooldown first)
  const second = addDraft(db, 'A', 'lead@acme.example')
  db.prepare('UPDATE leads SET scan_job_id = (SELECT scan_job_id FROM leads WHERE id = ?) WHERE id = ?').run(first.lead, second.lead)
  approve(db, 'A', second.mid, false, { copyOut: true })
  assert.equal(copyOutBlockReason(db, 'A', second.mid, { now: NOW }), 'reply_sync_stale')
})

test('tenant isolation: another workspace cannot see, copy out or record a send of this one\'s email', async () => {
  const db = setup()
  const { mid } = approvedCopy(db)
  assert.equal(copyOutBlockReason(db, 'B', mid, { now: NOW }), 'not_found')
  assert.equal(copyOutEmail(db, 'B', mid, { master }), null)
  await assert.rejects(markSentManually(db, 'B', mid, { wordsRev: rev(db, mid), now: NOW }), code('not_found'))
  assert.equal(row(db, mid).status, 'approved')
  assert.throws(() => approve(db, 'B', mid, false, { copyOut: true }), code('not_found'))
  await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW })
  assert.equal(manualFollowup(db, 'B', mid, { master, now: NOW + GAPS_S[1] }), null)
  await assert.rejects(markFollowupSentManually(db, 'B', mid, { now: NOW + GAPS_S[1] }), code('not_found'))
  assert.equal(row(db, mid).followup_sent_manually_at, null)
  assert.deepEqual((await withCopyOut(db, 'B', [{ id: mid, status: 'sent' }], { master, now: NOW })).messages[0].sent_manually_at, null, 'B reads nothing of A\'s row')
})

test('the list offers copy-out only while no mailbox can send', async () => {
  const db = setup()
  const { mid } = approvedCopy(db)
  const off = await withCopyOut(db, 'A', [{ id: mid, status: 'approved' }], { master, now: NOW, baseUrl: 'https://app.test' })
  assert.equal(off.mailbox_ready, false)
  const view = off.messages[0].copy_out
  assert.ok(view && 'email' in view)
  assert.equal(view.email.to, 'lead@acme.example')
  assert.equal(view.words_rev, rev(db, mid))
  await saveSmtpMailbox(sqliteDb(db), 'A', { host: 'smtp.mailhost.example', port: 465, username: 'pat@acme.example', password: 'app password 1' }, master)
  const on = await withCopyOut(db, 'A', [{ id: mid, status: 'approved' }], { master, now: NOW })
  assert.equal(on.mailbox_ready, true)
  assert.equal(on.messages[0].copy_out, undefined, 'with a mailbox the email is sent from it instead')
})

test('the follow-up after a send by the person is held while dazl cannot read replies, and never sent by dazl', async () => {
  const db = setup({ replyTables: true })
  const { mid } = approvedCopy(db)
  await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW })
  const later = NOW + GAPS_S[1] + 60
  assert.deepEqual(manualFollowup(db, 'A', mid, { master, now: later }), { state: 'held', reason: 'reply_sync_stale' })
  await assert.rejects(markFollowupSentManually(db, 'A', mid, { now: later }), code('reply_sync_stale'))
  assert.equal(row(db, mid).followup_sent_manually_at, null)
})

test('where the reply guard allows it, the follow-up is another email to copy out, recorded once and counted', async () => {
  const db = setup() // no reply stores: nothing to consult, so reply freshness does not hold (store.ts replySafetyStale)
  const { mid } = approvedCopy(db)
  await markSentManually(db, 'A', mid, { wordsRev: rev(db, mid), now: NOW })
  const due = NOW + GAPS_S[1]
  assert.deepEqual(manualFollowup(db, 'A', mid, { master, now: NOW + 60 }), { state: 'scheduled', due_at: due })
  await assert.rejects(markFollowupSentManually(db, 'A', mid, { now: NOW + 60 }), code('followup_not_due'))
  const ready = manualFollowup(db, 'A', mid, { master, now: due, baseUrl: 'https://app.test' })
  assert.ok(ready && ready.state === 'ready')
  assert.equal(ready.email.to, 'lead@acme.example')
  assert.equal(ready.email.subject, 'Re: A quick question')
  assert.match(ready.email.body, /^Hi there,\n\nA quick follow-up on my earlier note\./, 'the copied follow-up uses a neutral greeting at an address that does not match Jordan')
  assert.doesNotMatch(ready.email.body, /Hiring roofers|acme\.example\/jobs/i)
  assert.match(ready.email.body, /Pat Smith\n100 Example Road[^\n]*\n\nIf you would rather not get emails like this, unsubscribe here: https:\/\/app\.test\/api\/unsubscribe\?t=/)
  const before = accountSendCount(db, 'A', due)
  assert.equal(await markFollowupSentManually(db, 'A', mid, { now: due }), 'recorded')
  assert.equal(await markFollowupSentManually(db, 'A', mid, { now: due + 1 }), 'already_sent')
  assert.equal(row(db, mid).followup_sent_manually_at, due)
  assert.equal(accountSendCount(db, 'A', due), before + 1, 'the follow-up counts toward the shared budget')
  assert.deepEqual(manualFollowup(db, 'A', mid, { master, now: due + 2 }), { state: 'sent', at: due })
  // an unsubscribe after the first email holds the follow-up like any send
  const other = approvedCopy(db, 'A', 'second@acme.example')
  await markSentManually(db, 'A', other.mid, { wordsRev: rev(db, other.mid), now: NOW })
  db.prepare("INSERT INTO suppressions (tenant_id, email, reason) VALUES ('A', 'second@acme.example', 'unsubscribe')").run()
  assert.deepEqual(manualFollowup(db, 'A', other.mid, { master, now: due }), { state: 'held', reason: 'suppressed' })
  // a message dazl sent itself has no copy-out follow-up
  const own = approvedCopy(db, 'A', 'third@acme.example')
  db.prepare("UPDATE outreach_messages SET status = 'sent', sent_at = ? WHERE id = ?").run(NOW, own.mid)
  assert.equal(manualFollowup(db, 'A', own.mid, { master, now: due }), null)
  await assert.rejects(markFollowupSentManually(db, 'A', own.mid, { now: due }), code('not_sent_manually'))
})

test('#1711 copy and WhatsApp never offer newer words next to a superseded preview', async t => {
  const db = setup()
  t.after(() => db.close())
  const { mid } = approvedCopy(db)
  const preview = () => ({ id: mid, status: 'approved', draft_revision: rev(db, mid) })
  const load = () => withCopyOut(db, 'A', [preview()], { master, now: NOW, baseUrl: 'https://app.test' })
  const pending = load()
  // The list read has started. Edit and reapprove while it awaits the account settings.
  editDraft(db, 'A', mid, { subject: 'Different words', body: 'This buyer asked about a different offer.' })
  approve(db, 'A', mid, false, { copyOut: true })
  const stale = (await pending).messages[0]
  assert.equal(stale.copy_out, undefined)
  assert.equal(stale.send_hold, 'draft_changed')
  assert.equal(stale.whatsapp, undefined)
  const fresh = (await load()).messages[0]
  assert.equal(fresh.send_hold, undefined)
  assert.ok(fresh.copy_out && 'email' in fresh.copy_out)
  assert.equal(fresh.copy_out.email.subject, 'Different words')
  assert.equal(fresh.copy_out.words_rev, fresh.draft_revision)
})
