// #2122: replies and delivery notices for a mailbox connected with an app password are read over IMAP and handed to the
// same inbound handling as Gmail replies (lib/outreach/replies.ts). Everything here runs against an in-process IMAP
// server on an injected wire: no socket is opened and no DNS is asked.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateAutopilot } from '../lib/outreach/autopilot.ts'
import { migrateLedger } from '../lib/outreach/ledger.ts'
import { migrateReplies, acceptReadConsent, revokeReadConsent } from '../lib/outreach/replies.ts'
import { migrateSequences, createSequence, approveSequence, resumeSequences, runSequences, enrollColdSequence, acceptAutoSequencePolicy, sequenceStatusByLead, AUTO_SEQUENCE_POLICY } from '../lib/outreach/sequences.ts'
import { migrateSchedulerRuns } from '../lib/ops/scheduler-runs.ts'
import { schedulerReadiness } from '../lib/outreach/scheduler-readiness.ts'
import { replyReadAuthority, replySafetyStale } from '../lib/outreach/store.ts'
import { imapProblemLine } from '../lib/email/imap-state-copy.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { disconnectSmtpMailbox, imapMailboxStatus, migrateSmtpMailboxes, removeImapSettings, saveSmtpMailbox } from '../lib/email/smtp-store.ts'
import { readingState, repliesObserved, replyReadingOn } from '../lib/outreach/reply-reading.ts'
import { approve, isSuppressed, saveSettings, sendMessage, type Deps } from '../lib/outreach/service.ts'
import { imapReadTenants } from '../lib/outreach/mailbox.ts'
import { completeOAuth, startOAuth, GMAIL_READ_SCOPE } from '../lib/gmail/oauth.ts'
import { imapEndpoint, imapTlsOptions, openImap, verifyImapMailbox, ImapError, type ImapDial } from '../lib/email/imap-client.ts'
import { mimeTree } from '../lib/email/mime-tree.ts'
import { syncImapReplies, syncMailboxReplies, type ImapSyncDeps } from '../lib/email/imap-monitor.ts'
import { messageText } from '../lib/outreach/reply-text.ts'
import type { SendingTransport } from '../lib/email/smtp-connect.ts'

const NOW = 1_800_000_000, DAY = 86400
const master = randomBytes(32)
const PASSWORD = 'app password "quoted" \\ 1'
const MAILBOX = { host: 'smtp.mailhost.example', port: 465, username: 'pat@acme.example', password: PASSWORD, imap: { host: 'imap.mailhost.example', port: 993 } }
const ADDRESS = '100 Example Road, Suite 2, Exampletown EX 00000'
const lookup = async () => [{ address: '8.8.8.8', family: 4 }]

function setup() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db); migrateSequences(db)
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT OR IGNORE INTO users (id) VALUES ('A'), ('B')")
  migrateSmtpMailboxes(db)
  return db
}
const connect = (db: Database.Database, tenant = 'A', mailbox: typeof MAILBOX | Omit<typeof MAILBOX, 'imap'> = MAILBOX) => saveSmtpMailbox(sqliteDb(db), tenant, mailbox, master)

