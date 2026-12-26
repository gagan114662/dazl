// #2122: connecting a mailbox with an app password, and what dazl says about the replies it can and cannot see.
// Everything runs in this process or against a loopback server started by the test: no real mailbox, no DNS.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { migrateScan } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateReplies, acceptReadConsent } from '../lib/outreach/replies.ts'
import { migrateSmtpMailboxes, saveSmtpMailbox } from '../lib/email/smtp-store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { gmailReadingOn, ownMailboxReading, repliesObserved, replyReadingOn } from '../lib/outreach/reply-reading.ts'
import { actionMessage, replyReadingState } from '../lib/outreach/replies-view.ts'
import { cleanAppPassword, connectFailure } from '../lib/email/provider-notes.ts'
import { openImap, ImapError } from '../lib/email/imap-client.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const NOW = 1_800_000_000
const BOX = { host: 'smtp.mailhost.example', port: 465, username: 'pat@acme.example', password: 'x', imap: { host: 'imap.mailhost.example', port: 993 } }

async function workspace(o: { gmail?: { read: boolean }; imap?: boolean }) {
  const raw = new Database(':memory:')
  migrateScan(raw); migrateOutreach(raw); migrateConnectors(raw); migrateReplies(raw)
  raw.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT OR IGNORE INTO users (id) VALUES ('A'), ('B')")
  migrateSmtpMailboxes(raw)
  if (o.gmail) raw.prepare("INSERT INTO gmail_accounts (tenant_id, email, refresh_ct, status, read_granted) VALUES ('A', 'pat@gmail.example', 'ct', 'active', ?)").run(o.gmail.read ? 1 : 0)
  if (o.imap) await saveSmtpMailbox(sqliteDb(raw), 'A', BOX, Buffer.alloc(32, 3))
  acceptReadConsent(raw, 'A')
  return { raw, db: sqliteDb(raw) }
}
let n = 0
const sent = (raw: Database.Database, via: 'gmail' | 'smtp' | 'hand', at = NOW, tenant = 'A') => raw.prepare(`INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, gmail_id, smtp_message_id, sent_manually_at, sent_from)
  VALUES (?, ?, ?, 'x@lead.example', 'A question', 'A first email, long enough to store.', 'sent', ?, ?, ?, ?, ?)`).run(`m${++n}`, tenant, `l${n}`, at, via === 'gmail' ? `g${n}` : null, via === 'smtp' ? `<${n}@acme.example>` : null, via === 'hand' ? at : null, via === 'gmail' ? 'pat@gmail.example' : via === 'smtp' ? BOX.username : null)

test('#2122 replies count as observed only when every mailbox that sent is being read', async () => {
  const { raw, db } = await workspace({ gmail: { read: false }, imap: true })
  raw.exec(`UPDATE mailbox_connections SET imap_state = 'ok', imap_read_at = ${NOW}`)
  sent(raw, 'smtp')
  assert.equal(await repliesObserved(db, 'A'), true, 'control: sent from the mailbox that is read')
  sent(raw, 'gmail')
  assert.equal(await repliesObserved(db, 'A'), false, 'one went out through a send-only Gmail: its replies are unknown, not zero')
  assert.equal(await repliesObserved(db, 'A', NOW + 1), true, 'a window that holds no Gmail send is fully observed')
  // the other way round: Gmail is read, an app-password mailbox without an incoming server is not
  const other = await workspace({ gmail: { read: true } })
  sent(other.raw, 'gmail'); sent(other.raw, 'hand'); sent(other.raw, 'smtp', NOW, 'B')
  assert.equal(await repliesObserved(other.db, 'A'), true, 'control: hand-sent mail and another workspace do not count')
  sent(other.raw, 'smtp')
  assert.equal(await repliesObserved(other.db, 'A'), false)
})

