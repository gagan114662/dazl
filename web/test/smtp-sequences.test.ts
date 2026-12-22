// The follow-ups task's stated intent (#2122): a person whose mailbox is connected with an app password approves a first
// email and two follow-ups and dazl sends the follow-ups on schedule; the set stops on a reply, a bounce or an
// unsubscribe; a disconnected mailbox or a failed read sends nothing; nothing sends when reading is stale.
// The mail server and the SMTP relay are in-process stand-ins: no socket is opened and no DNS is asked.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import { createJob } from '../lib/scan/store.ts'
import { migrateSchedulerRuns } from '../lib/ops/scheduler-runs.ts'
import { acceptReadConsent } from '../lib/outreach/replies.ts'
import { approveSequence, createSequence, runSequences, sequenceStatusByLead } from '../lib/outreach/sequences.ts'
import { approve, isSuppressed, resolveUncertain, saveSettings, sendMessage, suppress } from '../lib/outreach/service.ts'
import { schedulerReadiness } from '../lib/outreach/scheduler-readiness.ts'
import { syncImapReplies, type ImapSyncDeps } from '../lib/email/imap-monitor.ts'
import { disconnectSmtpMailbox } from '../lib/email/smtp-store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import type { SendingTransport, SmtpMessage } from '../lib/email/smtp-connect.ts'
import { ADDRESS, bounce, connect, imapServer, lookup, MAILBOX, master, NOW, reply, setup, type Mail } from './helpers/imap-mailbox.ts'

const DAY = 86400
const LEAD = 'lead@leadco.example'

// A workspace with its mailbox connected and read, and one first email with its drafted set of follow-ups.
async function workspace(o: { read?: boolean } = {}) {
  const db = setup()
  migrateSchedulerRuns(db)
  await connect(db)
  acceptReadConsent(db, 'A')
  saveSettings(db, 'A', { sender_name: 'Pat Smith', postal_address: ADDRESS })
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?)')
    .run(lead, job, 'Acme', LEAD, 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, lead)
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(mid, 'A', lead, LEAD, 'A quick question', 'This is a draft message for review, about your roofing crew.')
  const seq = createSequence(db, 'A', mid)

  const mail: Mail[] = []
  let password: string | undefined
  const imap = (over: ImapSyncDeps = {}): ImapSyncDeps => ({ master, lookup, dial: imapServer({ uidValidity: 7, mail, password }).dial, resolveMxFor: async () => [], ...over })
  const sent: SmtpMessage[] = []
  const relay: { onLookup?: () => void; fail?: { code: string } } = {}
  const smtp = {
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
  return { db, lead, mid, seq, sent, relay, tick, start, approveSet, arrives, imap, refuseSignIn: () => { password = 'changed at the provider' } }
}
const set = (db: Database.Database) => db.prepare('SELECT status, stop_reason FROM sequences').get() as { status: string; stop_reason: string | null }
const header = (m: SmtpMessage, name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(m.raw.toString('utf8').split('\r\n\r\n')[0])?.[1]
const decodeBody = (m: SmtpMessage) => Buffer.from(m.raw.toString('utf8').split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n')
const decodeSubject = (m: SmtpMessage) => header(m, 'Subject')!.replace(/^=\?UTF-8\?B\?(.*)\?=$/, (_, b64) => Buffer.from(b64, 'base64').toString('utf8'))
const stepStates = (db: Database.Database) => (db.prepare('SELECT status FROM sequence_steps ORDER BY step').all() as { status: string }[]).map(s => s.status)

test('an app-password mailbox sends both follow-ups on day 3 and day 7, each once, as replies to the first email', async () => {
  const w = await workspace()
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
  // each message the relay took carries the words the person approved, and the subject they approved
  const approved = w.db.prepare('SELECT subject, body FROM sequence_steps ORDER BY step').all() as { subject: string; body: string }[]
  assert.equal(approved.length, 3)
  w.sent.forEach((m, i) => {
    assert.equal(decodeSubject(m), approved[i].subject)
    assert.ok(decodeBody(m).startsWith(approved[i].body), `step ${i + 1} body differs from the approved words`)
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
  assert.deepEqual([r.sent, r.stopped], [0, 'imap_sign_in_failed'])
  assert.equal(w.sent.length, 1)
  assert.equal(sequenceStatusByLead(w.db, 'A', { now: NOW + 3 * DAY }).get(w.lead)?.waiting, 'mailbox_read_failed')
})

test('nothing sends on a read that left mail unread, which may hold an opt-out', async () => {
  const w = await workspace()
  const firstId = await w.start()
  w.arrives(NOW + 60, reply({ from: 'someone@else.example', refs: '<unrelated@else.example>', text: 'Newsletter', id: 'n1' }))
  w.arrives(NOW + 61, reply({ refs: `<${firstId}>`, text: 'Please unsubscribe me', id: 'n2' }))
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

test('a read that goes stale or fails while the relay is being looked up keeps the follow-up from the relay', async () => {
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

test('a first email whose delivery is confirmed later still starts the thread its follow-ups use', async () => {
  const w = await workspace()
  w.approveSet()
  assert.equal(await sendMessage(w.db, 'A', w.mid, { master, now: NOW, baseUrl: 'https://app.test', smtp: { lookup, connect: (): SendingTransport => ({ sendMail: async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }, close: () => {} }) } }), 'uncertain')
  resolveUncertain(w.db, 'A', w.mid, 'sent', { now: NOW })
  w.db.prepare("UPDATE autopilot_settings SET paused = 0, pause_reason = NULL WHERE tenant_id = 'A'").run()
  w.relay.fail = undefined
  assert.equal((await w.tick(NOW + 3 * DAY)).sent, 1)
  assert.match(header(w.sent[0], 'In-Reply-To') ?? '', /^<dazl\.[0-9a-f]+@/)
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
