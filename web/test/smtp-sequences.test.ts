// The follow-ups task's stated intent (#2122): a person whose mailbox is connected with an app password approves a first
// email and two follow-ups and dazl sends the follow-ups on schedule; the set stops on a reply, a bounce or an
// unsubscribe; a disconnected mailbox or a failed read sends nothing; nothing sends when reading is stale.
// The mail server and the SMTP relay are in-process stand-ins: no socket is opened and no DNS is asked.
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import { createJob } from '../lib/scan/store.ts'
import { migrateSchedulerRuns } from '../lib/ops/scheduler-runs.ts'
import { acceptReadConsent } from '../lib/outreach/replies.ts'
import { approveSequence, createSequence, runSequences, sequenceStatusByLead } from '../lib/outreach/sequences.ts'
import { approve, composeBody, TEST_INBOX, type Deps, getSettings, isSuppressed, resolveUncertain, saveSettings, sendMessage, suppress, unsubToken } from '../lib/outreach/service.ts'
import { markUnreadChecked, SEQUENCES_LISTED, smtpFollowupWait, unreadMessageHold, unreadNotes } from '../lib/outreach/mailbox.ts'
import { schedulerReadiness } from '../lib/outreach/scheduler-readiness.ts'
import { syncImapReplies, type ImapSyncDeps } from '../lib/email/imap-monitor.ts'
import { disconnectSmtpMailbox } from '../lib/email/smtp-store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import type { SendingTransport, SmtpMessage } from '../lib/email/smtp-connect.ts'
import { ADDRESS, bounce, connect, imapServer, lookup, MAILBOX, master, NOW, reply, setup, type Mail } from './helpers/imap-mailbox.ts'

const DAY = 86400
const LEAD = 'lead@leadco.example'