// One first email, approved and sent over the workspace's own mailbox through the real send path (a stub relay).
async function sendOne(db: Database.Database, tenant = 'A', email = 'lead@leadco.example', over: Partial<Deps> = {}) {
  saveSettings(db, tenant, { sender_name: 'Pat Smith', postal_address: ADDRESS })
  const job = createJob(db, tenant, { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?)')
    .run(lead, job, 'Acme', email, 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, lead)
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(mid, tenant, lead, email, 'A quick question', 'This is a draft message for review, about your roofing crew.')
  const smtp: Deps['smtp'] = { lookup, connect: (): SendingTransport => ({ sendMail: async m => ({ accepted: [m.envelope.to], messageId: '<relay@relay>' }), close: () => {} }) }
  approve(db, tenant, mid, true)
  await sendMessage(db, tenant, mid, { master, now: NOW, baseUrl: 'https://app.test', smtp, ...over })
  const sent = db.prepare('SELECT status, smtp_message_id FROM outreach_messages WHERE id = ?').get(mid) as { status: string; smtp_message_id: string }
  assert.equal(sent.status, 'sent')
  return { lead, mid, messageId: sent.smtp_message_id, email }
}

// ---------- the in-process IMAP server ----------
interface Mail { uid: number; at: number; raw: string }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const internalDate = (at: number) => { const d = new Date(at * 1000); const p = (n: number) => String(n).padStart(2, '0'); return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000` }
const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n')

// answer: what a misbehaving server says instead, for the commands it chooses to answer itself
interface Server { uidValidity: number; mail: Mail[]; password?: string; silent?: string; omitUidNext?: boolean; onCommand?: (line: string) => void; answer?: (cmd: string, tag: string) => string | undefined; user?: string;
  /** bytes per read (default 23) */ chunk?: number; /** messages the server sends whole, ignoring the size asked for */ whole?: number[] }
function imapServer(s: Server) {
  const commands: string[] = []
  const endpoints: { host: string; port: number; servername: string }[] = []
  let closes = 0
  const dial: ImapDial = async endpoint => {
    endpoints.push(endpoint)
    let deliver: (chunk: Buffer) => void = () => {}
    // Bytes arrive in small pieces, as they may from a real socket: a response and its literal are never one read.
    const send = (text: string) => { const bytes = Buffer.from(text, 'utf8'); const n = s.chunk ?? 23; for (let i = 0; i < bytes.length; i += n) { const piece = bytes.subarray(i, i + n); setImmediate(() => deliver(piece)) } }
    const handle = (line: string) => {
      commands.push(line.replace(/\r\n$/, ''))
      s.onCommand?.(line)
      const m = /^(\S+) ([\s\S]*)\r\n$/.exec(line)
      if (!m) return
      const [, tag, cmd] = m
      if (s.silent && cmd.startsWith(s.silent)) return // the server stops answering
      const own = s.answer?.(cmd, tag)
      if (own !== undefined) return send(own)
      const ok = (text = 'done') => send(`${tag} OK ${text}\r\n`)
      const sorted = [...s.mail].sort((a, b) => a.uid - b.uid)
      const seq = (mail: Mail) => sorted.indexOf(mail) + 1
      const login = /^LOGIN "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/.exec(cmd)
      if (login) {
        const un = (v: string) => v.replace(/\\(.)/g, '$1')
        // A real server's refusal can echo what it was sent: nothing of it may reach a log, a result or the store.
        return un(login[1]) === (s.user ?? MAILBOX.username) && un(login[2]) === (s.password ?? PASSWORD) ? ok('LOGIN completed') : send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials for ${login[1]} ${login[2]}\r\n`)
      }
      if (cmd === 'EXAMINE INBOX') {
        const next = sorted.length ? sorted[sorted.length - 1].uid + 1 : 1
        return send(`* ${sorted.length} EXISTS\r\n* OK [UIDVALIDITY ${s.uidValidity}] UIDs valid\r\n${s.omitUidNext ? '' : `* OK [UIDNEXT ${next}] Predicted next UID\r\n`}${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
      }
      const after = /^UID SEARCH UID (\d+):\*$/.exec(cmd)
      if (after) {
        const hits = sorted.filter(x => x.uid >= Number(after[1]))
        // RFC 3501: n:* always includes the last message, even when its UID is below n
        const uids = hits.length ? hits.map(x => x.uid) : sorted.slice(-1).map(x => x.uid)
        return send(`* SEARCH${uids.map(u => ` ${u}`).join('')}\r\n${tag} OK SEARCH completed\r\n`)
      }
      if (cmd === 'UID SEARCH UID *') return send(`* SEARCH${sorted.slice(-1).map(x => ` ${x.uid}`).join('')}\r\n${tag} OK SEARCH completed\r\n`)
      const since = /^UID SEARCH SINCE (\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(cmd)
      if (since) {
        const day = Date.UTC(Number(since[3]), MONTHS.indexOf(since[2]), Number(since[1])) / 1000
        return send(`* SEARCH${sorted.filter(x => x.at >= day).map(x => ` ${x.uid}`).join('')}\r\n${tag} OK SEARCH completed\r\n`)
      }
      const fetch = /^UID FETCH ([\d,]+) \((.*)\)$/.exec(cmd)
      if (fetch) {
        const wanted = new Set(fetch[1].split(',').map(Number))
        let out = ''
        for (const mail of sorted.filter(x => wanted.has(x.uid))) {
          const raw = crlf(mail.raw)
          const fields = /BODY\.PEEK\[HEADER\.FIELDS \(([^)]*)\)\]/.exec(fetch[2])
          if (fields) {
            const names = fields[1].toLowerCase().split(' ')
            const all = raw.split('\r\n\r\n')[0].split(/\r\n(?![ \t])/).filter(l => names.includes(l.split(':')[0].toLowerCase())).join('\r\n') + '\r\n\r\n'
            const cut = /\]<0\.(\d+)>/.exec(fetch[2])
            const head = cut ? Buffer.from(all, 'utf8').subarray(0, Number(cut[1])).toString('latin1') : all
            out += `* ${seq(mail)} FETCH (UID ${mail.uid} INTERNALDATE "${internalDate(mail.at)}" RFC822.SIZE ${Buffer.byteLength(raw)} BODY[HEADER.FIELDS (${fields[1]})]${cut ? '<0>' : ''} {${Buffer.byteLength(head, 'latin1')}}\r\n${head})\r\n`
          } else {
            const part = /BODY\.PEEK\[\]<0\.(\d+)>/.exec(fetch[2])
            if (!part) return send(`${tag} BAD only read-only fetches are served\r\n`)
            const bytes = Buffer.from(raw, 'utf8').subarray(0, s.whole?.includes(mail.uid) ? undefined : Number(part[1]))
            // the body first and the UID after it: a server may answer the items in any order
            out += `* ${seq(mail)} FETCH (BODY[]<0> {${bytes.length}}\r\n${bytes.toString('utf8')} FLAGS (\\Recent) UID ${mail.uid} INTERNALDATE "${internalDate(mail.at)}")\r\n`
          }
        }
        return send(`${out}${tag} OK FETCH completed\r\n`)
      }
      if (cmd === 'LOGOUT') return send(`* BYE logging out\r\n${tag} OK LOGOUT completed\r\n`)
      send(`${tag} BAD not served\r\n`)
    }
    return {
      write: handle,
      onData: cb => { deliver = cb; send('* OK IMAP4rev1 ready\r\n') },
      onEnd: () => {},
      close: () => { closes++ },
    }
  }
  return { dial, commands, endpoints, closes: () => closes }
}
const deps = (server: ReturnType<typeof imapServer>, over: ImapSyncDeps = {}): ImapSyncDeps => ({ master, now: NOW + 3600, lookup, dial: server.dial, resolveMxFor: async () => [], ...over })

// ---------- messages, in the shapes real mailboxes deliver ----------
// A person's reply from a webmail client: plain and HTML alternatives, the earlier email quoted under an "On … wrote:" line.
const reply = (o: { from?: string; refs: string; text: string; id?: string; subject?: string; extra?: string }) => `Return-Path: <${o.from ?? 'lead@leadco.example'}>
Received: from mail-ed1-f41.mailhost.example by mx.mailhost.example with ESMTPS id a1b2c3
${o.extra ?? ''}MIME-Version: 1.0
References: ${o.refs}
In-Reply-To: ${o.refs.split(' ').pop()}
From: Dana Lee <${o.from ?? 'lead@leadco.example'}>
Date: Fri, 15 Jan 2027 08:11:02 -0500
Message-ID: <${o.id ?? 'CAF=reply1'}@mail.leadco.example>
Subject: ${o.subject ?? 'Re: A quick question'}
To: Pat Smith <pat@acme.example>
Content-Type: multipart/alternative; boundary="000000000000a1b2c3061f"

--000000000000a1b2c3061f
Content-Type: text/plain; charset="UTF-8"

${o.text}

On Fri, Jan 15, 2027 at 8:02 AM Pat Smith <pat@acme.example> wrote:

> This is a draft message for review, about your roofing crew.
>

--000000000000a1b2c3061f
Content-Type: text/html; charset="UTF-8"
Content-Transfer-Encoding: quoted-printable

<div dir=3D"ltr">${o.text}</div><br><div class=3D"gmail_quote"><div dir=3D"=
ltr" class=3D"gmail_attr">On Fri, Jan 15, 2027 at 8:02=E2=80=AFAM Pat Smith=
 &lt;pat@acme.example&gt; wrote:<br></div><blockquote class=3D"gmail_quote"=
>This is a draft message for review, about your roofing crew.</blockquote></div>

--000000000000a1b2c3061f--
`
// A delivery-status notice as a mail system returns it: human text, the per-recipient status block, the returned headers.
const bounce = (o: { original: string; recipient: string; status?: string; action?: string }) => `Return-Path: <>
Received: by mx.mailhost.example with SMTP id q9csor1234567
From: Mail Delivery Subsystem <mailer-daemon@mailhost.example>
To: pat@acme.example
Auto-Submitted: auto-replied
Subject: Delivery Status Notification (Failure)
References: ${o.original}
In-Reply-To: ${o.original}
Message-ID: <665f1a2b.050a0220.1b2c3.0041.NOTIFY-${o.recipient.split('@')[0]}@mx.mailhost.example>
Date: Fri, 15 Jan 2027 05:02:10 -0800 (PST)
Content-Type: multipart/report; boundary="000000000000d4e5f6061f"; report-type=delivery-status

--000000000000d4e5f6061f
Content-Type: text/plain; charset="UTF-8"

** Address not found **

Your message wasn't delivered to ${o.recipient} because the address couldn't be found, or is unable to receive mail.

The response from the remote server was:
550 5.1.1 The email account that you tried to reach does not exist.

--000000000000d4e5f6061f
Content-Type: message/delivery-status

Reporting-MTA: dns; mailhost.example
Arrival-Date: Fri, 15 Jan 2027 05:02:09 -0800 (PST)
X-Original-Message-ID: ${o.original}

Final-Recipient: rfc822; ${o.recipient}
Action: ${o.action ?? 'failed'}
Status: ${o.status ?? '5.1.1'}
Remote-MTA: dns; mx.leadco.example
Diagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach does not exist.

--000000000000d4e5f6061f
Content-Type: message/rfc822

From: Pat Smith <pat@acme.example>
To: ${o.recipient}
Subject: A quick question
Message-ID: ${o.original}
MIME-Version: 1.0
Content-Type: text/plain; charset="UTF-8"

This is a draft message for review, about your roofing crew.

--000000000000d4e5f6061f--
`
const inbound = (db: Database.Database, tenant = 'A') => db.prepare('SELECT gmail_id, thread_id, lead_id, from_email, excerpt, classification, outreach_message_id FROM inbound_messages WHERE tenant_id = ? ORDER BY received_at, gmail_id').all(tenant) as { gmail_id: string; thread_id: string; lead_id: string | null; from_email: string; excerpt: string; classification: string; outreach_message_id: string | null }[]
const cursor = (db: Database.Database, tenant = 'A') => db.prepare("SELECT imap_uidvalidity AS v, imap_last_uid AS uid, imap_state AS state, imap_read_at AS read_at FROM mailbox_connections WHERE tenant_id = ? AND provider = 'smtp'").get(tenant) as { v: number | null; uid: number | null; state: string | null; read_at: number | null }

// ---------- the wire ----------
test('IMAP connects only over verified TLS on port 993, pinned to a public address', async () => {
  assert.deepEqual(await imapEndpoint('IMAP.Mailhost.example', 993, lookup), { host: '8.8.8.8', port: 993, servername: 'imap.mailhost.example' })
  await assert.rejects(imapEndpoint('imap.mailhost.example', 143, lookup), ImapError) // no plaintext or STARTTLS port
  await assert.rejects(imapEndpoint('imap.mailhost.example/x', 993, lookup), ImapError)
  await assert.rejects(imapEndpoint('10.0.0.5', 993, lookup), ImapError)
  await assert.rejects(imapEndpoint('imap.mailhost.example', 993, async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]), ImapError)
  // the certificate is checked against the name the person entered, never skipped
  const tls = imapTlsOptions({ host: '8.8.8.8', port: 993, servername: 'imap.mailhost.example' })
  assert.equal(tls.rejectUnauthorized, true)
  assert.equal(tls.servername, 'imap.mailhost.example')
  assert.equal(tls.host, '8.8.8.8')
})

test('the IMAP session is read-only: EXAMINE and BODY.PEEK only, a quoted sign-in, then LOGOUT', async () => {
  const server = imapServer({ uidValidity: 7, mail: [{ uid: 4, at: NOW, raw: reply({ refs: '<dazl.abc@acme.example>', text: 'Hello' }) }] })
  const session = await openImap({ host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }, { lookup, dial: server.dial })
  assert.deepEqual(await session.examineInbox(), { uidValidity: 7, uidNext: 5 })
  assert.deepEqual(await session.searchUids({ afterUid: 0 }), [4])
  const [head] = await session.fetchHeaders([4], 4096)
  assert.equal(head.truncated, false)
  assert.ok(server.commands.some(c => c.endsWith('BODY.PEEK[HEADER.FIELDS (FROM IN-REPLY-TO REFERENCES)]<0.4096>)')))
  assert.equal(head.uid, 4)
  assert.equal(head.internalDate, NOW)
  assert.match(head.headers.toString('utf8'), /^References: <dazl\.abc@acme\.example>\r\nIn-Reply-To: /)
  const [full] = await session.fetchBodies([4], 100_000)
  assert.equal(full.uid, 4)
  assert.equal(full.internalDate, NOW)
  assert.equal(messageText(mimeTree(full.raw)).text, 'Hello')
  await session.logout()
  assert.equal(server.closes(), 1)
  assert.deepEqual(server.endpoints, [{ host: '8.8.8.8', port: 993, servername: 'imap.mailhost.example' }])
  const verbs = server.commands.map(c => c.split(' ').slice(1).join(' ').replace(/^LOGIN .*/, 'LOGIN'))
  assert.deepEqual(verbs.map(v => v.split(' (')[0]), ['LOGIN', 'EXAMINE INBOX', 'UID SEARCH UID 1:*', 'UID FETCH 4', 'UID FETCH 4', 'LOGOUT'])
  // nothing that could change the mailbox is ever sent
  for (const c of server.commands) assert.doesNotMatch(c, /\b(SELECT|STORE|EXPUNGE|COPY|MOVE|APPEND|DELETE|CREATE|RENAME|CLOSE)\b|BODY\[|RFC822(?!\.SIZE)/, c)
})

test('a server without UIDNEXT, a refused sign-in and a server that stops answering all end the session with a fixed reason', async () => {
  const quiet = imapServer({ uidValidity: 7, mail: [{ uid: 9, at: NOW, raw: 'Subject: x\n\ny\n' }], omitUidNext: true })
  const s = await openImap({ host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }, { lookup, dial: quiet.dial })
  assert.deepEqual(await s.examineInbox(), { uidValidity: 7, uidNext: 10 })
  await s.logout()

  const refused = imapServer({ uidValidity: 7, mail: [], password: 'something else' })
  await assert.rejects(openImap({ host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }, { lookup, dial: refused.dial }),
    (e: unknown) => e instanceof ImapError && e.failure === 'sign_in' && !e.message.includes('app password') && !String(e.stack).includes('app password'))
  assert.equal(refused.closes(), 1)
  await assert.rejects(verifyImapMailbox({ host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }, { lookup, dial: refused.dial }), /Could not verify/)

  const stalled = imapServer({ uidValidity: 7, mail: [], silent: 'EXAMINE' })
  const t = await openImap({ host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }, { lookup, dial: stalled.dial, limits: { idleMs: 40 } })
  await assert.rejects(t.examineInbox(), (e: unknown) => e instanceof ImapError && e.failure === 'timeout')
  assert.equal(stalled.closes(), 1)
  // the whole session has a deadline of its own, whatever each read takes
  const slow = imapServer({ uidValidity: 7, mail: [] })
  const u = await openImap({ host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }, { lookup, dial: slow.dial, limits: { totalMs: 150 } })
  await new Promise(r => setTimeout(r, 200))
  await assert.rejects(u.examineInbox(), (e: unknown) => e instanceof ImapError && e.failure === 'timeout')
  // an answer larger than the session's byte limit is refused, not buffered
  const big = imapServer({ uidValidity: 7, mail: [{ uid: 1, at: NOW, raw: `Subject: x\n\n${'y'.repeat(5000)}\n` }] })
  const v = await openImap({ host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }, { lookup, dial: big.dial, limits: { maxBytes: 2000 } })
  await assert.rejects(v.fetchBodies([1], 100_000), (e: unknown) => e instanceof ImapError && e.failure === 'protocol')
})

test('a server that sends oversized or malformed answers is refused with a fixed reason and nothing is buffered past the limits', async () => {
  const mailbox = { host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }
  const mail = [{ uid: 1, at: NOW, raw: 'Subject: x\n\ny\n' }]
  const refused = async (answer: Server['answer'], limits: Record<string, number>, act: (s: Awaited<ReturnType<typeof openImap>>) => Promise<unknown>, failure = 'protocol') => {
    const server = imapServer({ uidValidity: 7, mail, answer })
    const session = await openImap(mailbox, { lookup, dial: server.dial, limits })
    await assert.rejects(act(session), (e: unknown) => e instanceof ImapError && e.failure === failure)
    assert.equal(server.closes(), 1) // the connection is dropped at once
    await assert.rejects(session.examineInbox(), ImapError) // and the session cannot be used again
  }
  // a literal announced larger than the limit is refused on its size alone: the server never has to send a byte of it
  await refused((cmd, tag) => cmd.startsWith('UID FETCH') ? `* 1 FETCH (UID 1 BODY[]<0> {999999999}\r\n` : cmd.startsWith('LOGOUT') ? `${tag} OK\r\n` : undefined, {}, s => s.fetchBodies([1], 1000))
  await refused(cmd => cmd.startsWith('UID FETCH') ? '* 1 FETCH (UID 1 BODY[]<0> {5000}\r\n' : undefined, { maxLiteral: 4096 }, s => s.fetchBodies([1], 1000))
  // a response line that never ends, and one that ends past the limit
  await refused(cmd => cmd.startsWith('UID SEARCH') ? `* SEARCH ${'1 '.repeat(3000)}` : undefined, { maxLine: 2000 }, s => s.searchUids({ afterUid: 0 }))
  await refused((cmd, tag) => cmd.startsWith('UID SEARCH') ? `* SEARCH ${'1 '.repeat(3000)}\r\n${tag} OK\r\n` : undefined, { maxLine: 2000 }, s => s.searchUids({ afterUid: 0 }))
  // an answer under another tag, a continuation request this client never asks for, and a refusal
  await refused(cmd => cmd.startsWith('EXAMINE') ? 'ZZ9 OK forged completion\r\n' : undefined, {}, s => s.examineInbox())
  await refused(cmd => cmd.startsWith('EXAMINE') ? '+ go ahead\r\n' : undefined, {}, s => s.examineInbox())
  await refused((cmd, tag) => cmd.startsWith('EXAMINE') ? `${tag} NO no such mailbox\r\n` : undefined, {}, s => s.examineInbox())
  await refused((cmd, tag) => cmd.startsWith('EXAMINE') ? `* 1 EXISTS\r\n${tag} OK no uidvalidity given\r\n` : undefined, {}, s => s.examineInbox())
  await refused(cmd => cmd.startsWith('EXAMINE') ? '* BYE going away\r\n' : undefined, {}, s => s.examineInbox(), 'unreachable')

  // garbage inside an otherwise complete answer is skipped, never trusted: a message nobody asked for, a UID inside a
  // message's own bytes and an unparseable FETCH yield nothing. A search answer that is not a list of numbers ends the read.
  const odd = imapServer({ uidValidity: 7, mail, answer: (cmd, tag) => cmd.startsWith('UID FETCH')
    ? `* 9 FETCH (UID 77 BODY[]<0> {4}\r\nevil)\r\n* 1 FETCH (BODY[]<0> {9}\r\nUID 1 abc)\r\n* 1 FETCH (UID 1 BODY[]<0> "unterminated\r\n* 2 FETCH garbage\r\n${tag} OK\r\n`
    : cmd.startsWith('UID SEARCH') ? `* SEARCH 4 abc -1 99999999999 0 5\r\n* SEARCH x\r\n${tag} OK\r\n` : undefined })
  const session = await openImap(mailbox, { lookup, dial: odd.dial })
  assert.deepEqual(await session.fetchBodies([1], 1000), [])
  await assert.rejects(session.searchUids({ afterUid: 0 }), (e: unknown) => e instanceof ImapError && e.failure === 'protocol')

  // a greeting that is not a plain OK (a session nobody signed in to, or a refusal) is never used
  for (const greeting of ['* PREAUTH already in\r\n', '* BYE busy\r\n', 'garbage\r\n']) {
    const dial: ImapDial = async () => ({ write: () => { throw new Error('nothing may be sent') }, onData: cb => { setImmediate(() => cb(Buffer.from(greeting))) }, onEnd: () => {}, close: () => {} })
    await assert.rejects(openImap(mailbox, { lookup, dial }), ImapError)
  }
})

