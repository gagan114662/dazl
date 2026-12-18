// #2122: an approved email goes out from the workspace's own mailbox over SMTP (app password) when no Gmail connection is
// active. Every send guard still holds at the SMTP handoff, the email can never go out twice, and with no mailbox nothing is
// sent. Unit tests use a stub relay. The wire test below uses Nodemailer and an isolated loopback-only SMTP inbox.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import nodemailer from 'nodemailer'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateSmtpMailboxes, saveSmtpMailbox, disconnectSmtpMailbox } from '../lib/email/smtp-store.ts'
import { completeOAuth, startOAuth } from '../lib/gmail/oauth.ts'
import { approve, approveBlockReason, editDraft, OutreachError, saveSettings, sendBlockReason, sendMessage, skip, suppress, type Deps } from '../lib/outreach/service.ts'
import { readyMailbox, sendingMailbox } from '../lib/outreach/mailbox.ts'
import { sendTestToSelf } from '../lib/outreach/test-send.ts'
import type { SendingTransport, SmtpMessage, SmtpOptions } from '../lib/email/smtp-connect.ts'

const NOW = 1_800_000_000
const master = randomBytes(32)
const MAILBOX = { host: 'smtp.mailhost.example', port: 465, username: 'pat@acme.example', password: 'app password 1' }
const ADDRESS = '100 Example Road, Suite 2, Exampletown EX 00000'

function setup() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db)
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT INTO users (id) VALUES ('A'), ('B')")
  migrateSmtpMailboxes(db)
  return db
}
const connectMailbox = (db: Database.Database, tenant = 'A', mailbox = MAILBOX) => saveSmtpMailbox(sqliteDb(db), tenant, mailbox, master)

