// An in-process IMAP server on an injected wire, and the messages real mailboxes deliver into it, shared by the tests of
// reading a mailbox connected with an app password. No socket is opened and no DNS is asked.
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import type { ImapDial } from '../../lib/email/imap-client.ts'
import type { SendingTransport } from '../../lib/email/smtp-connect.ts'
import { migrateScan, createJob } from '../../lib/scan/store.ts'
import { migrateOutreach } from '../../lib/outreach/store.ts'
import { migrateConnectors } from '../../lib/connectors/store.ts'
import { migrateAutopilot } from '../../lib/outreach/autopilot.ts'
import { migrateLedger } from '../../lib/outreach/ledger.ts'
import { migrateReplies } from '../../lib/outreach/replies.ts'
import { migrateSequences } from '../../lib/outreach/sequences.ts'
import { approve, saveSettings, sendMessage, type Deps } from '../../lib/outreach/service.ts'
import { migrateSmtpMailboxes, saveSmtpMailbox } from '../../lib/email/smtp-store.ts'
import { sqliteDb } from '../../lib/db/client.ts'

export const NOW = 1_800_000_000
export const master = randomBytes(32)
export const ADDRESS = '100 Example Road, Suite 2, Exampletown EX 00000'
export const lookup = async () => [{ address: '8.8.8.8', family: 4 }]
export const PASSWORD = 'app password "quoted" \\ 1'
export const MAILBOX = { host: 'smtp.mailhost.example', port: 465, username: 'pat@acme.example', password: PASSWORD, imap: { host: 'imap.mailhost.example', port: 993 } }

// ---------- the in-process IMAP server ----------
export interface Mail { uid: number; at: number; raw: string }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const internalDate = (at: number) => { const d = new Date(at * 1000); const p = (n: number) => String(n).padStart(2, '0'); return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000` }
export const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n')

// answer: what a misbehaving server says instead, for the commands it chooses to answer itself
export interface Server { uidValidity: number; mail: Mail[]; password?: string; silent?: string; omitUidNext?: boolean; onCommand?: (line: string) => void; answer?: (cmd: string, tag: string) => string | undefined; user?: string;
  /** bytes per read (default 23) */ chunk?: number; /** messages the server sends whole, ignoring the size asked for */ whole?: number[] }
export function imapServer(s: Server) {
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

// ---------- messages, in the shapes real mailboxes deliver ----------
// A person's reply from a webmail client: plain and HTML alternatives, the earlier email quoted under an "On … wrote:" line.
export const reply = (o: { from?: string; refs: string; text: string; id?: string; subject?: string; extra?: string }) => `Return-Path: <${o.from ?? 'lead@leadco.example'}>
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
export const bounce = (o: { original: string; recipient: string; status?: string; action?: string }) => `Return-Path: <>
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

// ---------- a workspace with that mailbox ----------
export function setup() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db); migrateSequences(db)
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT OR IGNORE INTO users (id) VALUES ('A'), ('B')")
  migrateSmtpMailboxes(db)
  return db
}
export const connect = (db: Database.Database, tenant = 'A', mailbox: typeof MAILBOX | Omit<typeof MAILBOX, 'imap'> = MAILBOX) => saveSmtpMailbox(sqliteDb(db), tenant, mailbox, master)

// One first email, approved and sent over the workspace's own mailbox through the real send path (a stub relay).
export async function sendOne(db: Database.Database, tenant = 'A', email = 'lead@leadco.example', over: Partial<Deps> = {}) {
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