test('the sign-in cannot inject a command: quotes and backslashes are escaped, anything a quoted string cannot carry is refused before connecting', async () => {
  const tricky = 'pat"x\\@acme.example'
  const server = imapServer({ uidValidity: 7, mail: [], user: tricky })
  const session = await openImap({ host: MAILBOX.imap.host, port: 993, username: tricky, password: PASSWORD }, { lookup, dial: server.dial })
  await session.logout()
  // one LOGIN command, one line: the whole sign-in stayed inside its two quoted strings
  assert.equal(server.commands.filter(c => / LOGIN /.test(c)).length, 1)
  assert.deepEqual(server.commands.map(c => c.split(' ')[1]), ['LOGIN', 'LOGOUT'])
  let dials = 0
  const counting: ImapDial = (e, t) => { dials++; return server.dial(e, t) }
  for (const bad of ['pat@acme.example\r\nA9 DELETE INBOX', 'pat@acme.example\nx', 'p\u0000t', 'päß', '', 'x'.repeat(2000)]) {
    await assert.rejects(openImap({ host: MAILBOX.imap.host, port: 993, username: bad, password: PASSWORD }, { lookup, dial: counting }), (e: unknown) => e instanceof ImapError && e.failure === 'sign_in')
    await assert.rejects(openImap({ host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: bad }, { lookup, dial: counting }), (e: unknown) => e instanceof ImapError && e.failure === 'sign_in' && (!bad || !e.message.includes(bad)))
  }
  assert.equal(dials, 0)
  // no option anywhere turns certificate checking off
  for (const file of ['../lib/email/imap-client.ts', '../lib/email/imap-monitor.ts']) assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /rejectUnauthorized:\s*false|checkServerIdentity|NODE_TLS_REJECT_UNAUTHORIZED/)
})

// ---------- reading replies ----------
test('#2122 a reply that names the sent Message-ID stops the sequence, an opt-out suppresses, and nothing is read twice', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db), b = await sendOne(db, 'A', 'other@leadco.example')
  db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES ('seq-a', 'A', ?, ?, ?, 'active')").run(a.lead, a.mid, a.email)
  const server = imapServer({ uidValidity: 11, mail: [
    { uid: 21, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Thanks, tell me more about this.' }) },
    { uid: 22, at: NOW + 90, raw: reply({ refs: `<${b.messageId}>`, text: 'Please remove me from your list.', from: 'other@leadco.example', id: 'CAF=reply2' }) },
    // same subject, same sender as a lead we wrote to, but it names no message of ours: never matched
    { uid: 23, at: NOW + 95, raw: reply({ refs: '<unrelated@mail.leadco.example>', text: 'Unsubscribe me', id: 'CAF=other' }) },
  ] })
  const r = await syncImapReplies(db, 'A', deps(server))
  assert.equal(r.error, undefined)
  assert.deepEqual({ replies: r.replies, optOuts: r.optOuts, consents: r.consents }, { replies: 2, optOuts: 1, consents: 1 })
  const rows = inbound(db)
  assert.deepEqual(rows.map(x => [x.classification, x.from_email, x.outreach_message_id, x.thread_id, x.excerpt]), [
    ['positive', 'lead@leadco.example', a.mid, a.messageId, 'Thanks, tell me more about this.'],
    ['opt_out', 'other@leadco.example', b.mid, b.messageId, 'Please remove me from your list.'],
  ])
  assert.ok(rows.every(x => x.gmail_id.startsWith('imap:')))
  assert.deepEqual(db.prepare("SELECT status, stop_reason FROM sequences WHERE id = 'seq-a'").get(), { status: 'replied', stop_reason: 'reply' })
  assert.equal(isSuppressed(db, 'A', 'other@leadco.example'), true)
  assert.equal(isSuppressed(db, 'A', 'lead@leadco.example'), false)
  // the unrelated message's body was never downloaded: only the two that name our sends were fetched in full
  assert.deepEqual(server.commands.filter(c => c.includes('BODY.PEEK[]')).map(c => c.split(' ')[3]), ['21', '22']) // one message at a time
  assert.deepEqual(cursor(db), { v: 11, uid: 23, state: 'ok', read_at: NOW + 3600 })

  // the next pass asks only for what is newer than the cursor and records nothing again
  const again = await syncImapReplies(db, 'A', deps(server, { now: NOW + 7200 }))
  assert.deepEqual({ replies: again.replies, optOuts: again.optOuts, threads: again.threads, error: again.error }, { replies: 0, optOuts: 0, threads: 0, error: undefined })
  assert.ok(server.commands.some(c => c.endsWith('UID SEARCH UID 24:*')))
  assert.equal(inbound(db).length, 2)
  assert.equal(cursor(db).read_at, NOW + 7200)
})

test('#2122 a positive reply from another address is held for review, and a reply naming another tenant\'s send is not stored', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db)
  await connect(db, 'B')
  const foreign = await sendOne(db, 'B', 'b-lead@leadco.example')
  const server = imapServer({ uidValidity: 11, mail: [
    { uid: 1, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Interested, send me details.', from: 'colleague@leadco.example' }) },
    { uid: 2, at: NOW + 70, raw: reply({ refs: `<${foreign.messageId}>`, text: 'Interested, send me details.', from: 'b-lead@leadco.example', id: 'CAF=b' }) },
    // our own copy of a message in the thread is not a reply
    { uid: 3, at: NOW + 80, raw: reply({ refs: `<${a.messageId}>`, text: 'Following up.', from: 'pat@acme.example', id: 'CAF=own' }) },
  ] })
  const r = await syncImapReplies(db, 'A', deps(server))
  assert.equal(r.error, undefined)
  assert.deepEqual(inbound(db).map(x => [x.classification, x.from_email, x.outreach_message_id]), [['uncertain', 'colleague@leadco.example', a.mid]])
  assert.deepEqual(inbound(db, 'B'), [])
  assert.equal(r.consents, 0)
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM consent_ledger WHERE tenant_id = 'A' AND revoked_at IS NULL").get() as { n: number }).n, 0)
})

test('#2122 a delivery notice that names the send is kept for review, never an automatic suppression; one that names nothing keeps no content', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db)
  const server = imapServer({ uidValidity: 3, mail: [
    { uid: 5, at: NOW + 30, raw: bounce({ original: `<${a.messageId}>`, recipient: a.email }) },
    { uid: 6, at: NOW + 40, raw: bounce({ original: '<not-ours@elsewhere.example>', recipient: 'someone@elsewhere.example' }) },
    { uid: 7, at: NOW + 50, raw: bounce({ original: `<${a.messageId}>`, recipient: a.email, status: '4.2.2', action: 'delayed' }).replace('NOTIFY-lead', 'NOTIFY-soft') },
  ] })
  const r = await syncImapReplies(db, 'A', deps(server))
  assert.equal(r.error, undefined)
  assert.deepEqual({ bounces: r.bounces, reviews: r.reviews }, { bounces: 0, reviews: 1 })
  assert.deepEqual(inbound(db).map(x => [x.classification, x.outreach_message_id, x.from_email, x.excerpt]), [
    ['bounce_review', a.mid, 'mailer-daemon@mailhost.example', 'dsn status 5.1.1'],
    ['bounce_unmatched', null, '', ''],
    ['soft_bounce', a.mid, 'mailer-daemon@mailhost.example', 'dsn status 4.2.2'],
  ])
  assert.equal(isSuppressed(db, 'A', a.email), false)
})