// A workspace with its mailbox connected and read, and one first email with its drafted set of follow-ups.
async function workspace(o: { read?: boolean; fixture?: boolean } = {}) {
  const db = setup()
  migrateSchedulerRuns(db)
  await connect(db)
  acceptReadConsent(db, 'A')
  saveSettings(db, 'A', { sender_name: 'Pat Smith', postal_address: ADDRESS })
  // the operator's own-inbox fixture: the designated workspace may write only to its approved inbox
  const to = o.fixture ? TEST_INBOX : LEAD
  if (o.fixture) db.prepare("INSERT INTO sequence_settings (tenant_id, test_addresses) VALUES ('A', ?)").run(JSON.stringify([TEST_INBOX]))
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?)')
    .run(lead, job, 'Acme', to, 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, lead)
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(mid, 'A', lead, to, 'A quick question', 'This is a draft message for review, about your roofing crew.')
  if (o.fixture) db.prepare('UPDATE outreach_messages SET test = 1 WHERE id = ?').run(mid)
  const seq = createSequence(db, 'A', mid)

  const mail: Mail[] = []
  let password: string | undefined
  const serve: { whole?: number[]; chunk?: number } = {}
  const imap = (over: ImapSyncDeps = {}): ImapSyncDeps => ({ master, lookup, dial: imapServer({ uidValidity: 7, mail, password, ...serve }).dial, resolveMxFor: async () => [], ...over })
  const sent: SmtpMessage[] = []
  const relay: { onLookup?: () => void; fail?: { code: string } } = {}
  const smtp: NonNullable<Deps['smtp']> = {
    lookup: async () => { relay.onLookup?.(); return lookup() },
    connect: (): SendingTransport => ({
      sendMail: async message => {
        if (relay.fail) throw Object.assign(new Error('relay said no'), relay.fail)
        sent.push(message)
        return { accepted: [message.envelope.to], messageId: '<relay@relay>' }
      },
      close: () => {},
    }),
  }
  // the scheduler's own order (app/api/internal/tick): replies are read and that read is recorded, then steps run
  const tick = async (at: number, over: ImapSyncDeps = {}) => {
    await syncImapReplies(db, 'A', imap({ ...over, now: at }))
    db.prepare("INSERT OR REPLACE INTO scheduler_progress (tenant_id, kind, last_attempt_at, last_success_at, last_outcome, consecutive_failures) VALUES ('A', 'reply_sync', ?, ?, 'success', 0)").run(at, at)
    return runSequences(db, 'A', 'Acme', { master, now: at, baseUrl: 'https://app.test', smtp, imap: imap(over), flags: { SEQUENCES_ENABLED: '1' } })
  }
  if (o.read !== false) await syncImapReplies(db, 'A', imap({ now: NOW }))
  const approveSet = () => approveSequence(db, 'A', seq, id => approve(db, 'A', id, true), NOW)
  // approve the set and send its first email by hand, as the person does
  const start = async () => {
    approveSet()
    assert.equal(await sendMessage(db, 'A', mid, { master, now: NOW, baseUrl: 'https://app.test', smtp }), 'sent')
    return (db.prepare('SELECT smtp_message_id AS id FROM outreach_messages WHERE id = ?').get(mid) as { id: string }).id
  }
  const arrives = (at: number, raw: string) => { mail.push({ uid: mail.length + 1, at, raw }) }
  // the tick as production runs it: no injected clock, so every check reads the real one
  const tickOnClock = async () => {
    const at = Math.floor(Date.now() / 1000)
    await syncImapReplies(db, 'A', imap())
    db.prepare("INSERT OR REPLACE INTO scheduler_progress (tenant_id, kind, last_attempt_at, last_success_at, last_outcome, consecutive_failures) VALUES ('A', 'reply_sync', ?, ?, 'success', 0)").run(at, at)
    return runSequences(db, 'A', 'Acme', { master, baseUrl: 'https://app.test', smtp, imap: imap(), flags: { SEQUENCES_ENABLED: '1' } })
  }
  return { db, lead, mid, seq, sent, relay, smtp, serve, tickOnClock, tick, start, approveSet, arrives, imap, refuseSignIn: () => { password = 'changed at the provider' } }
}
const set = (db: Database.Database) => db.prepare('SELECT status, stop_reason FROM sequences').get() as { status: string; stop_reason: string | null }
const header = (m: SmtpMessage, name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(m.raw.toString('utf8').split('\r\n\r\n')[0])?.[1]
const decodeBody = (m: SmtpMessage) => Buffer.from(m.raw.toString('utf8').split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n')
const decodeSubject = (m: SmtpMessage) => header(m, 'Subject')!.replace(/^=\?UTF-8\?B\?(.*)\?=$/, (_, b64) => Buffer.from(b64, 'base64').toString('utf8'))
const stepStates = (db: Database.Database) => (db.prepare('SELECT status FROM sequence_steps ORDER BY step').all() as { status: string }[]).map(s => s.status)

test('an app-password mailbox sends both follow-ups on day 3 and day 7, each once, as replies to the first email', async () => {
  const w = await workspace()
  // the words the person approves, taken before approval: nothing leaves before it, and what leaves is exactly these
  const approved = w.db.prepare('SELECT subject, body FROM sequence_steps ORDER BY step').all() as { subject: string; body: string }[]
  assert.equal(approved.length, 3)
  await assert.rejects(sendMessage(w.db, 'A', w.mid, { master, now: NOW, baseUrl: 'https://app.test', smtp: w.smtp }), { message: 'not_approved' })
  assert.equal(w.sent.length, 0)
  const firstId = await w.start()
  assert.equal((await w.tick(NOW + 3 * DAY - 1)).sent, 0)
  assert.equal(w.sent.length, 1)
  assert.equal((await w.tick(NOW + 3 * DAY)).sent, 1)
  assert.equal((await w.tick(NOW + 3 * DAY + 60)).sent, 0)
  assert.equal((await w.tick(NOW + 7 * DAY)).sent, 1)
  assert.equal((await w.tick(NOW + 8 * DAY)).sent, 0)
  assert.equal(w.sent.length, 3)
  for (const followUp of w.sent.slice(1)) {
    assert.deepEqual(followUp.envelope, { from: MAILBOX.username, to: LEAD })
    assert.equal(header(followUp, 'In-Reply-To'), `<${firstId}>`)
    assert.match(header(followUp, 'List-Unsubscribe') ?? '', /^<https:\/\/app\.test\/api\/unsubscribe\?t=/)
  }
  assert.deepEqual(stepStates(w.db), ['sent', 'sent', 'sent'])
  assert.equal(set(w.db).status, 'done')
  // each message the relay took is the approved subject and the approved words with the standard footer, nothing more
  const footerUrl = `https://app.test/api/unsubscribe?t=${unsubToken(w.mid, master)}`
  w.sent.forEach((m, i) => {
    assert.equal(decodeSubject(m), approved[i].subject)
    assert.equal(decodeBody(m), composeBody(approved[i].body, getSettings(w.db, 'A')!, footerUrl).replace(/\r\n/g, '\n'))
  })
})

test('a set is approved only where the mailbox was read in the last two hours', async () => {
  const unread = await workspace({ read: false })
  assert.throws(unread.approveSet, { message: 'mailbox_reading_stale' })
  const old = await workspace({ read: false })
  await syncImapReplies(old.db, 'A', old.imap({ now: NOW - 2 * 3600 - 1 }))
  assert.throws(old.approveSet, { message: 'mailbox_reading_stale' })
  await syncImapReplies(old.db, 'A', old.imap({ now: NOW - 2 * 3600 }))
  old.approveSet()
  assert.equal(set(old.db).status, 'approved')
})

test('a reply to the first email, or to a follow-up, stops the steps still to come', async () => {
  const first = await workspace()
  const firstId = await first.start()
  first.arrives(NOW + 60, reply({ refs: `<${firstId}>`, text: 'Not this month, thanks' }))
  assert.equal((await first.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(set(first.db).status, 'replied')
  assert.equal(first.sent.length, 1)

  const later = await workspace()
  await later.start()
  await later.tick(NOW + 3 * DAY)
  later.arrives(NOW + 4 * DAY, reply({ refs: header(later.sent[1], 'Message-ID')!, text: 'Call me next week' }))
  assert.equal((await later.tick(NOW + 7 * DAY)).sent, 0)
  assert.equal(set(later.db).status, 'replied')
  assert.equal(later.sent.length, 2)
})

test('a delivery failure notice stops the set without suppressing the address, since a mailbox cannot prove who sent it', async () => {
  const w = await workspace()
  const firstId = await w.start()
  w.arrives(NOW + 60, bounce({ original: `<${firstId}>`, recipient: LEAD }))
  assert.equal((await w.tick(NOW + 3 * DAY)).sent, 0)
  assert.deepEqual(set(w.db), { status: 'stopped', stop_reason: 'bounce_reported' })
  assert.equal(sequenceStatusByLead(w.db, 'A').get(w.lead)?.stop_reason, 'A delivery failure notice came back')
  assert.equal(isSuppressed(w.db, 'A', LEAD), false)
  assert.equal(w.sent.length, 1)
})

test('an unsubscribe, by reply or by the link, ends the follow-ups', async () => {
  const byReply = await workspace()
  const firstId = await byReply.start()
  byReply.arrives(NOW + 60, reply({ refs: `<${firstId}>`, text: 'Please unsubscribe me' }))
  assert.equal((await byReply.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(isSuppressed(byReply.db, 'A', LEAD), true)
  assert.equal(byReply.sent.length, 1)
  assert.notEqual(set(byReply.db).status, 'active')

  const byLink = await workspace()
  await byLink.start()
  suppress(byLink.db, 'A', LEAD, 'unsubscribe')
  assert.equal((await byLink.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(byLink.sent.length, 1)
  assert.equal(set(byLink.db).status, 'stopped')

  // an opt-out that lands while the relay's address is being looked up still keeps the message from the relay
  const midSend = await workspace()
  await midSend.start()
  midSend.relay.onLookup = () => suppress(midSend.db, 'A', LEAD, 'unsubscribe')
  assert.equal((await midSend.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(midSend.sent.length, 1)
  assert.equal(stepStates(midSend.db)[1], 'approved')
})

test('a disconnected mailbox sends nothing, says so, and the same mailbox connected and read again carries on', async () => {
  const w = await workspace()
  await w.start()
  const box = w.db.prepare("SELECT id FROM mailbox_connections WHERE tenant_id = 'A'").get() as { id: string }
  assert.equal(await disconnectSmtpMailbox(sqliteDb(w.db), 'A', box.id), true)
  assert.equal((await w.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(w.sent.length, 1)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: NOW + 3 * DAY }).get(w.lead)?.waiting, 'mailbox_disconnected')
  assert.deepEqual(schedulerReadiness(w.db, 'A', {}).gates.find(g => g.id === 'mailbox'), { id: 'mailbox', ok: false, scope: 'account', why: 'mailbox_disconnected' })

  await connect(w.db, 'A', { ...MAILBOX, username: 'sam@acme.example' })
  assert.equal((await w.tick(NOW + 3 * DAY, { dial: imapServer({ uidValidity: 9, mail: [], user: 'sam@acme.example' }).dial })).sent, 0)
  assert.equal(w.sent.length, 1)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: NOW + 3 * DAY }).get(w.lead)?.waiting, 'sender_changed')
  assert.deepEqual(w.db.prepare("SELECT detail FROM autopilot_audit WHERE action = 'sequence_skipped'").all(), [{ detail: 'sender_changed' }])

  await connect(w.db)
  assert.equal((await w.tick(NOW + 3 * DAY + 60)).sent, 1)
  assert.equal(w.sent.length, 2)
})

test('a failed read sends nothing', async () => {
  const w = await workspace()
  await w.start()
  w.refuseSignIn()
  const r = await w.tick(NOW + 3 * DAY)
  assert.equal(r.sent, 0)
  assert.equal(w.sent.length, 1)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: NOW + 3 * DAY }).get(w.lead)?.waiting, 'mailbox_read_failed')
})

test('nothing sends on a read that left mail unread, which may hold an opt-out', async () => {
  const w = await workspace()
  const firstId = await w.start()
  w.arrives(NOW + 60, reply({ from: 'someone@else.example', refs: '<unrelated@else.example>', text: 'Newsletter', id: 'n1' }))
  for (let i = 0; i < 4; i++) w.arrives(NOW + 61, reply({ from: 'someone@else.example', refs: `<unrelated${i}@else.example>`, text: 'Another newsletter', id: `n3${i}` }))
  w.arrives(NOW + 62, reply({ refs: `<${firstId}>`, text: 'Please unsubscribe me', id: 'n2' }))
  const r = await w.tick(NOW + 3 * DAY, { limits: { maxScan: 1 } })
  assert.deepEqual([r.sent, r.stopped], [0, 'reply_sync_incomplete'])
  assert.equal(w.sent.length, 1)
})

test('a follow-up the relay refused before taking it is tried again; one whose outcome is unknown holds sending', async () => {
  const refused = await workspace()
  await refused.start()
  refused.relay.fail = { code: 'EAUTH' }
  const r = await refused.tick(NOW + 3 * DAY)
  assert.deepEqual([r.sent, r.stopped, stepStates(refused.db)[1]], [0, 'smtp_sign_in_failed', 'approved'])
  refused.relay.fail = undefined
  assert.equal((await refused.tick(NOW + 3 * DAY + 60)).sent, 1)

  const unknown = await workspace()
  await unknown.start()
  unknown.relay.fail = { code: 'ETIMEDOUT' }
  const u = await unknown.tick(NOW + 3 * DAY)
  assert.deepEqual([u.sent, u.stopped, stepStates(unknown.db)[1]], [0, 'uncertain_send', 'uncertain'])
  unknown.relay.fail = undefined
  assert.equal((await unknown.tick(NOW + 3 * DAY + 60)).sent, 0)
  assert.equal(unknown.sent.length, 1)
})

test('a mailbox that stops being read recently enough while the relay is being looked up keeps the follow-up from the relay', async () => {
  // the read time is rewritten to be old, and a read is marked failed, during the lookup
  const stale = await workspace()
  await stale.start()
  stale.relay.onLookup = () => { stale.db.prepare("UPDATE mailbox_connections SET imap_read_at = ? WHERE tenant_id = 'A'").run(NOW - 3 * 3600) }
  assert.equal((await stale.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(stale.sent.length, 1)
  assert.equal(stepStates(stale.db)[1], 'approved')

  const failed = await workspace()
  await failed.start()
  failed.relay.onLookup = () => { failed.db.prepare("UPDATE mailbox_connections SET imap_state = 'sign_in' WHERE tenant_id = 'A'").run() }
  assert.equal((await failed.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(failed.sent.length, 1)
  assert.equal(stepStates(failed.db)[1], 'approved')

  // a message the reader passed over is noted during the lookup: that alone holds the step
  const passedOver = await workspace()
  await passedOver.start()
  passedOver.relay.onLookup = () => { passedOver.db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES (lower(hex(randomblob(8))), 'A', 'imap_message_unreadable', 'one message was too large', ?, ?)").run(MAILBOX.username.toLowerCase(), NOW + 3 * DAY) }
  assert.equal((await passedOver.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(passedOver.sent.length, 1)
  assert.equal(stepStates(passedOver.db)[1], 'approved')
})

test('a read that expires with the clock while the follow-up is being prepared keeps it from the relay', async () => {
  const w = await workspace()
  await w.start()
  mock.timers.enable({ apis: ['Date'], now: (NOW + 3 * DAY) * 1000 })
  try {
    // the real read, then three hours pass during the relay's lookup: past the two the read stays good for
    w.relay.onLookup = () => mock.timers.tick(3 * 3600 * 1000)
    assert.equal((await w.tickOnClock()).sent, 0)
    assert.equal(w.sent.length, 1)
    assert.equal(stepStates(w.db)[1], 'approved')
    w.relay.onLookup = undefined
    assert.equal((await w.tickOnClock()).sent, 1)
  } finally { mock.timers.reset() }
})

test('a message the reader passed over unread keeps follow-ups waiting after the read position has moved on, for a week', async () => {
  const w = await workspace()
  const firstId = await w.start()
  // a reply to the first email, far too large for the reader, as the last message in the mailbox
  w.serve.whole = [1]; w.serve.chunk = 16 * 1024
  w.arrives(NOW + 60, reply({ refs: `<${firstId}>`, text: 'z'.repeat(1500 * 1024), id: 'huge' }))
  // the scheduler's read passes over it, and the sequence pass's own read then finds nothing left: a complete read
  const first = await w.tick(NOW + 3 * DAY)
  assert.deepEqual([first.sent, first.stopped], [0, undefined])
  const second = await w.tick(NOW + 3 * DAY + 60)
  assert.equal(second.sent, 0)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: NOW + 3 * DAY + 60 }).get(w.lead)?.waiting, 'mailbox_message_unread')
  assert.equal(w.sent.length, 1)
  assert.equal(stepStates(w.db)[1], 'approved')
  // The hold is scoped by when the message arrived, not when this delayed read found it.
  assert.equal((w.db.prepare("SELECT created_at FROM autopilot_audit WHERE action = 'imap_message_unreadable'").get() as { created_at: number }).created_at, NOW + 60)
  // a week on, the Inbox notice is gone but the message is still unread: the set stays held
  assert.equal((await w.tick(NOW + 3 * DAY + 8 * DAY)).sent, 0)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: NOW + 11 * DAY }).get(w.lead)?.waiting, 'mailbox_message_unread')
  // the page offers the mailbox and the number of notes it showed; the person's word covers only those
  const shown = sequenceStatusByLead(w.db, 'A', { now: NOW + 11 * DAY }).get(w.lead)?.unread
  assert.deepEqual(shown, { mailbox: MAILBOX.username, count: 1 })
  assert.equal(markUnreadChecked(w.db, 'A', { mailbox: 'sam@acme.example', count: 1, ids: [w.seq] }, NOW + 11 * DAY + 30), 'stale')
  assert.equal(markUnreadChecked(w.db, 'A', { mailbox: MAILBOX.username, count: 0, ids: [w.seq] }, NOW + 11 * DAY + 30), 'stale')
  assert.equal((await w.tick(NOW + 11 * DAY + 40)).sent, 0)
  assert.equal(markUnreadChecked(w.db, 'A', { ...shown!, ids: [w.seq] }, NOW + 11 * DAY + 50), 'ok')
  // a second oversized message arrives and the scheduler's read passes over it too: a second note, which the confirmation does not cover
  w.serve.whole = [1, 2]
  w.arrives(NOW + 11 * DAY + 55, reply({ refs: `<${firstId}>`, text: 'y'.repeat(1500 * 1024), id: 'huge2' }))
  assert.equal((await w.tick(NOW + 11 * DAY + 60)).sent, 0)
  assert.equal((w.db.prepare("SELECT COUNT(*) AS n FROM autopilot_audit WHERE action = 'imap_message_unreadable'").get() as { n: number }).n, 2)
  assert.equal(markUnreadChecked(w.db, 'A', { ...shown!, ids: [w.seq] }, NOW + 11 * DAY + 70), 'stale')
  assert.equal(markUnreadChecked(w.db, 'A', { mailbox: MAILBOX.username, count: 2, ids: [w.seq] }, NOW + 11 * DAY + 80), 'ok')
  assert.equal((await w.tick(NOW + 11 * DAY + 90)).sent, 1)
})

test('a set the person stops because the skipped message was a reply sends nothing, with or without the confirmation', async () => {
  const w = await workspace()
  await w.start()
  w.db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES ('u1', 'A', 'imap_message_unreadable', 'one message was too large', ?, ?)").run(MAILBOX.username.toLowerCase(), NOW + 60)
  w.db.prepare("UPDATE sequences SET status = 'stopped', stop_reason = 'user_stopped' WHERE id = ?").run(w.seq)
  assert.equal(markUnreadChecked(w.db, 'A', { mailbox: MAILBOX.username, count: 1, ids: [w.seq] }, NOW + 120), 'ok')
  assert.equal((await w.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(w.sent.length, 1)
})

test('a first email the owner confirms late is still held by a message passed over after the attempt', async () => {
  const w = await workspace()
  await w.start()
  // the attempt was claimed at NOW; the owner confirmed it two hours later, after a message was passed over in between
  w.db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES ('u1', 'A', 'imap_message_unreadable', 'one message was too large', ?, ?)").run(MAILBOX.username.toLowerCase(), NOW + 3600)
  w.db.prepare("UPDATE outreach_messages SET claimed_at = ?, sent_at = ? WHERE id = ?").run(NOW, NOW + 7200, w.mid)
  const at = NOW + 7200 + 3 * DAY
  assert.equal((await w.tick(at)).sent, 0)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: at }).get(w.lead)?.waiting, 'mailbox_message_unread')
})

test('a message passed over unread holds only the sets that started in that mailbox before it', async () => {
  const w = await workspace()
  await w.start()
  w.db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES ('u1', 'A', 'imap_message_unreadable', 'one message was too large', ?, ?)").run(MAILBOX.username.toLowerCase(), NOW + 60)
  assert.equal(unreadMessageHold(w.db, 'A', MAILBOX.username, NOW, w.seq), true)
  assert.equal(unreadMessageHold(w.db, 'A', MAILBOX.username, NOW + 61, w.seq), false) // a set that started after it
  assert.equal(unreadMessageHold(w.db, 'A', 'sam@acme.example', NOW, w.seq), false) // another mailbox
  // approving a new set and sending its first email are not held by it
  assert.equal(smtpFollowupWait(w.db, 'A', MAILBOX.username, NOW + 120), null)
})

test('the first email of an approved set leaves only on a recent read of its mailbox', async () => {
  const stale = await workspace()
  stale.approveSet()
  const send = (w: typeof stale, now: number) => sendMessage(w.db, 'A', w.mid, { master, now, baseUrl: 'https://app.test', smtp: { lookup: async () => { w.relay.onLookup?.(); return lookup() }, connect: (): SendingTransport => ({ sendMail: async message => { w.sent.push(message); return { accepted: [message.envelope.to], messageId: '<relay@relay>' } }, close: () => {} }) } })
  await assert.rejects(send(stale, NOW + 3 * 3600), { message: 'mailbox_reading_stale' })
  assert.equal(stale.sent.length, 0)
  assert.equal((stale.db.prepare('SELECT status FROM outreach_messages WHERE id = ?').get(stale.mid) as { status: string }).status, 'approved')

  const failed = await workspace()
  failed.approveSet()
  failed.db.prepare("UPDATE mailbox_connections SET imap_state = 'sign_in' WHERE tenant_id = 'A'").run()
  await assert.rejects(send(failed, NOW + 60), { message: 'mailbox_read_failed' })
  assert.equal(failed.sent.length, 0)

  // the read goes stale while the relay's address is being looked up
  const mid = await workspace()
  mid.approveSet()
  mid.relay.onLookup = () => { mid.db.prepare("UPDATE mailbox_connections SET imap_read_at = ? WHERE tenant_id = 'A'").run(NOW - 3 * 3600) }
  await assert.rejects(send(mid, NOW + 60), { message: 'mailbox_reading_stale' })
  assert.equal(mid.sent.length, 0)
})

const idOf = (db: Database.Database, mid: string) => (db.prepare('SELECT smtp_message_id AS id FROM outreach_messages WHERE id = ?').get(mid) as { id: string | null }).id
const through = (sendMail: SendingTransport['sendMail']): NonNullable<Deps['smtp']> => ({ lookup, connect: (): SendingTransport => ({ sendMail, close: () => {} }) })

test('a first email whose delivery is confirmed later still starts the thread its follow-ups use', async () => {
  // the relay's answer is lost
  const lost = await workspace()
  lost.approveSet()
  assert.equal(await sendMessage(lost.db, 'A', lost.mid, { master, now: NOW, baseUrl: 'https://app.test', smtp: through(async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }) }), 'uncertain')
  resolveUncertain(lost.db, 'A', lost.mid, 'sent', { now: NOW })
  lost.db.prepare("UPDATE autopilot_settings SET paused = 0, pause_reason = NULL WHERE tenant_id = 'A'").run()
  assert.equal((await lost.tick(NOW + 3 * DAY)).sent, 1)
  assert.equal(header(lost.sent[0], 'In-Reply-To'), `<${idOf(lost.db, lost.mid)}>`)

  // the worker is interrupted mid-send and the reaper marks the claim uncertain, as it does after ten minutes
  const killed = await workspace()
  killed.approveSet()
  await sendMessage(killed.db, 'A', killed.mid, { master, now: NOW, baseUrl: 'https://app.test', smtp: through(async () => {
    killed.db.prepare("UPDATE outreach_messages SET status = 'uncertain', error = 'send_interrupted' WHERE id = ?").run(killed.mid)
    throw Object.assign(new Error('killed'), { code: 'ETIMEDOUT' })
  }) })
  resolveUncertain(killed.db, 'A', killed.mid, 'sent', { now: NOW })
  killed.db.prepare("UPDATE autopilot_settings SET paused = 0, pause_reason = NULL WHERE tenant_id = 'A'").run()
  assert.match(idOf(killed.db, killed.mid) ?? '', /^dazl\.[0-9a-f]+@/)
  assert.equal((await killed.tick(NOW + 3 * DAY)).sent, 1)

  // an email the relay refused, or one the person chose to retry, carries no Message-ID of the attempt that did not go
  const refused = await workspace()
  refused.approveSet()
  await assert.rejects(sendMessage(refused.db, 'A', refused.mid, { master, now: NOW, baseUrl: 'https://app.test', smtp: through(async () => { throw Object.assign(new Error('no'), { code: 'EAUTH' }) }) }), { message: 'smtp_sign_in_failed' })
  assert.equal(idOf(refused.db, refused.mid), null)
  const retried = await workspace()
  retried.approveSet()
  await sendMessage(retried.db, 'A', retried.mid, { master, now: NOW, baseUrl: 'https://app.test', smtp: through(async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }) })
  resolveUncertain(retried.db, 'A', retried.mid, 'retry', { now: NOW })
  assert.equal(idOf(retried.db, retried.mid), null)
})

test('a relay that refuses a follow-up before taking it is reported as refused, and the step is tried again', async () => {
  const w = await workspace()
  await w.start()
  w.relay.fail = { code: 'EENVELOPE' }
  const r = await w.tick(NOW + 3 * DAY)
  assert.deepEqual([r.sent, r.stopped, stepStates(w.db)[1]], [0, 'smtp_rejected', 'approved'])
  w.relay.fail = undefined
  assert.equal((await w.tick(NOW + 3 * DAY + 60)).sent, 1)
})

test('a set that started in Gmail says it waits for Gmail while the workspace sends from an app-password mailbox, and sends nothing', async () => {
  const w = await workspace()
  await w.start()
  w.db.prepare("UPDATE outreach_messages SET thread_id = 'gmail-thread', smtp_message_id = NULL, sent_from = 'sales@gmail.example' WHERE id = ?").run(w.mid)
  const shown = sequenceStatusByLead(w.db, 'A', { now: NOW + 60 }).get(w.lead)
  assert.deepEqual([shown?.waiting, shown?.mailbox], ['gmail_disconnected', undefined])
  assert.equal((await w.tick(NOW + 3 * DAY)).sent, 0)
  assert.equal(w.sent.length, 1)
})

test('the operator\'s own-inbox fixture is held the same way when the read expires while the follow-up is being prepared', async () => {
  process.env.OUTREACH_TEST_TENANT_ID = 'A'
  try {
    const w = await workspace({ fixture: true })
    await w.start()
    w.relay.onLookup = () => { w.db.prepare("UPDATE mailbox_connections SET imap_read_at = ? WHERE tenant_id = 'A'").run(NOW - 3 * 3600) }
    assert.equal((await w.tick(NOW + 3 * 60)).sent, 0)
    assert.equal(w.sent.length, 1)
    assert.equal(stepStates(w.db)[1], 'approved')
    w.relay.onLookup = undefined
    assert.equal((await w.tick(NOW + 3 * 60 + 60)).sent, 1)
  } finally { delete process.env.OUTREACH_TEST_TENANT_ID }
})

test('the sequence pass opens its own read of the mailbox only when a step could go out now', async () => {
  const w = await workspace()
  await w.start()
  await w.tick(NOW + 30) // the pass that activates the set
  let dials = 0
  const real = w.imap().dial!
  const pass = (at: number) => runSequences(w.db, 'A', 'Acme', { master, now: at, baseUrl: 'https://app.test', smtp: w.smtp, imap: w.imap({ dial: (...a: Parameters<typeof real>) => { dials++; return real(...a) } }), flags: { SEQUENCES_ENABLED: '1' } })
  await pass(NOW + 60)
  assert.equal(dials, 0)
  await pass(NOW + 3 * DAY)
  assert.equal(dials, 1)
  // a set that started in another mailbox than the one dazl sends from now cannot send, so it opens no read
  w.db.prepare('UPDATE outreach_messages SET sent_from = ? WHERE id = ?').run('other@acme.example', w.mid)
  await pass(NOW + 3 * DAY + 60)
  assert.equal(dials, 1)
})

test('an oversized message is dated by when it was found, so an older provider date still holds the set until it is checked', async () => {
  const w = await workspace()
  const firstId = await w.start()
  w.serve.whole = [1]; w.serve.chunk = 16 * 1024
  w.arrives(NOW - 60, reply({ refs: `<${firstId}>`, text: 'z'.repeat(1500 * 1024), id: 'old-huge' }))
  const readAt = NOW + 3 * DAY
  const out = await syncImapReplies(w.db, 'A', w.imap({ now: readAt }))
  assert.equal(out.reviews, 1)
  assert.equal(unreadNotes(w.db, 'A', MAILBOX.username).newest, readAt)
  assert.equal(unreadMessageHold(w.db, 'A', MAILBOX.username, NOW, w.seq), true)
  assert.equal(out.freshAsOf, NOW, 'the partial pass is fresh only as far as the last full read, not the unread message')
  // the next read completes, and the set still sends nothing until the person has checked the passed-over message
  const due = readAt + 60
  assert.equal((await w.tick(due)).sent, 0)
  assert.equal(w.sent.length, 1)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: due }).get(w.lead)?.waiting, 'mailbox_message_unread')
  assert.equal(markUnreadChecked(w.db, 'A', { mailbox: MAILBOX.username, count: 1, ids: [w.seq] }, due + 10), 'ok')
  assert.equal((await w.tick(due + 20)).sent, 1)
})