function addApprovable(db: Database.Database, tenant = 'A', email = 'lead@acme.example') {
  saveSettings(db, tenant, { sender_name: 'Pat Smith', postal_address: ADDRESS })
  const job = createJob(db, tenant, { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?)')
    .run(lead, job, 'Acme', email, 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, lead)
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(mid, tenant, lead, email, 'A quick question', 'This is a draft message for review, about your roofing crew.')
  return { lead, mid }
}

// The stub relay: records what it was handed, answers like a relay that accepted the one recipient (or fails as told).
function relay(o: { fail?: { code?: string } | 'empty'; onLookup?: () => void } = {}) {
  const sent: { options: SmtpOptions; message: SmtpMessage }[] = []
  let closes = 0
  const smtp = {
    lookup: async () => { o.onLookup?.(); return [{ address: '8.8.8.8', family: 4 }] },
    connect: (options: SmtpOptions): SendingTransport => ({
      sendMail: async message => {
        sent.push({ options, message })
        if (o.fail === 'empty') return { accepted: [], messageId: '<x@relay>' }
        if (o.fail) throw Object.assign(new Error('relay said no'), o.fail)
        return { accepted: [message.envelope.to], messageId: '<relay-assigned@relay>' }
      },
      close: () => { closes++ },
    }),
  }
  return { sent, smtp, closes: () => closes }
}
const deps = (smtp: Deps['smtp'], over: Partial<Deps> = {}): Deps => ({ master, now: NOW, baseUrl: 'https://app.test', smtp, ...over })
const row = (db: Database.Database, id: string) => db.prepare('SELECT status, error, sent_at, gmail_id, thread_id, smtp_message_id FROM outreach_messages WHERE id = ?').get(id) as { status: string; error: string | null; sent_at: number | null; gmail_id: string | null; thread_id: string | null; smtp_message_id: string | null }
const headers = (raw: Buffer) => raw.toString('utf8').split('\r\n\r\n')[0]
const body = (raw: Buffer) => Buffer.from(raw.toString('utf8').split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n')
const code = (c: string) => (e: unknown) => e instanceof OutreachError && e.code === c

test('isolated SMTP inbox receives only the approved edit, and a 550 refusal never records delivery (#2258)', async t => {
  // No forwarding, external hostname or provider. Only dummy credentials are
  // accepted and only one reserved recipient can receive DATA, in memory.
  const inbox: Buffer[] = []
  let connections = 0
  const server = createServer(socket => {
    connections++
    socket.setTimeout(3000, () => socket.destroy())
    const answer = (s: string) => socket.write(s + '\r\n')
    answer('220 localhost')
    let signedIn = false, sender = false, recipient = false
    let data: string[] | null = null
    createInterface({ input: socket, crlfDelay: Infinity }).on('line', line => {
      if (data) {
        if (line !== '.') { data.push(line.replace(/^\.\./, '.')); return }
        inbox.push(Buffer.from(data.join('\r\n')))
        data = null
        answer('250 received')
      } else if (line.startsWith('EHLO ')) answer('250-localhost\r\n250 AUTH PLAIN')
      else if (line.startsWith('AUTH PLAIN ')) {
        signedIn = Buffer.from(line.slice(11), 'base64').toString() === `\0${MAILBOX.username}\0${MAILBOX.password}`
        answer(signedIn ? '235 accepted' : '535 denied')
      } else if (signedIn && line === `MAIL FROM:<${MAILBOX.username}>`) { sender = true; answer('250 ok') }
      else if (sender && line === 'RCPT TO:<lead@acme.example>') { recipient = true; answer('250 ok') }
      else if (recipient && line === 'DATA') { data = []; answer('354 send message') }
      else if (line === 'QUIT') socket.end('221 bye\r\n')
      else answer('550 mailbox unavailable')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const d = deps({
    lookup: relay().smtp.lookup, // DNS fixture only. The transport is pinned to the local listener.
    connect: ({ auth }) => nodemailer.createTransport({
      host: '127.0.0.1', port: address.port, name: 'localhost', secure: false, auth,
      greetingTimeout: 2000, connectionTimeout: 2000, socketTimeout: 3000,
    }),
  })
  const db = setup()
  t.after(() => db.close())
  await connectMailbox(db)
  await connectMailbox(db, 'B', { ...MAILBOX, username: 'owner@other.example' })
  const { mid } = addApprovable(db)
  approve(db, 'A', mid)
  editDraft(db, 'A', mid, { subject: 'Checking in', body: 'I saw your job posting for Staff Accountant. Open to a quick chat?' })
  await assert.rejects(sendMessage(db, 'A', mid, d), code('not_approved'))
  approve(db, 'A', mid)
  await assert.rejects(sendMessage(db, 'B', mid, d), code('not_found'))
  const skipped = addApprovable(db, 'A', 'other@acme.example')
  skip(db, 'A', skipped.mid)
  await assert.rejects(sendMessage(db, 'A', skipped.mid, d), code('not_approved'))
  assert.equal(connections, 0)
  assert.equal(await sendMessage(db, 'A', mid, d), 'sent')
  assert.equal(await sendMessage(db, 'A', mid, d), 'sent')
  assert.equal(connections, 1)
  assert.match(headers(inbox[0]), /^From: "Pat Smith" <pat@acme\.example>$/m)
  assert.match(headers(inbox[0]), /^To: lead@acme\.example$/m)
  assert.ok(headers(inbox[0]).includes(`Message-ID: <${row(db, mid).smtp_message_id}>`))
  assert.match(headers(inbox[0]), /^Subject: Checking in$/m)
  assert.equal(body(inbox[0]).split('\n\n--\n')[0], 'I saw your job posting for Staff Accountant. Open to a quick chat?')
  const refused = addApprovable(db, 'A', 'unavailable@acme.example')
  approve(db, 'A', refused.mid)
  await assert.rejects(sendMessage(db, 'A', refused.mid, d), code('smtp_rejected'))
  assert.deepEqual([row(db, refused.mid).sent_at, row(db, refused.mid).status], [null, 'approved'])
  assert.equal(connections, 2)
  assert.equal(inbox.length, 1)
})

test('an approved email goes out from the connected SMTP mailbox: From is that mailbox, the Message-ID is recorded', async () => {
  const db = setup()
  const connection = await connectMailbox(db)
  const { mid } = addApprovable(db)
  assert.deepEqual(sendingMailbox(db, 'A'), { kind: 'smtp', email: MAILBOX.username, connectionId: connection })
  assert.equal(approveBlockReason(db, 'A', mid), null, 'a connected SMTP mailbox is a mailbox approval accepts')
  approve(db, 'A', mid)
  assert.equal(sendBlockReason(db, 'A', mid, { now: NOW }), null)
  const r = relay()
  assert.equal(await sendMessage(db, 'A', mid, deps(r.smtp)), 'sent')
  assert.equal(r.sent.length, 1)
  const { options, message } = r.sent[0]
  assert.equal(options.host, '8.8.8.8', 'the relay is dialled at the address resolved as public')
  assert.equal(options.tls.servername, MAILBOX.host, 'TLS still checks the configured host name')
  assert.deepEqual(options.auth, { user: MAILBOX.username, pass: MAILBOX.password }, 'the stored app password is decrypted for the send')
  assert.deepEqual(message.envelope, { from: MAILBOX.username, to: 'lead@acme.example' })
  const head = headers(message.raw)
  assert.match(head, /^From: "Pat Smith" <pat@acme\.example>$/m)
  assert.match(head, /^To: lead@acme\.example$/m)
  assert.match(head, new RegExp(`^Message-ID: <dazl\\.${mid}@acme\\.example>$`, 'm'))
  assert.match(head, /^List-Unsubscribe: <https:\/\/app\.test\/api\/unsubscribe\?t=/m)
  const text = body(message.raw)
  assert.match(text, /about your roofing crew/)
  assert.match(text, /Pat Smith\n100 Example Road/, 'the sender name and mailing address are appended')
  assert.match(text, /unsubscribe here: https:\/\/app\.test\/api\/unsubscribe\?t=/)
  const after = row(db, mid)
  assert.equal(after.status, 'sent')
  assert.equal(after.sent_at, NOW)
  assert.equal(after.smtp_message_id, `dazl.${mid}@acme.example`, "dazl's own Message-ID, which a later message names in In-Reply-To")
  assert.equal(after.gmail_id, null, 'the Gmail reply sync never mistakes an SMTP send for a Gmail message')
  assert.equal(after.thread_id, null)
  assert.equal(r.closes(), 1, 'the connection is closed after the send')
})

test('never twice: a repeat answers sent without a second handoff, and a concurrent send is refused', async () => {
  const db = setup()
  await connectMailbox(db)
  const { mid } = addApprovable(db)
  approve(db, 'A', mid)
  const r = relay()
  const both = await Promise.allSettled([sendMessage(db, 'A', mid, deps(r.smtp)), sendMessage(db, 'A', mid, deps(r.smtp))])
  assert.deepEqual(both.map(x => x.status).sort(), ['fulfilled', 'rejected'])
  assert.ok(both.some(x => x.status === 'rejected' && code('already_sending')(x.reason)), 'the second claim finds the message already sending')
  assert.equal(await sendMessage(db, 'A', mid, deps(r.smtp)), 'sent', 'a retry of a sent message is answered from the row')
  assert.equal(r.sent.length, 1, 'exactly one message reached the relay')
  assert.throws(() => db.prepare("UPDATE outreach_messages SET status = 'approved' WHERE id = ?").run(mid), /final outreach status/, 'a sent row can never become sendable again')
})

test('approval is required: a draft is never handed to the relay', async () => {
  const db = setup()
  await connectMailbox(db)
  const { mid } = addApprovable(db)
  const r = relay()
  await assert.rejects(sendMessage(db, 'A', mid, deps(r.smtp)), code('not_approved'))
  approve(db, 'A', mid)
  editDraft(db, 'A', mid, { subject: 'A changed subject', body: 'The words changed after approval, so approval is dropped.' })
  await assert.rejects(sendMessage(db, 'A', mid, deps(r.smtp)), code('not_approved'), 'an edit after approval drops the approval')
  assert.equal(r.sent.length, 0)
})

test('the guards are re-read at the SMTP handoff, after the relay lookup', async () => {
  for (const [what, change, want] of [
    ['an unsubscribe recorded during the lookup', (db: Database.Database) => suppress(db, 'A', 'lead@acme.example', 'unsubscribe'), 'suppressed'],
    ['the mailbox disconnected during the lookup', (db: Database.Database, id: string) => { db.prepare('DELETE FROM mailbox_connections WHERE id = ?').run(id) }, 'gmail_not_connected'],
    ['the mailbox reconnected (a new connection) during the lookup', (db: Database.Database) => { db.prepare("UPDATE mailbox_connections SET id = 'replaced-connection' WHERE tenant_id = 'A'").run() }, 'connection_replaced'],
    ['the mailbox switched to another address during the lookup', (db: Database.Database) => { db.prepare("UPDATE mailbox_connections SET smtp_username = 'other@acme.example' WHERE tenant_id = 'A'").run() }, 'sender_changed'],
    ['the words changed during the lookup', (db: Database.Database) => { db.prepare("UPDATE outreach_messages SET body = 'Different words than the ones that were approved.', words_rev = words_rev + 1").run() }, 'changed_since_approval'],
    ['autopilot paused during the lookup', (db: Database.Database) => { db.exec('CREATE TABLE autopilot_settings (tenant_id TEXT PRIMARY KEY, paused INTEGER)'); db.prepare("INSERT INTO autopilot_settings VALUES ('A', 1)").run() }, 'paused'],
  ] as const) {
    const db = setup()
    const connection = await connectMailbox(db)
    const { mid } = addApprovable(db)
    approve(db, 'A', mid)
    const r = relay({ onLookup: () => change(db, connection) })
    await assert.rejects(sendMessage(db, 'A', mid, deps(r.smtp)), code(want), what)
    assert.equal(r.sent.length, 0, `${what}: nothing reached the relay`)
    assert.deepEqual([row(db, mid).status, row(db, mid).error], ['approved', want], `${what}: the email is back in the queue with its reason, not sent`)
  }
})

test('the daily limit holds for SMTP sends', async () => {
  const db = setup()
  await connectMailbox(db)
  const r = relay()
  let refused = false
  for (let i = 0; i < 40 && !refused; i++) {
    const { mid } = addApprovable(db, 'A', `lead${i}@acme${i}.example`)
    db.prepare("UPDATE leads SET source_url = ? WHERE id = (SELECT lead_id FROM outreach_messages WHERE id = ?)").run(`https://acme${i}.example/jobs`, mid)
    approve(db, 'A', mid)
    try { await sendMessage(db, 'A', mid, deps(r.smtp)) } catch (e) {
      assert.ok(code('daily_cap')(e), String(e))
      assert.equal(row(db, mid).status, 'approved')
      refused = true
    }
  }
  assert.ok(refused, 'the cap refused a send')
  assert.ok(r.sent.length > 0 && r.sent.length < 40)
})

test('a refused sign-in or envelope is known not sent; a dropped connection is uncertain and never resent', async () => {
  for (const [fail, want] of [[{ code: 'EAUTH' }, 'smtp_sign_in_failed'], [{ code: 'EENVELOPE' }, 'smtp_rejected']] as const) {
    const db = setup()
    await connectMailbox(db)
    const { mid } = addApprovable(db)
    approve(db, 'A', mid)
    await assert.rejects(sendMessage(db, 'A', mid, deps(relay({ fail }).smtp)), code(want))
    assert.deepEqual([row(db, mid).status, row(db, mid).error], ['approved', want])
  }
  for (const fail of [{ code: 'ESOCKET' }, { code: 'ETIMEDOUT' }, {}, 'empty'] as const) {
    const db = setup()
    await connectMailbox(db)
    const { mid } = addApprovable(db)
    approve(db, 'A', mid)
    const r = relay({ fail })
    assert.equal(await sendMessage(db, 'A', mid, deps(r.smtp)), 'uncertain')
    assert.deepEqual([row(db, mid).status, row(db, mid).error], ['uncertain', 'send_outcome_unknown'])
    await assert.rejects(sendMessage(db, 'A', mid, deps(r.smtp)), code('already_uncertain'), 'an uncertain send is never retried by itself')
    assert.equal(r.sent.length, 1)
  }
  const db = setup()
  await connectMailbox(db)
  const { mid } = addApprovable(db)
  approve(db, 'A', mid)
  const unreachable = { lookup: async () => [{ address: '10.0.0.5', family: 4 }], connect: () => assert.fail('a host that is not public is never dialled') }
  await assert.rejects(sendMessage(db, 'A', mid, deps(unreachable)), code('smtp_unavailable'))
  assert.equal(row(db, mid).status, 'approved')
})

test('no mailbox connected: nothing can be approved or sent', async () => {
  const db = setup()
  const { mid } = addApprovable(db)
  assert.equal(sendingMailbox(db, 'A'), null)
  assert.equal(approveBlockReason(db, 'A', mid), 'gmail_not_connected')
  assert.throws(() => approve(db, 'A', mid), code('gmail_not_connected'))
  const id = await connectMailbox(db)
  approve(db, 'A', mid)
  assert.ok(await disconnectSmtpMailbox(sqliteDb(db), 'A', id))
  assert.equal(sendBlockReason(db, 'A', mid, { now: NOW }), 'gmail_not_connected')
  const r = relay()
  await assert.rejects(sendMessage(db, 'A', mid, deps(r.smtp)), code('gmail_not_connected'))
  assert.equal(r.sent.length, 0)
  assert.equal(row(db, mid).status, 'approved', 'the approved email stays queued for when a mailbox is connected')
})

test('an active Gmail connection keeps sending through Gmail; SMTP is used only without one', async () => {
  const db = setup()
  await connectMailbox(db)
  const env = { GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' }
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status })
  const idToken = 'x.' + Buffer.from(JSON.stringify({ email: 'me@gmail-side.example', email_verified: true })).toString('base64url') + '.y'
  const state = new URL(startOAuth(db, 'A', { env, now: NOW })).searchParams.get('state')!
  await completeOAuth(db, 'A', 'c', state, { env, master, now: NOW, fetchImpl: (async () => json({ refresh_token: 'rt', scope: 'https://www.googleapis.com/auth/gmail.send', id_token: idToken })) as unknown as typeof fetch })
  assert.equal(sendingMailbox(db, 'A')?.kind, 'gmail')
  assert.deepEqual(readyMailbox(db, 'A'), { kind: 'gmail', email: 'me@gmail-side.example' }, 'the Outreach page names the mailbox a Send would use')
  const { mid } = addApprovable(db)
  approve(db, 'A', mid)
  const gmail: string[] = []
  const r = relay()
  const out = await sendMessage(db, 'A', mid, deps(r.smtp, { env, fetchImpl: (async () => json({ access_token: 'at' })) as unknown as typeof fetch, sendFn: (async (_t: string, raw: string) => { gmail.push(raw); return { id: 'gm1', threadId: 'th1' } }) as never }))
  assert.equal(out, 'sent')
  assert.equal(gmail.length, 1)
  assert.equal(r.sent.length, 0, 'the SMTP relay was not used')
  assert.deepEqual([row(db, mid).gmail_id, row(db, mid).smtp_message_id], ['gm1', null])
  db.prepare("UPDATE gmail_accounts SET status = 'needs_reconnect' WHERE tenant_id = 'A'").run()
  assert.equal(sendingMailbox(db, 'A')?.kind, 'smtp', 'a Gmail connection that needs reconnecting gives way to the connected mailbox')
  assert.deepEqual(readyMailbox(db, 'A'), { kind: 'smtp', email: MAILBOX.username })
  db.prepare("DELETE FROM mailbox_connections WHERE tenant_id = 'A'").run()
  assert.equal(readyMailbox(db, 'A'), null, 'a Gmail connection that needs reconnecting is no mailbox to send from')
  assert.equal(readyMailbox(db, 'B'), null)
})

test('tenant isolation: one workspace never sends through, or reads, another workspace\'s mailbox', async () => {
  const db = setup()
  await connectMailbox(db, 'B', { ...MAILBOX, username: 'owner@other.example', password: 'b secret' })
  const { mid } = addApprovable(db, 'A')
  assert.equal(sendingMailbox(db, 'A'), null, "B's mailbox is not A's")
  assert.equal(approveBlockReason(db, 'A', mid), 'gmail_not_connected')
  const r = relay()
  await assert.rejects(sendMessage(db, 'B', mid, deps(r.smtp)), code('not_found'), "B cannot send A's email")
  const a = await connectMailbox(db, 'A')
  approve(db, 'A', mid)
  // A's stored password was encrypted for A's connection: re-pointing the row at B makes it unreadable, never B's to use.
  db.prepare("DELETE FROM mailbox_connections WHERE tenant_id = 'B'").run()
  db.prepare("UPDATE mailbox_connections SET tenant_id = 'B' WHERE id = ?").run(a)
  assert.equal(sendingMailbox(db, 'A'), null)
  await assert.rejects(sendMessage(db, 'A', mid, deps(r.smtp)), code('gmail_not_connected'))
  assert.equal(r.sent.length, 0)
})

test('a second email to someone already emailed over SMTP is held: with no reply reading, an opt-out could be unseen', async () => {
  const db = setup()
  await connectMailbox(db)
  db.exec("CREATE TABLE scheduler_progress (tenant_id TEXT, kind TEXT, last_success_at INTEGER); CREATE TABLE mail_read_consent (tenant_id TEXT PRIMARY KEY, version TEXT)")
  const first = addApprovable(db, 'A', 'lead@acme.example')
  approve(db, 'A', first.mid)
  const r = relay()
  assert.equal(await sendMessage(db, 'A', first.mid, deps(r.smtp)), 'sent', 'a first contact needs no reply history')
  db.prepare("UPDATE outreach_messages SET to_email = 'lead@acme.example' WHERE id = ?").run(first.mid)
  const job = db.prepare('SELECT scan_job_id FROM leads WHERE id = ?').get(first.lead) as { scan_job_id: string }
  const lead2 = randomBytes(12).toString('hex'), mid2 = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence, human_confirmed_at, human_confirmed_from) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(lead2, job.scan_job_id, 'Acme', 'lead@acme.example', 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90, NOW, 'test_review')
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, 'A', ?, 'lead@acme.example', 'Following up', 'A second email to someone who was already emailed once.')").run(mid2, lead2)
  approve(db, 'A', mid2)
  await assert.rejects(sendMessage(db, 'A', mid2, deps(r.smtp)), code('reply_sync_stale'))
  assert.equal(r.sent.length, 1, 'the second email was held, not sent')
})

test('"Send test to me" goes from the connected mailbox to its own address; the draft is untouched', async () => {
  const db = setup()
  await connectMailbox(db)
  const { mid } = addApprovable(db)
  const r = relay()
  assert.equal(await sendTestToSelf(db, 'A', mid, { master, baseUrl: 'https://app.test', smtp: r.smtp }), MAILBOX.username)
  assert.equal(r.sent.length, 1)
  assert.deepEqual(r.sent[0].message.envelope, { from: MAILBOX.username, to: MAILBOX.username }, 'the prospect is not emailed')
  assert.match(headers(r.sent[0].message.raw), /^Subject: \[Test\] A quick question$/m)
  assert.equal(row(db, mid).status, 'draft')
  // The words changing during the lookup refuses the test, as on the Gmail path.
  const changing = relay({ onLookup: () => editDraft(db, 'A', mid, { subject: 'New words', body: 'The words changed while the test was being prepared.' }) })
  await assert.rejects(sendTestToSelf(db, 'A', mid, { master, baseUrl: 'https://app.test', smtp: changing.smtp }), code('draft_changed'))
  assert.equal(changing.sent.length, 0)
})