test('#2122 each pass reads a bounded number of messages and later passes finish the rest', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const sends = [await sendOne(db, 'A', 'l1@leadco.example'), await sendOne(db, 'A', 'l2@leadco.example'), await sendOne(db, 'A', 'l3@leadco.example')]
  const mail: Mail[] = []
  for (let i = 0; i < 9; i++) mail.push({ uid: 100 + i, at: NOW + 60 + i, raw: i % 3 === 0
    ? reply({ refs: `<${sends[i / 3].messageId}>`, text: 'Thanks for the note.', from: sends[i / 3].email, id: `CAF=r${i}` })
    : reply({ refs: `<newsletter-${i}@lists.example>`, text: 'Weekly digest', from: 'news@lists.example', id: `CAF=n${i}` }) })
  const server = imapServer({ uidValidity: 5, mail })
  const limits = { maxScan: 4, maxBodies: 1 }
  const first = await syncImapReplies(db, 'A', deps(server, { limits }))
  // four headers scanned (uids 100..103), two of them replies, one body allowed: the cursor stops before the unread reply
  assert.deepEqual({ replies: first.replies, remaining: first.remaining, error: first.error }, { replies: 1, remaining: 6, error: undefined })
  assert.equal(cursor(db).uid, 102)
  assert.equal(first.freshAsOf, NOW + 62)
  const second = await syncImapReplies(db, 'A', deps(server, { limits }))
  assert.deepEqual({ replies: second.replies, remaining: second.remaining }, { replies: 1, remaining: 3 })
  assert.equal(cursor(db).uid, 105)
  const third = await syncImapReplies(db, 'A', deps(server, { limits }))
  assert.deepEqual({ replies: third.replies, remaining: third.remaining, freshAsOf: third.freshAsOf }, { replies: 1, remaining: undefined, freshAsOf: undefined })
  assert.equal(cursor(db).uid, 108)
  assert.equal(inbound(db).length, 3)
  for (const c of server.commands.filter(x => x.includes('UID FETCH'))) assert.ok(c.split(' ')[3].split(',').length <= 4, c)
})

test('#2122 a changed UIDVALIDITY starts a new cursor and re-reads recent mail without recording any reply again', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db), b = await sendOne(db, 'A', 'second@leadco.example')
  const first = { uid: 40, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Not interested, thanks.' }) }
  const server = imapServer({ uidValidity: 100, mail: [first] })
  const r1 = await syncImapReplies(db, 'A', deps(server))
  assert.deepEqual({ replies: r1.replies, optOuts: r1.optOuts }, { replies: 1, optOuts: 1 })
  assert.deepEqual([cursor(db).v, cursor(db).uid], [100, 40])

  // the provider rebuilt the mailbox: every message has a new UID under a new UIDVALIDITY, and one new reply arrived
  const rebuilt = imapServer({ uidValidity: 200, mail: [
    { ...first, uid: 3 },
    { uid: 4, at: NOW + 3000, raw: reply({ refs: `<${b.messageId}>`, text: 'Thanks, got it.', from: 'second@leadco.example', id: 'CAF=new' }) },
    // far older than the window: not listed after a reset
    { uid: 1, at: NOW - 60 * DAY, raw: reply({ refs: `<${b.messageId}>`, text: 'Unsubscribe', from: 'second@leadco.example', id: 'CAF=old' }) },
  ] })
  const r2 = await syncImapReplies(db, 'A', deps(rebuilt, { now: NOW + 7200 }))
  assert.equal(r2.error, undefined)
  assert.deepEqual({ replies: r2.replies, optOuts: r2.optOuts }, { replies: 1, optOuts: 0 }) // only the new one
  assert.deepEqual([cursor(db).v, cursor(db).uid, cursor(db).state], [200, 4, 'ok'])
  assert.equal(inbound(db).length, 2)
  assert.ok(rebuilt.commands.some(c => / UID SEARCH SINCE \d{1,2}-[A-Z][a-z]{2}-\d{4}$/.test(c)))
  assert.equal(isSuppressed(db, 'A', 'second@leadco.example'), false)
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM autopilot_audit WHERE tenant_id = 'A' AND action = 'imap_mailbox_reset'").get() as { n: number }).n, 1)
})

test('#2122 a failed read is a visible mailbox state with a fixed reason, and the cursor does not move', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db)
  const mail = [{ uid: 8, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Thanks' }) }]
  const refused = imapServer({ uidValidity: 9, mail, password: 'changed at the provider' })
  const r = await syncImapReplies(db, 'A', deps(refused))
  assert.equal(r.error, 'imap_sign_in_failed')
  assert.deepEqual(cursor(db), { v: null, uid: null, state: 'sign_in', read_at: null })
  assert.deepEqual(await imapMailboxStatus(sqliteDb(db), 'A'), { host: 'imap.mailhost.example', port: 993, state: 'sign_in', state_at: NOW + 3600, read_at: null })
  // nothing the server echoed, and no part of the sign-in, was stored anywhere
  const dump = JSON.stringify([db.prepare('SELECT * FROM autopilot_audit').all(), db.prepare("SELECT imap_state FROM mailbox_connections").all(), r])
  assert.doesNotMatch(dump, /app password|AUTHENTICATIONFAILED|Invalid credentials/)
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM autopilot_audit WHERE tenant_id = 'A' AND action = 'sync_error'").get() as { n: number }).n, 1)

  const stalled = imapServer({ uidValidity: 9, mail, silent: 'UID FETCH' })
  const t = await syncImapReplies(db, 'A', deps(stalled, { limits: { idleMs: 40 } }))
  assert.equal(t.error, 'imap_unavailable')
  assert.equal(cursor(db).state, 'timeout')
  assert.equal(cursor(db).uid, null)
  assert.equal(stalled.closes(), 1)

  const unreachable = await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail }), { lookup: async () => [{ address: '10.1.2.3', family: 4 }] }))
  assert.equal(unreachable.error, 'imap_unavailable')
  assert.equal(cursor(db).state, 'unreachable')

  // the provider is back: the same mail is read once, and the state clears
  const ok = await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail })))
  assert.equal(ok.replies, 1)
  assert.deepEqual([cursor(db).uid, cursor(db).state], [8, 'ok'])
})