test('a confirmation covers only the sets it named: one omitted from the page stays held when it later enters the list', async () => {
  const w = await workspace()
  await w.start()
  w.db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES ('u1', 'A', 'imap_message_unreadable', 'one message was too large', ?, ?)").run(MAILBOX.username.toLowerCase(), NOW + 60)
  // 200 newer open sets push it off the page, where it cannot be seen or stopped
  const ins = w.db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status, created_at) VALUES (?, 'A', ?, ?, 'x@example.test', 'draft', ?)")
  for (let i = 0; i < SEQUENCES_LISTED; i++) ins.run(`filler${i}`, `l${i}`, `m${i}`, NOW + 1000 + i)
  const seen = { mailbox: MAILBOX.username, count: 1 }
  assert.equal(markUnreadChecked(w.db, 'A', { ...seen, ids: [w.seq] }, NOW + 120), 'stale') // not a set the page lists
  assert.equal(markUnreadChecked(w.db, 'A', { ...seen, ids: ['filler5'] }, NOW + 120), 'ok')
  assert.equal(unreadMessageHold(w.db, 'A', MAILBOX.username, NOW, 'filler5'), false) // the set it named
  assert.equal(unreadMessageHold(w.db, 'A', MAILBOX.username, NOW, w.seq), true) // the one it did not
  // a newer set is removed and it moves into the list: the earlier confirmation never named it
  w.db.prepare("DELETE FROM sequences WHERE id = 'filler0'").run()
  assert.equal(unreadMessageHold(w.db, 'A', MAILBOX.username, NOW, w.seq), true)
  const at = NOW + 3 * DAY
  assert.equal((await w.tick(at)).sent, 0)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: at }).get(w.lead)?.waiting, 'mailbox_message_unread')
  // the person, now seeing it, names it
  assert.equal(markUnreadChecked(w.db, 'A', { ...seen, ids: [w.seq] }, at + 10), 'ok')
  assert.equal((await w.tick(at + 20)).sent, 1)
})

test('stopped history does not hide an older active set from unread confirmation', async () => {
  const w = await workspace()
  await w.start()
  w.db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES ('u1', 'A', 'imap_message_unreadable', 'one message was too large', ?, ?)").run(MAILBOX.username.toLowerCase(), NOW + 60)
  // A full page of newer stopped history must not displace the actionable set.
  const ins = w.db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status, created_at) VALUES (?, 'A', ?, ?, 'x@example.test', 'stopped', ?)")
  for (let i = 0; i < SEQUENCES_LISTED; i++) ins.run(`filler${i}`, `l${i}`, `m${i}`, NOW + 1000 + i)
  const seen = { mailbox: MAILBOX.username, count: 1 }
  assert.equal(markUnreadChecked(w.db, 'A', { ...seen, ids: [w.seq] }, NOW + 120), 'ok')
  assert.equal(unreadMessageHold(w.db, 'A', MAILBOX.username, NOW, w.seq), false)
  // The oldest stopped row falls outside the same bounded page and cannot be confirmed unseen.
  assert.equal(markUnreadChecked(w.db, 'A', { ...seen, ids: ['filler0'] }, NOW + 130), 'stale')
  assert.equal((await w.tick(NOW + 3 * DAY)).sent, 1)
})