test('#2122 a mailbox that refuses the sign-in is not reported as "no replies"', async () => {
  const { raw, db } = await workspace({ imap: true })
  sent(raw, 'smtp')
  assert.equal(await repliesObserved(db, 'A'), false, 'connected and never read yet: nobody has looked for a reply')
  raw.exec(`UPDATE mailbox_connections SET imap_state = 'sign_in', imap_read_at = ${NOW}`)
  assert.equal(await repliesObserved(db, 'A'), false)
  raw.exec("UPDATE mailbox_connections SET imap_state = 'ok'")
  assert.equal(await repliesObserved(db, 'A'), true)
  for (const route of ['home/results/route.ts', 'outreach/conversion/route.ts', 'outreach/conversion/export/route.ts']) {
    const src = read(`../app/api/${route}`)
    assert.match(src, /repliesObserved\(/, route)
    assert.doesNotMatch(src, /replyReadingOn/, route)
  }
})

test('#2122 the Gmail card says reading is on only when Gmail itself is read', async () => {
  const imapOnly = await workspace({ gmail: { read: false }, imap: true })
  assert.equal(await replyReadingOn(imapOnly.db, 'A'), true)
  assert.equal(await gmailReadingOn(imapOnly.db, 'A'), false)
  assert.equal(await gmailReadingOn((await workspace({ gmail: { read: true } })).db, 'A'), true, 'control')
  assert.match(read('../app/api/outreach/settings/route.ts'), /reply_reading_on: await gmailReadingOn\(/)
})

test('#2122 a workspace that reads only its own mailbox can check replies by hand and is not sent to Gmail', () => {
  const base = { gmail_status: 'none' as const, gmail_connected: false, read_granted: false, consent: { accepted: true } }
  assert.equal(replyReadingState({ ...base, mailbox_reads: true }), 'own_mailbox')
  assert.equal(replyReadingState({ ...base, gmail_status: 'active', gmail_connected: true, mailbox_reads: true }), 'own_mailbox')
  // controls: without that mailbox nothing changes, and Gmail reading keeps its own state
  assert.equal(replyReadingState(base), 'disconnected')
  assert.equal(replyReadingState({ gmail_status: 'active', gmail_connected: true, read_granted: true, consent: { accepted: true }, mailbox_reads: true }), 'on')
  const panel = read('../app/app/settings/replies-panel.tsx')
  const own = /state === 'own_mailbox' \? \(([\s\S]*?)\n      \) : /.exec(panel)?.[1] ?? ''
  assert.match(own, /i\.consent\.accepted[\s\S]*act\('sync'\)[\s\S]*Check replies now/)
  assert.doesNotMatch(own, /Connect Gmail|Reconnect/)
  assert.match(read('../app/api/outreach/replies/route.ts'), /mailbox_reads: /)
  const none = { threads: 0, replies: 0, optOuts: 0, bounces: 0, consents: 0, reviews: 0 }
  assert.match(actionMessage('sync', true, { ok: true, sync: { ...none, error: 'imap_sign_in_failed' } }), /not checked: your mailbox refused the app password/)
  assert.match(actionMessage('sync', true, { ok: true, sync: { ...none, error: 'imap_unavailable' } }), /not checked: your mailbox could not be reached/)
})

test('#2122 an app password copied from the provider page signs in: non-breaking spaces and Google\'s grouping are undone', () => {
  // Google shows the 16 letters in four groups; copied, the gaps can be non-breaking spaces, which no mail sign-in accepts.
  for (const shown of ['abcd efgh ijkl mnop', 'abcd\u00a0efgh\u00a0ijkl\u00a0mnop', ' abcd efgh ijkl mnop\n']) assert.equal(cleanAppPassword(shown, 'smtp.gmail.com'), 'abcdefghijklmnop')
  assert.equal(cleanAppPassword(' typed as is ', 'smtp.mailhost.example'), ' typed as is ')
  // controls: another provider's password keeps its inner spaces, and one that is not Google's shape is left alone
  assert.equal(cleanAppPassword('abcd efgh ijkl mnop', 'smtp.mailhost.example'), 'abcd efgh ijkl mnop')
  assert.equal(cleanAppPassword('my long pass phrase', 'smtp.gmail.com'), 'my long pass phrase')
  assert.equal(cleanAppPassword('abcd efgh ijkl mnop', 'smtp.gmail.com.evil.example'), 'abcd efgh ijkl mnop')
  assert.match(read('../lib/email/connect-mailbox.ts'), /cleanAppPassword\(/)
  assert.match(read('../app/api/settings/smtp/route.ts'), /connectMailbox\(/)
})

test('#2122 an answer about a message that cannot be understood fails the read in view, never skips the message as gone', async () => {
  const session = (fetched: string) => {
    let deliver: (chunk: Buffer) => void = () => {}
    return openImap({ host: 'imap.mailhost.example', port: 993, username: 'pat@acme.example', password: 'abcd' }, {
      lookup: async () => [{ address: '8.8.8.8', family: 4 }],
      dial: async () => ({
        write: line => { const tag = line.split(' ')[0]; setImmediate(() => deliver(Buffer.from(`${line.includes('FETCH') ? fetched : ''}${tag} OK done\r\n`))) },
        onData: cb => { deliver = cb; setImmediate(() => cb(Buffer.from('* OK ready\r\n'))) }, onEnd: () => {}, close: () => {},
      }),
    })
  }
  const unreadable = '* 1 FETCH (UID 5 BODY[HEADER.FIELDS (FROM)] "cut off\r\n'
  await assert.rejects((await session(unreadable)).fetchHeaders([5], 1000), (e: unknown) => e instanceof ImapError && e.failure === 'protocol')
  // a body that does not come back is already a failed read (imap-monitor.ts), so the body fetch only leaves it out
  assert.deepEqual(await (await session(unreadable)).fetchBodies([5], 1000), [])
  // controls: a message that left the mailbox has no answer at all, and news about other messages is not an error
  assert.deepEqual(await (await session('* 9 EXISTS\r\n* 3 FETCH (FLAGS (\\Seen))\r\n')).fetchHeaders([5], 1000), [])
})

test('#2122 a Microsoft mailbox that refuses an app password is told why, and what still works', () => {
  for (const host of ['outlook.office365.com', 'imap-mail.outlook.com']) {
    assert.match(connectFailure('incoming', host), /Microsoft does not accept app passwords for reading mail.*nothing was saved.*sending only/i)
  }
  for (const host of ['smtp.office365.com', 'smtp-mail.outlook.com', 'SMTP.Office365.com ']) {
    assert.match(connectFailure('outgoing', host), /Microsoft refused.*nothing was saved.*administrator/i)
  }
  assert.match(connectFailure('outgoing', 'smtp.gmail.com'), /2-Step Verification/)
  // control: any other provider keeps the plain sentence, a look-alike host included
  for (const host of ['smtp.mailhost.example', 'smtp.office365.com.evil.example', 'notoutlook.com']) assert.doesNotMatch(connectFailure('outgoing', host), /Microsoft|Google/)
  for (const part of ['outgoing', 'incoming'] as const) for (const host of ['smtp.office365.com', 'smtp.gmail.com', 'smtp.mailhost.example']) assert.match(connectFailure(part, host), /nothing was saved/)
  const form = read('../app/app/settings/email/smtp-form.tsx')
  assert.match(form, /connectFailure\(/)
  assert.match(form, /Outlook and Microsoft 365/)
})

test('#2122 the real TLS connection signs in to a trusted server, and sends nothing to one whose certificate does not verify', () => {
  const dir = mkdtempSync(join(tmpdir(), 'imap-tls-2122-'))
  try {
    const cert = (name: string, host: string) => {
      const files = { cert: join(dir, `${name}.pem`), key: join(dir, `${name}.key`) }
      execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, '-keyout', files.key, '-out', files.cert], { stdio: 'ignore' })
      return files
    }
    const run = (f: { cert: string; key: string }, trusted: boolean) => JSON.parse(execFileSync(process.execPath,
      ['--experimental-strip-types', '--no-warnings', fileURLToPath(new URL('./helpers/imap-tls-2122-runtime.mts', import.meta.url)), f.cert, f.key],
      { encoding: 'utf8', timeout: 30_000, env: { ...process.env, NODE_EXTRA_CA_CERTS: trusted ? f.cert : '' } }).trim().split('\n').at(-1)!)
    const good = cert('good', 'imap.mailhost.example')
    assert.deepEqual(run(good, true), { result: { ok: true, box: { uidValidity: 7, uidNext: 4 } }, commands: ['LOGIN "pat@acme.example" "abcd"', 'EXAMINE INBOX', 'LOGOUT'] })
    assert.deepEqual(run(good, false), { result: { ok: false, failure: 'unreachable' }, commands: [] }, 'an untrusted certificate')
    assert.deepEqual(run(cert('other', 'imap.other.example'), true), { result: { ok: false, failure: 'unreachable' }, commands: [] }, 'a trusted certificate for another name')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#2122 the Outreach page says whether replies in the own mailbox are read, from its real state', async () => {
  const { raw, db } = await workspace({ imap: true })
  assert.equal(await ownMailboxReading(db, 'A'), 'on')
  raw.exec("UPDATE mailbox_connections SET imap_state = 'sign_in'")
  assert.equal(await ownMailboxReading(db, 'A'), 'failing')
  raw.exec('DELETE FROM mail_read_consent')
  assert.equal(await ownMailboxReading(db, 'A'), 'off')
  assert.equal(await ownMailboxReading((await workspace({ imap: false })).db, 'A'), 'off')
  assert.match(read('../app/api/outreach/settings/route.ts'), /own_mailbox_reading: await ownMailboxReading\(/)
  const page = read('../app/app/outreach/send-readiness.tsx')
  assert.match(page, /ownReading\(s\.own_mailbox_reading\)/)
  assert.doesNotMatch(page, /does not read them yet/)
})

test('#2122 emails sent before the sending address was recorded get it only where it is certain', () => {
  const raw = new Database(':memory:')
  migrateScan(raw); migrateOutreach(raw); migrateSmtpMailboxes(raw)
  raw.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT OR IGNORE INTO users (id) VALUES ('A')")
  raw.exec('ALTER TABLE outreach_messages DROP COLUMN sent_from') // a store from before
  raw.prepare("INSERT INTO gmail_accounts (tenant_id, email, refresh_ct, status, read_granted, connected_at) VALUES ('A', 'pat@gmail.example', 'ct', 'active', 0, ?)").run(NOW)
  raw.prepare("INSERT INTO mailbox_connections (id, tenant_id, provider, smtp_username, created_at, updated_at) VALUES ('c', 'A', 'smtp', 'pat@acme.example', ?, ?)").run(new Date(NOW * 1000).toISOString(), new Date(NOW * 1000).toISOString())
  const add = (id: string, at: number, gmail: string | null, smtp: string | null) => raw.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, gmail_id, smtp_message_id) VALUES (?, 'A', ?, 'x@lead.example', 'A question', 'A first email, long enough to store.', 'sent', ?, ?, ?)").run(id, id, at, gmail, smtp)
  add('gmail', NOW + 1, 'g1', null); add('gmail-before', NOW - 1, 'g2', null); add('smtp', NOW + 1, null, 'dazl.x@acme.example'); add('smtp-before', NOW - 1, null, 'dazl.y@acme.example'); add('neither', NOW + 1, null, null)
  migrateOutreach(raw)
  const from = () => Object.fromEntries((raw.prepare('SELECT id, sent_from FROM outreach_messages').all() as { id: string; sent_from: string | null }[]).map(x => [x.id, x.sent_from]))
  const want = { gmail: 'pat@gmail.example', 'gmail-before': null, smtp: 'pat@acme.example', 'smtp-before': null, neither: null }
  assert.deepEqual(from(), want)
  raw.exec('UPDATE gmail_accounts SET connected_at = 0')
  migrateOutreach(raw) // filled in once, when the column is added, and never again
  assert.deepEqual(from(), want)
})