test('#2122 nothing is read without the read consent, without incoming-mail settings, or for a mailbox replaced during the read', async () => {
  const db = setup()
  const a = await (async () => { await connect(db); return sendOne(db) })()
  const mail = [{ uid: 8, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Please stop emailing me' }) }]
  const server = imapServer({ uidValidity: 9, mail })
  // no consent: no connection is opened
  assert.equal((await syncImapReplies(db, 'A', deps(server))).error, 'reading_not_enabled')
  assert.deepEqual(imapReadTenants(db), [])
  acceptReadConsent(db, 'A')
  assert.deepEqual(imapReadTenants(db), ['A'])
  // another workspace's consent reads nothing of this mailbox, and a mailbox saved without an incoming server is not read
  acceptReadConsent(db, 'B')
  await connect(db, 'B', { host: MAILBOX.host, port: MAILBOX.port, username: MAILBOX.username, password: PASSWORD })
  assert.equal((await syncImapReplies(db, 'B', deps(server))).error, 'reading_not_enabled')
  assert.deepEqual(imapReadTenants(db), ['A'])
  assert.equal(server.endpoints.length, 0)

  // consent withdrawn while the server is answering: nothing read is stored and the cursor stays
  const racing = imapServer({ uidValidity: 9, mail, onCommand: line => { if (line.includes('UID FETCH')) revokeReadConsent(db, 'A') } })
  assert.equal((await syncImapReplies(db, 'A', deps(racing))).error, 'reading_not_enabled')
  assert.deepEqual(inbound(db), [])
  assert.equal(cursor(db).uid, null)
  assert.equal(racing.closes(), 1)

  // the mailbox reconnected (a new connection id) while the server is answering: the old read writes nothing
  acceptReadConsent(db, 'A')
  let replaced = false
  const swapped = imapServer({ uidValidity: 9, mail, onCommand: line => { if (line.includes('BODY.PEEK[]') && !replaced) { replaced = true; void connect(db) } } })
  const r = await syncImapReplies(db, 'A', deps(swapped))
  assert.equal(r.error, 'reading_not_enabled')
  assert.deepEqual(inbound(db), [])
  assert.deepEqual(cursor(db), { v: null, uid: null, state: null, read_at: null })
  assert.equal(isSuppressed(db, 'A', a.email), false)
})

test('#2122 the scheduled tick and the manual check read through the one entry that serves Gmail and IMAP', async () => {
  const db = setup()
  // a workspace with no incoming-mail settings takes the Gmail path exactly as before
  acceptReadConsent(db, 'A')
  assert.equal((await syncMailboxReplies(db, 'A', {})).error, 'reading_not_enabled')
  await connect(db)
  const a = await sendOne(db)
  const server = imapServer({ uidValidity: 9, mail: [{ uid: 8, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Thanks' }) }] })
  const r = await syncMailboxReplies(db, 'A', deps(server))
  assert.deepEqual({ replies: r.replies, error: r.error }, { replies: 1, error: undefined })
  // the pages that say whether replies are read, and as whom, now count this mailbox; another tenant's state is its own
  assert.equal(await replyReadingOn(sqliteDb(db), 'A'), true)
  assert.deepEqual(await readingState(sqliteDb(db), 'A'), { consent_accepted: true, read_granted: true, account: 'pat@acme.example', reading_problem: null, reading_notice: null })
  assert.equal(await replyReadingOn(sqliteDb(db), 'B'), false)
  assert.deepEqual(await readingState(sqliteDb(db), 'B'), { consent_accepted: false, read_granted: false, account: null, reading_problem: null, reading_notice: null })
  revokeReadConsent(db, 'A')
  assert.equal(await replyReadingOn(sqliteDb(db), 'A'), false)
  assert.equal((await syncMailboxReplies(db, 'A', deps(server))).error, 'reading_not_enabled')
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
  assert.match(read('../app/api/outreach/inbox/route.ts'), /\.\.\.reading,/)
  const tick = read('../app/api/internal/tick/route.ts')
  assert.match(tick, /imapReadTenants\(db\)/)
  assert.match(tick, /classifySync\(await syncMailboxReplies\(db, tenantId\)\)/)
  assert.doesNotMatch(tick, /await syncReplies\(/)
  assert.match(read('../app/api/outreach/replies/route.ts'), /await syncMailboxReplies\(db, user\.tenantId\)/)
})

test('#2122 through the entry the tick calls: a lead\'s reply read over IMAP stops their sequence, and a failed read is said in the Inbox', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  // two sequences in flight, each with its first email sent from the mailbox; only one lead answers. (Put in flight
  // directly; approval over IMAP reading has its own test below.)
  const add = async (email: string) => {
    const sent = await sendOne(db, 'A', email), seq = randomBytes(8).toString('hex')
    db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES (?, 'A', ?, ?, ?, 'active')").run(seq, sent.lead, sent.mid, sent.email)
    return { seq, messageId: sent.messageId }
  }
  const answered = await add('lead@leadco.example'), silent = await add('quiet@leadco.example')
  const status = (id: string) => db.prepare('SELECT status, stop_reason FROM sequences WHERE id = ?').get(id) as { status: string; stop_reason: string | null }
  assert.equal(status(answered.seq).status, 'active')
  const server = imapServer({ uidValidity: 9, mail: [{ uid: 8, at: NOW + 60, raw: reply({ refs: `<${answered.messageId}>`, text: 'Can you call me next week?' }) }] })
  const r = await syncMailboxReplies(db, 'A', deps(server))
  assert.deepEqual({ replies: r.replies, error: r.error }, { replies: 1, error: undefined })
  assert.deepEqual(status(answered.seq), { status: 'replied', stop_reason: 'reply' })
  assert.equal(status(silent.seq).status, 'active', 'the lead who did not answer keeps their sequence')

  // the mailbox then refuses the app password: the tick records a failed reply check (it sends nothing for this
  // workspace on that), and the Inbox says so in a sentence with what to do
  const failed = await syncMailboxReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [], password: 'changed' })))
  assert.equal(failed.error, 'imap_sign_in_failed')
  const { classifySync } = await import('../lib/ops/scheduler-runs.ts')
  assert.equal(classifySync(failed).outcome, 'failure')
  const state = await readingState(sqliteDb(db), 'A')
  assert.equal(state.reading_problem, imapProblemLine('sign_in'))
  assert.match(state.reading_problem ?? '', /refused the app password.*follow-ups.*on hold.*Settings/i)
  assert.doesNotMatch(state.reading_problem ?? '', /sign_in|imap_/)
  assert.equal(imapProblemLine('ok'), null)
  assert.equal(imapProblemLine(null), null)
  assert.match(imapProblemLine('timeout') ?? '', /could not read.*on hold/i)
  // reading works again: the sentence goes
  await syncMailboxReplies(db, 'A', deps(server))
  assert.equal((await readingState(sqliteDb(db), 'A')).reading_problem, null)
})

test('#2122 an empty mailbox that was renumbered is noted once, not on every pass', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db)
  await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 100, mail: [{ uid: 40, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Thanks' }) }] })))
  const empty = imapServer({ uidValidity: 200, mail: [] })
  const resets = () => (db.prepare("SELECT COUNT(*) AS n FROM autopilot_audit WHERE tenant_id = 'A' AND action = 'imap_mailbox_reset'").get() as { n: number }).n
  for (let i = 1; i <= 3; i++) assert.equal((await syncImapReplies(db, 'A', deps(empty, { now: NOW + 3600 * (i + 1) }))).error, undefined)
  assert.equal(resets(), 1)
  assert.deepEqual([cursor(db).v, cursor(db).uid, cursor(db).state], [200, 0, 'ok'])
  // mail that arrives afterwards is read from the start of the renumbered mailbox
  empty.commands.length = 0
  const later = imapServer({ uidValidity: 200, mail: [{ uid: 1, at: NOW + 20000, raw: reply({ refs: `<${a.messageId}>`, text: 'Please unsubscribe me', id: 'CAF=later' }) }] })
  const r = await syncImapReplies(db, 'A', deps(later, { now: NOW + 30000 }))
  assert.equal(r.optOuts, 1)
  assert.ok(later.commands.some(c => c.endsWith('UID SEARCH UID 1:*')))
  // a failed first read still stores no position: the next one starts from the bounded window, never from message one
  const db2 = setup()
  await connect(db2)
  acceptReadConsent(db2, 'A')
  await syncImapReplies(db2, 'A', deps(imapServer({ uidValidity: 5, mail: [], silent: 'UID SEARCH' }), { limits: { idleMs: 40 } }))
  assert.deepEqual([cursor(db2).v, cursor(db2).uid, cursor(db2).state], [null, null, 'timeout'])
})

test('#2122 reading replies over IMAP is read authority like Gmail reading: sending can be resumed, a failing or stale mailbox holds exactly as stale Gmail reading does, and a sequence needs that mailbox read', async () => {
  const db = setup()
  migrateSchedulerRuns(db)
  await connect(db)
  const a = await sendOne(db)
  // a draft for a second lead, with its sequence
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?)').run(lead, job, 'Acme', 'next@leadco.example', 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, lead)
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?, ?)').run(mid, 'A', lead, 'next@leadco.example', 'A quick question', 'This is a draft message for review, about your roofing crew.')
  const seq = createSequence(db, 'A', mid)
  const approving = () => { try { approveSequence(db, 'A', seq, () => {}, NOW); return 'approved' } catch (e) { return (e as Error).message } }
  const resuming = () => { try { resumeSequences(db, 'A'); return 'resumed' } catch (e) { return (e as Error).message } }
  const synced = (at: number | null) => db.prepare("INSERT INTO scheduler_progress (tenant_id, kind, last_attempt_at, last_success_at, last_outcome, consecutive_failures) VALUES ('A', 'reply_sync', ?, ?, 'success', 0) ON CONFLICT (tenant_id, kind) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at").run(at ?? NOW, at) && db.prepare("UPDATE mailbox_connections SET imap_read_at = ? WHERE tenant_id = 'A'").run(at)
  const state = (v: string | null) => db.prepare("UPDATE mailbox_connections SET imap_state = ? WHERE tenant_id = 'A'").run(v)

  // no consent recorded: no authority, whatever the mailbox
  assert.equal(replyReadAuthority(db, 'A'), false)
  assert.equal(approving(), 'mailbox_reading_off')
  assert.equal(resuming(), 'reading_not_enabled')
  assert.equal(replySafetyStale(db, 'A', a.email, NOW + 100), true)

  // consent and a mailbox that reads: authority. Nothing has been read yet, so a follow-up to someone already written to waits
  acceptReadConsent(db, 'A')
  assert.equal(replyReadAuthority(db, 'A'), true)
  assert.equal(resuming(), 'resumed')
  assert.equal(approving(), 'approved') // #1708: its steps go out from this mailbox
  assert.equal(replySafetyStale(db, 'A', a.email, NOW + 100), true)
  // a successful read inside the same two-hour window Gmail reading uses: fresh; outside it: stale
  synced(NOW)
  assert.equal(replySafetyStale(db, 'A', a.email, NOW + 100), false)
  assert.equal(replySafetyStale(db, 'A', a.email, NOW + 2 * 3600 + 1), true)
  assert.equal(replySafetyStale(db, 'A', 'never-written@leadco.example', NOW + 9 * 3600), false) // no history: nothing to be stale

  // the mailbox starts failing: no authority, so nothing is approved or resumed and follow-ups hold, even inside the window
  for (const failing of ['sign_in', 'timeout', 'unreachable', 'protocol', 'failed']) {
    state(failing)
    assert.equal(replyReadAuthority(db, 'A'), false, failing)
    assert.equal(resuming(), 'reading_not_enabled', failing)
    assert.equal(replySafetyStale(db, 'A', a.email, NOW + 100), true, failing)
  }
  state('ok')
  assert.equal(resuming(), 'resumed')
  assert.equal(replySafetyStale(db, 'A', a.email, NOW + 100), false)
  // another tenant's mailbox and consent give this one nothing
  assert.equal(replyReadAuthority(db, 'B'), false)
  await connect(db, 'B')
  assert.equal(replyReadAuthority(db, 'B'), false)
  db.prepare("DELETE FROM mail_read_consent WHERE tenant_id = 'A'").run()
  acceptReadConsent(db, 'B')
  assert.deepEqual([replyReadAuthority(db, 'A'), replyReadAuthority(db, 'B')], [false, true])
})

// ---------- a mailbox someone else can fill ----------
const daemonFlood = (n: number) => `From: Mail Delivery Subsystem <mailer-daemon@flood.example>\nSubject: Undelivered\nMessage-ID: <flood-${n}@flood.example>\n\n${'x'.repeat(300 * 1024)}\n`
const longRefs = (n: number) => `From: someone@flood.example\nMessage-ID: <refs-${n}@flood.example>\nReferences: ${Array.from({ length: 600 }, (_, k) => `<${'r'.repeat(30)}-${n}-${k}@flood.example>`).join('\n ')}\nSubject: hello\n\nhi\n`

test('#2122 a mailbox flooded with large notices and long reference lines is read a part at a time: every pass moves on, and it finishes', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db)
  const mail: Mail[] = []
  // what an outsider can put in anyone's inbox: 25 large messages that look like delivery notices and 200 with
  // ~30 KB of folded References, then the one real reply behind them
  for (let i = 0; i < 225; i++) mail.push({ uid: i + 1, at: NOW + 60 + i, raw: i % 9 === 0 ? daemonFlood(i) : longRefs(i) })
  assert.ok(Buffer.byteLength(longRefs(1)) > 28_000)
  mail.push({ uid: 300, at: NOW + 900, raw: reply({ refs: `<${a.messageId}>`, text: 'Can you call me next week?' }) })
  const server = imapServer({ uidValidity: 3, mail, chunk: 16 * 1024 })
  let last = 0, passes = 0, replies = 0
  for (;;) {
    const r = await syncImapReplies(db, 'A', deps(server, { now: NOW + 3600 + passes }))
    passes++
    assert.equal(r.error, undefined, `pass ${passes}`)
    assert.ok((cursor(db).uid ?? 0) > last, `pass ${passes} moved on from ${last}`)
    assert.equal(cursor(db).state, 'ok')
    last = cursor(db).uid ?? 0
    replies += r.replies
    if (!r.remaining) break
    assert.ok(passes < 8, 'finishes in a few passes')
  }
  assert.ok(passes >= 2, 'more than one pass was needed')
  assert.equal(replies, 1)
  assert.equal(last, 300)
  assert.deepEqual(inbound(db).filter(x => x.classification !== 'bounce_unmatched').map(x => x.from_email), ['lead@leadco.example'])
  // header lines are asked for a few messages at a time and capped; a message is downloaded alone and capped
  for (const c of server.commands.filter(x => x.includes('UID FETCH'))) {
    assert.ok(c.split(' ')[3].split(',').length <= (c.includes('BODY.PEEK[]') ? 1 : 20), c.slice(0, 80))
    assert.match(c, /<0\.(65536|262144)>\)$/)
  }

  // even with a budget far smaller than one message, a pass handles one item and the mailbox is still finished
  const db2 = setup()
  await connect(db2)
  acceptReadConsent(db2, 'A')
  const small = imapServer({ uidValidity: 3, mail: mail.slice(0, 3).concat(mail.slice(-1)), chunk: 16 * 1024 })
  const seen: number[] = []
  for (let i = 0; i < 6; i++) {
    const r = await syncImapReplies(db2, 'A', deps(small, { now: NOW + 3600 + i, limits: { passBytes: 1000 } }))
    assert.equal(r.error, undefined)
    seen.push(cursor(db2).uid ?? 0)
    if (!r.remaining) break
  }
  assert.deepEqual(seen, [1, 2, 3, 300])
})

test('#2122 one message too large to read is noted and passed over, and the reply after it is read', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db)
  // the server ignores the size asked for and sends 1.5 MB for a message that names our send
  const huge = reply({ refs: `<${a.messageId}>`, text: 'z'.repeat(1500 * 1024), id: 'CAF=huge' })
  const mail: Mail[] = [
    { uid: 5, at: NOW + 60, raw: huge },
    { uid: 6, at: NOW + 70, raw: reply({ refs: `<${a.messageId}>`, text: 'Can you call me next week?' }) },
  ]
  const server = imapServer({ uidValidity: 3, mail, whole: [5], chunk: 16 * 1024 })
  const first = await syncImapReplies(db, 'A', deps(server))
  assert.deepEqual({ error: first.error, reviews: first.reviews, replies: first.replies, remaining: first.remaining }, { error: undefined, reviews: 1, replies: 0, remaining: 1 })
  assert.deepEqual([cursor(db).uid, cursor(db).state], [5, 'ok'])
  const second = await syncImapReplies(db, 'A', deps(server, { now: NOW + 7200 }))
  assert.deepEqual({ error: second.error, replies: second.replies, remaining: second.remaining }, { error: undefined, replies: 1, remaining: undefined })
  assert.equal(cursor(db).uid, 6)
  const notes = db.prepare("SELECT detail FROM autopilot_audit WHERE tenant_id = 'A' AND action = 'imap_message_unreadable'").all() as { detail: string }[]
  assert.equal(notes.length, 1)
  assert.doesNotMatch(notes[0].detail, /zzz|leadco/) // nothing of the message is kept
  assert.equal(inbound(db).length, 1)
  // the person is told in the Inbox, in words, for a week
  const told = (await readingState(sqliteDb(db), 'A', NOW + 7200)).reading_notice
  assert.match(told ?? '', /^One message in your mailbox .*too large for dazl to read.*Open your mailbox to check it/)
  assert.doesNotMatch(told ?? '', /imap|unreadable/i)
  assert.equal((await readingState(sqliteDb(db), 'A', NOW + 3600 + 8 * 86400)).reading_notice, null)
  assert.equal((await readingState(sqliteDb(db), 'B', NOW + 7200)).reading_notice, null) // another workspace is told nothing

  // header lines sent whole and over the limit, on the first message of the pass: same outcome
  const db2 = setup()
  await connect(db2)
  acceptReadConsent(db2, 'A')
  const b = await sendOne(db2)
  const tall = imapServer({ uidValidity: 3, mail: [{ uid: 1, at: NOW + 60, raw: 'From: x@flood.example\n\nhi\n' }, { uid: 2, at: NOW + 70, raw: reply({ refs: `<${b.messageId}>`, text: 'Can you call me next week?' }) }],
    answer: (cmd, tag) => /^UID FETCH 1 .*HEADER/.test(cmd) ? `* 1 FETCH (UID 1 BODY[HEADER.FIELDS (FROM IN-REPLY-TO REFERENCES)]<0> {5000000}\r\n` : cmd === 'LOGOUT' ? `${tag} OK\r\n` : undefined })
  assert.equal((await syncImapReplies(db2, 'A', deps(tall))).error, undefined)
  assert.equal(cursor(db2).uid, 1)
  assert.equal((await syncImapReplies(db2, 'A', deps(tall, { now: NOW + 7200 }))).replies, 1)
})

test('#2122 a server that stalls part-way through a pass keeps what was already handled', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db), b = await sendOne(db, 'A', 'other@leadco.example')
  const mail: Mail[] = [
    { uid: 1, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Can you call me next week?' }) },
    { uid: 2, at: NOW + 70, raw: reply({ refs: `<${b.messageId}>`, text: 'Please remove me from your list.', from: 'other@leadco.example', id: 'CAF=two' }) },
  ]
  const stalled = imapServer({ uidValidity: 3, mail, silent: 'UID FETCH 2 (UID INTERNALDATE BODY.PEEK[]' })
  const first = await syncImapReplies(db, 'A', deps(stalled, { limits: { idleMs: 40 } }))
  assert.deepEqual({ error: first.error, replies: first.replies }, { error: 'imap_unavailable', replies: 1 })
  assert.deepEqual([cursor(db).v, cursor(db).uid, cursor(db).state], [3, 1, 'timeout'])
  const second = await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 3, mail }), { now: NOW + 7200 }))
  assert.deepEqual({ error: second.error, replies: second.replies, optOuts: second.optOuts }, { error: undefined, replies: 1, optOuts: 1 })
  assert.equal(inbound(db).length, 2)
})

test('the name lookup for the incoming server has a time limit of its own, when reading and when saving settings', async () => {
  const never: typeof lookup = () => new Promise(() => {})
  const server = imapServer({ uidValidity: 3, mail: [] })
  const box = { host: MAILBOX.imap.host, port: 993, username: MAILBOX.username, password: PASSWORD }
  const t0 = Date.now()
  await assert.rejects(openImap(box, { lookup: never, dial: server.dial, limits: { connectMs: 50 } }), (e: unknown) => e instanceof ImapError && e.failure === 'timeout')
  await assert.rejects(verifyImapMailbox(box, { lookup: never, dial: server.dial, limits: { connectMs: 50 } }), /Could not verify/)
  assert.ok(Date.now() - t0 < 2000)
  assert.equal(server.commands.length, 0)
})

test('#2122 a stop request from an address we did not write to stops mail to the address written to, and records nothing for or against the sender', async () => {
  const db = setup()
  await connect(db)
  acceptReadConsent(db, 'A')
  const a = await sendOne(db), b = await sendOne(db, 'A', 'other@leadco.example'), c = await sendOne(db, 'A', 'third@leadco.example')
  db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES ('seq-a', 'A', ?, ?, ?, 'active')").run(a.lead, a.mid, a.email)
  const reason = (email: string) => (db.prepare("SELECT reason FROM suppressions WHERE tenant_id = 'A' AND email = ?").get(email) as { reason: string } | undefined)?.reason
  const server = imapServer({ uidValidity: 3, mail: [
    // someone who learned the Message-ID writes as a third party
    { uid: 1, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Please unsubscribe me.', from: 'victim@elsewhere.example', id: 'CAF=forged' }) },
    // a colleague on the recipient's domain: taken as the recipient's organisation, as before
    { uid: 2, at: NOW + 70, raw: reply({ refs: `<${b.messageId}>`, text: 'Please unsubscribe me.', from: 'colleague@leadco.example', id: 'CAF=colleague' }) },
    // interest from a stranger is never credited
    { uid: 3, at: NOW + 80, raw: reply({ refs: `<${c.messageId}>`, text: 'Interested, send me details.', from: 'stranger@elsewhere.example', id: 'CAF=stranger' }) },
  ] })
  const r = await syncImapReplies(db, 'A', deps(server))
  assert.deepEqual({ error: r.error, replies: r.replies, optOuts: r.optOuts, reviews: r.reviews, consents: r.consents }, { error: undefined, replies: 3, optOuts: 1, reviews: 2, consents: 0 })
  // fail safe: nothing more goes to the address written to, but as a local stop, not as that person's unsubscribe
  assert.equal(reason('lead@leadco.example'), 'manual')
  assert.equal(reason('victim@elsewhere.example'), undefined)
  assert.equal((db.prepare("SELECT status FROM sequences WHERE id = 'seq-a'").get() as { status: string }).status, 'replied')
  assert.equal(reason('other@leadco.example'), 'unsubscribe')
  assert.equal(reason('colleague@leadco.example'), 'unsubscribe')
  assert.equal(reason('third@leadco.example'), undefined)
  assert.equal(reason('stranger@elsewhere.example'), undefined)
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM consent_ledger WHERE tenant_id = 'A' AND revoked_at IS NULL").get() as { n: number }).n, 0)
  const held = db.prepare("SELECT detail FROM autopilot_audit WHERE tenant_id = 'A' AND action = 'reply_blocked_for_review'").all() as { detail: string }[]
  assert.equal(held.length, 2)
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM autopilot_audit WHERE tenant_id = 'A' AND action = 'reply_opt_out'").get() as { n: number }).n, 1)
  // the Message-ID an outsider would have to guess carries 96 random bits
  assert.match(a.messageId, /^dazl\.[a-f0-9]{24}@acme\.example$/)
})

// ---------- the message tree ----------
test('a raw message becomes the tree the reply and notice readers already use', () => {
  const tree = mimeTree(Buffer.from(crlf(`From: =?UTF-8?B?RGFuYSBMw6k=?= <lead@leadco.example>
Subject: =?UTF-8?Q?Automatische_Antwort=3A_Urlaub?=
Content-Type: multipart/mixed;
 boundary="b1"

--b1
Content-Type: text/plain; charset=iso-8859-1
Content-Transfer-Encoding: base64

${Buffer.from('Ich bin im Büro zurück am Montag.', 'latin1').toString('base64')}
--b1
Content-Type: application/pdf; name="plan.pdf"
Content-Disposition: attachment; filename="plan.pdf"
Content-Transfer-Encoding: base64

JVBERi0xLjQK
--b1--
`)))
  assert.equal(tree.mimeType, 'multipart/mixed')
  assert.equal(tree.headers?.find(h => h.name === 'Subject')?.value, 'Automatische Antwort: Urlaub')
  assert.equal(tree.parts?.length, 2)
  assert.equal(tree.parts?.[1].filename, 'plan.pdf')
  assert.deepEqual(messageText(tree), { text: 'Ich bin im Büro zurück am Montag.', status: 'ok', source: 'plain' })
  // a message cut off mid-part (only the first bytes are ever fetched) still yields the text that arrived
  const cut = mimeTree(Buffer.from(crlf('Content-Type: multipart/alternative; boundary="x"\n\n--x\nContent-Type: text/plain\n\nStop emailing me pl')))
  assert.equal(messageText(cut).text, 'Stop emailing me pl')
  // nesting deeper than the readers follow is dropped, not recursed into
  let deep = 'Content-Type: text/plain\n\nbottom\n'
  for (let i = 0; i < 40; i++) deep = `Content-Type: multipart/mixed; boundary="d${i}"\n\n--d${i}\n${deep}\n--d${i}--\n`
  const depth = (p: ReturnType<typeof mimeTree>): number => 1 + Math.max(0, ...(p.parts ?? []).map(depth))
  assert.ok(depth(mimeTree(Buffer.from(crlf(deep)))) <= 13)
})

// ---------- which mailbox sent it, and is that one read ----------
// A Google connection made through the real OAuth code (a stubbed token endpoint), and a first email sent through it.
const oauthEnv = { GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', PUBLIC_BASE_URL: 'https://app.test' }
async function connectGmail(db: Database.Database, o: { read: boolean; email?: string }) {
  const state = new URL(startOAuth(db, 'A', { env: oauthEnv, now: NOW })).searchParams.get('state')!
  const answer = { refresh_token: 'test-token', access_token: 'test-access', expires_in: 3600, scope: `https://www.googleapis.com/auth/gmail.send${o.read ? ` ${GMAIL_READ_SCOPE}` : ''}`, id_token: `x.${Buffer.from(JSON.stringify({ email: o.email ?? MAILBOX.username, email_verified: true })).toString('base64url')}.y` }
  await completeOAuth(db, 'A', 'c', state, { env: oauthEnv, master, now: NOW, fetchImpl: (async () => new Response(JSON.stringify(answer))) as typeof fetch })
}
let gmailIds = 0
async function sendByGmail(db: Database.Database, email?: string) {
  const job = { env: oauthEnv, fetchImpl: (async () => new Response(JSON.stringify({ access_token: 'test-access', expires_in: 3600 }))) as typeof fetch, sendFn: (async () => ({ id: `g${++gmailIds}`, threadId: `t${gmailIds}` })) as Deps['sendFn'] }
  return sendOne(db, 'A', email, job)
}
const readOk = (db: Database.Database, at: number) => db.prepare("INSERT OR REPLACE INTO scheduler_progress (tenant_id, kind, last_attempt_at, last_success_at, last_outcome, consecutive_failures) VALUES ('A', 'reply_sync', ?, ?, 'success', 0)").run(at, at)
const secondEmail = async (db: Database.Database, first: { mid: string; email: string }) => {
  db.prepare('UPDATE outreach_messages SET sent_at = sent_at - 400 * 86400 WHERE id = ?').run(first.mid) // past every wait between two first emails
  try { await sendOne(db, 'A', first.email); return 'sent' } catch (e) { return (e as Error).message }
}

test('#2122 an opt-out to an email sent through Gmail is honoured when the same address is read with an app password', async () => {
  const db = setup(); migrateSchedulerRuns(db)
  await connectGmail(db, { read: false })
  acceptReadConsent(db, 'A')
  const a = await sendByGmail(db)
  db.prepare("DELETE FROM gmail_accounts WHERE tenant_id = 'A'").run() // Google disconnected, the same address connected with an app password
  await connect(db)
  const messageId = `<dazl.${a.mid}@acme.example>`
  const r = await syncMailboxReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [{ uid: 8, at: NOW + 60, raw: reply({ refs: messageId, text: 'Please unsubscribe me' }) }] })))
  assert.deepEqual({ error: r.error, optOuts: r.optOuts }, { error: undefined, optOuts: 1 })
  assert.equal(inbound(db)[0]?.outreach_message_id, a.mid)
  assert.equal(isSuppressed(db, 'A', a.email), true)
})

test('#2122 nobody is written to again while the mailbox that wrote to them is not read, whatever else is read', async () => {
  for (const gmailLeft of ['gone', 'send-only']) {
    const db = setup(); migrateSchedulerRuns(db)
    await connectGmail(db, { read: false, email: 'old@elsewhere.example' })
    acceptReadConsent(db, 'A')
    const a = await sendByGmail(db)
    if (gmailLeft === 'gone') db.prepare("DELETE FROM gmail_accounts WHERE tenant_id = 'A'").run()
    await connect(db)
    const r = await syncMailboxReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [] }), { now: NOW }))
    assert.equal(r.error, undefined)
    readOk(db, NOW)
    assert.equal(replySafetyStale(db, 'A', a.email, NOW + 60), true, gmailLeft)
    if (gmailLeft === 'gone') {
      assert.equal(await secondEmail(db, a), 'reply_sync_stale')
      // control: someone the mailbox being read wrote to is not held
      const b = await sendOne(db, 'A', 'other@leadco.example')
      assert.equal(replySafetyStale(db, 'A', b.email, NOW + 60), false)
    }
  }
})

test('#2122 a mailbox that has not been read in full since it was connected is not fresh because another one was', async () => {
  const db = setup(); migrateSchedulerRuns(db)
  await connect(db); acceptReadConsent(db, 'A')
  const a = await sendOne(db)
  readOk(db, NOW) // a reply check that succeeded without this mailbox
  assert.equal(replySafetyStale(db, 'A', a.email, NOW + 60), true)
  await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [] }), { now: NOW }))
  assert.equal(replySafetyStale(db, 'A', a.email, NOW + 60), false)
})

test('#2122 an opt-out that arrived during a three-week sign-in outage is read when the mailbox is connected again', async () => {
  const optOut = (a: { messageId: string }) => [{ uid: 8, at: NOW + 2 * DAY, raw: reply({ refs: `<${a.messageId}>`, text: 'Please unsubscribe me' }) }]
  const back = { now: NOW + 21 * DAY }
  // the same mailbox saved again; saved again after its incoming server was removed; disconnected and connected again
  for (const how of ['saved', 'incoming removed', 'disconnected']) {
    const db = setup(); await connect(db); acceptReadConsent(db, 'A')
    const a = await sendOne(db)
    await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [] })))
    const broken = await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: optOut(a), password: 'x' }), { now: NOW + 2 * DAY + 60 }))
    assert.equal(broken.error, 'imap_sign_in_failed')
    const id = (db.prepare("SELECT id FROM mailbox_connections WHERE tenant_id = 'A'").get() as { id: string }).id
    if (how === 'incoming removed') await removeImapSettings(sqliteDb(db), 'A', id)
    if (how === 'disconnected') await disconnectSmtpMailbox(sqliteDb(db), 'A', id)
    await connect(db)
    const r = await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: optOut(a) }), back))
    assert.deepEqual({ error: r.error, optOuts: r.optOuts, stopped: isSuppressed(db, 'A', a.email) }, { error: undefined, optOuts: 1, stopped: true }, how)
  }
  // the provider renumbered the mailbox during the outage: read from the last complete read, not from a week back
  const db = setup(); await connect(db); acceptReadConsent(db, 'A')
  const a = await sendOne(db)
  await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [] })))
  const r = await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 10, mail: optOut(a) }), back))
  assert.equal(r.optOuts, 1)
})

test('#2122 another address or another incoming server starts its own read position', async () => {
  const position = async (next: typeof MAILBOX) => {
    const db = setup(); await connect(db); acceptReadConsent(db, 'A')
    await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [{ uid: 8, at: NOW + 60, raw: reply({ refs: '<other@x.example>', text: 'hi' }) }] })))
    await connect(db, 'A', next)
    return cursor(db)
  }
  const fresh = { v: null, uid: null, state: null, read_at: null }
  assert.deepEqual(await position({ ...MAILBOX, username: 'sam@acme.example' }), fresh)
  assert.deepEqual(await position({ ...MAILBOX, imap: { host: 'imap2.mailhost.example', port: 993 } }), fresh)
  assert.deepEqual(await position({ ...MAILBOX, username: 'Pat@acme.example' }), { v: 9, uid: 8, state: null, read_at: NOW + 3600 })
})

test('#2122 a search answer that is missing or not understood fails the read and the position stays', async () => {
  for (const answer of ['* SEARCH 8 (MODSEQ 917162500)\r\n', '* ESEARCH (TAG "A3") UID ALL 8\r\n', '']) {
    const db = setup(); await connect(db); acceptReadConsent(db, 'A')
    const a = await sendOne(db)
    const mail = [{ uid: 8, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Please unsubscribe me' }) }]
    const r = await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail, answer: (c, t) => c.startsWith('UID SEARCH') ? `${answer}${t} OK done\r\n` : undefined })))
    assert.equal(r.error, 'imap_unavailable', JSON.stringify(answer))
    assert.deepEqual(cursor(db), { v: null, uid: null, state: 'protocol', read_at: null }, JSON.stringify(answer))
    assert.equal((await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail })))).optOuts, 1, 'the next good read still finds it')
  }
})

test('#2122 an answer cut into very many small pieces is refused early instead of being parsed again and again', async () => {
  const flood = Buffer.from(`* 1 FETCH (${'X {1}\r\na '.repeat(200_000)}`)
  let deliver: (chunk: Buffer) => void = () => {}, sentBytes = 0
  const dial: ImapDial = async () => ({
    write: line => {
      const tag = line.split(' ')[0]
      if (line.includes('LOGIN')) return void setImmediate(() => deliver(Buffer.from(`${tag} OK\r\n`)))
      if (!line.includes('EXAMINE')) return
      const next = () => { if (sentBytes >= flood.length) return; deliver(flood.subarray(sentBytes, sentBytes += 16384)); setImmediate(next) }
      setImmediate(next)
    },
    onData: cb => { deliver = cb; setImmediate(() => cb(Buffer.from('* OK ready\r\n'))) }, onEnd: () => {}, close: () => { sentBytes = Math.max(sentBytes, 0) + flood.length },
  })
  const session = await openImap({ ...MAILBOX.imap, username: MAILBOX.username, password: 'x' }, { lookup, dial, limits: { idleMs: 500 } })
  await assert.rejects(session.examineInbox(), (e: unknown) => e instanceof ImapError && e.failure === 'protocol')
  assert.ok(sentBytes - flood.length <= 64 * 1024, `refused after ${sentBytes - flood.length} bytes`)
})

test('#2122 a sequence is approved and resumed only when the mailbox it sends from is the one being read', async () => {
  const db = setup(); migrateSchedulerRuns(db)
  await connectGmail(db, { read: false, email: 'pat@gmailbox.example' })
  await connect(db); acceptReadConsent(db, 'A')
  saveSettings(db, 'A', { sender_name: 'Pat Smith', postal_address: ADDRESS })
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const id = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?)').run(id, job, 'Acme', 'next@leadco.example', 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, id)
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?, ?)').run(mid, 'A', id, 'next@leadco.example', 'A quick question', 'This is a draft message for review, about your roofing crew.')
  const seq = createSequence(db, 'A', mid)
  const tried = (f: () => void) => { try { f(); return 'ok' } catch (e) { return (e as Error).message } }
  assert.equal(tried(() => approveSequence(db, 'A', seq, m => approve(db, 'A', m, true), NOW)), 'reading_not_enabled')
  assert.equal(tried(() => resumeSequences(db, 'A')), 'reading_not_enabled')
  // control: Gmail itself is read
  db.prepare("UPDATE gmail_accounts SET read_granted = 1 WHERE tenant_id = 'A'").run()
  assert.equal(tried(() => resumeSequences(db, 'A')), 'ok')
  assert.equal(tried(() => approveSequence(db, 'A', seq, m => approve(db, 'A', m, true), NOW)), 'ok')
})

test('#2122 after the mailbox is replaced, the emails the old one sent are not counted as read', async () => {
  const db = setup(); await connect(db); acceptReadConsent(db, 'A')
  await sendOne(db)
  await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [] })))
  assert.equal(await repliesObserved(sqliteDb(db), 'A'), true, 'control: the mailbox that sent is read')
  await connect(db, 'A', { ...MAILBOX, username: 'sam@other.example' })
  await syncImapReplies(db, 'A', deps(imapServer({ uidValidity: 9, mail: [], user: 'sam@other.example' })))
  assert.equal(await repliesObserved(sqliteDb(db), 'A'), false)
})

test('#2122 one reply seen through Gmail and over IMAP is counted once, and Gmail failing to read leaves nothing unread', async () => {
  const db = setup(); migrateSchedulerRuns(db)
  await connectGmail(db, { read: true }); acceptReadConsent(db, 'A')
  const a = await sendByGmail(db)
  await connect(db)
  const messageId = `<dazl.${a.mid}@acme.example>`
  const text = 'Thanks, send me the details please'
  const server = () => imapServer({ uidValidity: 9, mail: [{ uid: 8, at: NOW + 60, raw: reply({ refs: messageId, text }) }] })
  const thread = (db.prepare('SELECT thread_id FROM outreach_messages WHERE id = ?').get(a.mid) as { thread_id: string }).thread_id
  const gmailMessage = { id: 'r1', threadId: thread, internalDate: String((NOW + 60) * 1000), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: a.email }, { name: 'In-Reply-To', value: messageId }], body: { data: Buffer.from(text).toString('base64url') } } }
  const api = (ok: boolean) => (async (url: string | URL | Request) => {
    const u = String(url)
    if (u.includes('oauth2')) return new Response(JSON.stringify({ access_token: 'test-access', expires_in: 3600 }))
    if (!ok) return new Response('{}', { status: 503 })
    return new Response(JSON.stringify(u.includes('/threads/') ? { messages: [gmailMessage] } : { messages: [] }))
  }) as typeof fetch
  const gmailDeps = (ok: boolean) => ({ env: oauthEnv, master, now: NOW + 3600, fetchImpl: api(ok) })
  // Gmail cannot be read in this pass: the IMAP read records the reply to the Gmail send instead of moving past it
  const first = await syncMailboxReplies(db, 'A', { ...deps(server()), gmail: gmailDeps(false) })
  assert.equal(first.error, 'reply_sync_failed')
  assert.deepEqual(inbound(db).map(x => [x.outreach_message_id, x.thread_id]), [[a.mid, thread]])
  // Gmail works again and shows the same reply: one row, one count
  const again = await syncMailboxReplies(db, 'A', { ...deps(server()), gmail: gmailDeps(true) })
  assert.deepEqual({ error: again.error, replies: again.replies }, { error: undefined, replies: 0 })
  assert.equal(inbound(db).length, 1)
})

// ---------- #1708: follow-up sequences from an app-password mailbox ----------
interface Sent { to: string; from: string; raw: string }
// A relay that keeps what it is given, or answers as told.
const relay = (out: Sent[], o: { fail?: unknown; onLookup?: () => void } = {}): NonNullable<Deps['smtp']> => ({
  lookup: async () => { o.onLookup?.(); return [{ address: '8.8.8.8', family: 4 }] },
  connect: (): SendingTransport => ({ sendMail: async m => { if (o.fail) throw o.fail; out.push({ to: m.envelope.to, from: m.envelope.from, raw: m.raw.toString('utf8') }); return { accepted: [m.envelope.to], messageId: '<relay@relay>' } }, close: () => {} }),
})
// The scheduled tick's leased handle refuses every db.pragma() as a write (lib/shared/lease.ts): a pass must not need one.
const noPragma = (db: Database.Database) => new Proxy(db, { get(t, p) {
  if (p === 'pragma') return () => { throw new Error('pragma on the leased handle') }
  const v = Reflect.get(t, p, t) as unknown
  return typeof v === 'function' ? v.bind(t) as unknown : v
} })
async function startedSequence(db: Database.Database) {
  migrateSchedulerRuns(db)
  await connect(db); acceptReadConsent(db, 'A')
  saveSettings(db, 'A', { sender_name: 'Pat Smith', postal_address: ADDRESS })
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const id = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex'), email = 'next@leadco.example'
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?)').run(id, job, 'Acme', email, 'Hiring roofers', 'https://acme.example/jobs', 'Acme is hiring roofers', 90)
  db.prepare("UPDATE leads SET human_confirmed_at = ?, human_confirmed_from = 'test_review' WHERE id = ?").run(NOW, id)
  db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?, ?)').run(mid, 'A', id, email, 'A quick question', 'This is a draft message for review, about your roofing crew.')
  const seq = createSequence(db, 'A', mid)
  approveSequence(db, 'A', seq, m => approve(db, 'A', m, true), NOW)
  const out: Sent[] = []
  assert.equal(await sendMessage(db, 'A', mid, { master, now: NOW, baseUrl: 'https://app.test', smtp: relay(out) }), 'sent')
  const run = (at: number, mail: Mail[] = [], o: { smtp?: Deps['smtp']; server?: Partial<Server> } = {}) => {
    readOk(db, at) // the tick records the reply check it has just made
    return runSequences(noPragma(db), 'A', 'Acme', { master, now: at, baseUrl: 'https://app.test', flags: { SEQUENCES_ENABLED: '1' }, smtp: o.smtp ?? relay(out), mail: deps(imapServer({ uidValidity: 9, mail, ...o.server }), { now: at }) })
  }
  const state = () => ({ ...(db.prepare('SELECT status, stop_reason FROM sequences WHERE id = ?').get(seq) as { status: string; stop_reason: string | null }), steps: (db.prepare('SELECT status FROM sequence_steps WHERE sequence_id = ? ORDER BY step').all(seq) as { status: string }[]).map(x => x.status).join(' ') })
  return { mid, seq, id, email, out, run, state, refs: `<dazl.${mid}@acme.example>` }
}

test('#1708 a sequence from an app-password mailbox sends its steps on time and in the same conversation', async () => {
  const db = setup()
  const s = await startedSequence(db)
  assert.equal(s.out.length, 1)
  assert.deepEqual(await s.run(NOW + 3 * DAY - 60), { started: 1, sent: 0, skipped: 0 })
  assert.deepEqual(await s.run(NOW + 3 * DAY), { started: 0, sent: 1, skipped: 0 })
  const step = s.out[1]
  assert.deepEqual([step.from, step.to], ['pat@acme.example', s.email])
  assert.match(step.raw, new RegExp(`^In-Reply-To: ${s.refs}\r$`, 'm'))
  assert.match(step.raw, new RegExp(`^Message-ID: <dazl\\.s2\\.${s.mid}@acme\\.example>\r$`, 'm'))
  assert.match(step.raw, /^List-Unsubscribe: /m)
  assert.deepEqual(await s.run(NOW + 3 * DAY + 300), { started: 0, sent: 0, skipped: 0 }, 'a step is sent once')
  assert.equal((await s.run(NOW + 7 * DAY)).sent, 1)
  assert.deepEqual(s.state(), { status: 'done', stop_reason: null, steps: 'sent sent sent' })
})

test('#1708 a reply read over IMAP stops the next step, whichever email it answers', async () => {
  for (const [text, optedOut] of [['Thanks, not sure yet', false], ['Please unsubscribe me', true]] as const) {
    const db = setup()
    const s = await startedSequence(db)
    const r = await s.run(NOW + 3 * DAY, [{ uid: 8, at: NOW + 2 * DAY, raw: reply({ from: s.email, refs: s.refs, text }) }])
    assert.equal(r.sent, 0, text)
    assert.notEqual(s.state().status, 'active')
    assert.equal(s.out.length, 1)
    assert.equal(isSuppressed(db, 'A', s.email), optedOut)
  }
  // an answer to the second email
  const db = setup()
  const s = await startedSequence(db)
  assert.equal((await s.run(NOW + 3 * DAY)).sent, 1)
  const answer = { uid: 9, at: NOW + 4 * DAY, raw: reply({ from: s.email, refs: `<dazl.s2.${s.mid}@acme.example>`, text: 'Can you call me next week?' }) }
  assert.equal((await s.run(NOW + 7 * DAY, [answer])).sent, 0)
  assert.equal(s.state().status, 'replied')
  assert.equal(inbound(db).length, 1)
  assert.equal(s.out.length, 2)
})

test('#1708 no step is sent while the mailbox cannot be read, is not read, or is another one', async () => {
  const due = NOW + 3 * DAY
  const held = async (change: (db: Database.Database) => unknown, server: Partial<Server> = {}) => {
    const db = setup(); const s = await startedSequence(db)
    await change(db)
    const r = await s.run(due, [], { server })
    assert.deepEqual([r.sent, s.out.length], [0, 1])
    assert.match(s.state().steps, /approved approved$/)
    return r.stopped
  }
  assert.equal(await held(() => {}, { password: 'changed' }), 'imap_sign_in_failed')
  assert.equal(await held(db => revokeReadConsent(db, 'A')), 'reading_not_enabled')
  assert.equal(await held(db => connect(db, 'A', { ...MAILBOX, username: 'sam@other.example' }), { user: 'sam@other.example' }), undefined)
  assert.equal(await held(db => connectGmail(db, { read: false, email: 'pat@gmailbox.example' })), 'reading_not_enabled')
})

test('#1708 a step is never sent twice or blindly: refused, not reachable and unknown outcomes', async () => {
  const due = NOW + 3 * DAY
  const attempt = async (fail: unknown) => { const db = setup(); const s = await startedSequence(db); const r = await s.run(due, [], { smtp: relay(s.out, { fail }) }); return { db, s, r } }
  const unknown = await attempt(new Error('socket closed'))
  assert.equal(unknown.r.stopped, 'uncertain_send')
  assert.match(unknown.s.state().steps, /uncertain/)
  assert.equal((await unknown.s.run(due + 300)).stopped, 'paused')
  assert.equal(unknown.s.out.length, 1)
  const signIn = await attempt(Object.assign(new Error('x'), { code: 'EAUTH' }))
  assert.equal(signIn.r.stopped, 'smtp_sign_in_failed')
  assert.equal((await signIn.s.run(due + 300)).sent, 1, 'nothing had left, so it goes out once the sign-in works')
  const refused = await attempt(Object.assign(new Error('x'), { code: 'EENVELOPE' }))
  assert.deepEqual([refused.r.sent, refused.s.state().status, refused.s.state().stop_reason], [0, 'stopped', 'smtp_rejected'])
  assert.equal(sequenceStatusByLead(refused.db, 'A').get(refused.s.id)?.stop_reason, 'The mail server refused the follow-up')
  // stopped by the person while the mail server's name is being looked up
  const db = setup(); const s = await startedSequence(db)
  const r = await s.run(due, [], { smtp: relay(s.out, { onLookup: () => db.prepare("UPDATE sequences SET status = 'stopped', stop_reason = 'user_stopped' WHERE id = ?").run(s.seq) }) })
  assert.deepEqual([r.sent, s.out.length], [0, 1])
})

test('#1708 a sequence is approved, and started automatically, only when the app-password mailbox is read', async () => {
  const db = setup(); await startedSequence(db)
  assert.equal(schedulerReadiness(db, 'A', { SEQUENCES_ENABLED: '1' }).gates.every(g => g.ok), true)
  revokeReadConsent(db, 'A')
  assert.deepEqual(schedulerReadiness(db, 'A', { SEQUENCES_ENABLED: '1' }).gates.filter(g => !g.ok).map(g => g.id), ['mailbox_reading'])

  const auto = setup(); await connect(auto); acceptReadConsent(auto, 'A')
  const a = await sendOne(auto)
  acceptAutoSequencePolicy(auto, 'A', AUTO_SEQUENCE_POLICY)
  revokeReadConsent(auto, 'A')
  assert.equal(enrollColdSequence(auto, 'A', a.mid, { businessName: 'Acme', now: NOW }), null)
  acceptReadConsent(auto, 'A')
  assert.notEqual(enrollColdSequence(auto, 'A', a.mid, { businessName: 'Acme', now: NOW }), null)
})
