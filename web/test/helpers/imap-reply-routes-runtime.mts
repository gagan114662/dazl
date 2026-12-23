import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'
import { afterEach, beforeEach, mock, test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { requireUser, setScanDb, setUser } from './tenant-route-db.ts'
import { setDb, sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { verifyImapMailbox, type ImapDial } from '../../lib/email/imap-client.ts'
import { syncMailboxReplies, type MailboxSyncDeps } from '../../lib/email/imap-monitor.ts'
import { saveSmtpMailbox } from '../../lib/email/smtp-store.ts'
import { acceptReadConsent } from '../../lib/outreach/replies.ts'

const origin = 'http://localhost'
const master = randomBytes(32)
type WireReply = { uid: number; reference: string; excerpt: string; at: Date }
type Wire = { dial: ImapDial; lookups: number; dials: number; commands: string[]; inbox: WireReply[]; uidNext: boolean }
const wires = new Map<string, Wire>()
let networkAttempts = 0

beforeEach(() => {
  // The shared fence blocks external sockets, but not DNS. Count denied attempts even if a route catches the error.
  const deny = () => { networkAttempts++; throw new Error('unexpected network access in IMAP route test') }
  mock.method(globalThis, 'fetch', deny)
  mock.method(dns, 'resolveMx', deny)
  mock.method(dns.Resolver.prototype, 'resolve4', deny)
  mock.method(dns.Resolver.prototype, 'resolve6', deny)
  syncBuiltinESMExports()
})
afterEach(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
  const attempts = networkAttempts
  networkAttempts = 0
  assert.equal(attempts, 0, 'no unscripted fetch or DNS')
})

// The loader substitutes only this transport adapter. Both routes run the real mailbox selection and ingest.
export function syncWithWire(db: Database.Database, tenant: string, deps: MailboxSyncDeps = {}) {
  return syncMailboxReplies(db, tenant, {
    ...deps,
    master,
    lookup: async () => {
      const wire = wires.get(tenant)
      assert.ok(wire, 'unexpected tenant lookup')
      wire.lookups++
      // A public-shaped DNS answer is required by imapEndpoint; the dial below never opens a socket.
      return [{ address: '8.8.8.8', family: 4 }]
    },
    dial: async (endpoint, timeout) => {
      const wire = wires.get(tenant)
      assert.ok(wire, 'unexpected tenant dial')
      wire.dials++
      return wire.dial(endpoint, timeout)
    },
  })
}

// Answers as an IMAP server does for the INBOX as it is when each command arrives, so a later sync sees later replies.
function replyWire(tenant: string): ImapDial {
  const date = (at: Date) => {
    const [, day, month, year, time] = at.toUTCString().split(' ')
    return `INTERNALDATE "${day}-${month}-${year} ${time} +0000"`
  }
  const raw = (reply: WireReply) => `In-Reply-To: ${reply.reference}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${reply.excerpt}\r\n`
  return async () => {
    let receive: (bytes: Buffer) => void
    const send = (text: string) => receive(Buffer.from(text))
    return {
      onData(cb) { receive = cb; send('* OK IMAP4rev1 ready\r\n') },
      onEnd() {},
      close() {},
      write(line) {
        const wire = wires.get(tenant)!
        const [tag, ...parts] = line.trimEnd().split(' ')
        const command = parts.join(' ')
        wire.commands.push(command.startsWith('LOGIN ') ? 'LOGIN' : command)
        const uids = wire.inbox.map(reply => reply.uid)
        const last = uids.length ? Math.max(...uids) : 0
        const fetch = (seq: number, reply: WireReply, section: string, data: string) =>
          `* ${seq} FETCH (UID ${reply.uid} ${date(reply.at)} RFC822.SIZE ${Buffer.byteLength(raw(reply))} ${section}<0> {${Buffer.byteLength(data)}}\r\n${data})\r\n`
        let response = ''
        if (command === 'EXAMINE INBOX') response = `* ${uids.length} EXISTS\r\n* OK [UIDVALIDITY 7] Valid\r\n${wire.uidNext ? `* OK [UIDNEXT ${last + 1}] Next\r\n` : ''}`
        else if (command.startsWith('UID SEARCH ')) {
          const criteria = command.slice('UID SEARCH '.length)
          const range = /^UID (\d+):\*$/.exec(criteria)
          // RFC 3501: "*" is the highest UID, so n:* always includes the last message, even when n is above it.
          const found = criteria === 'UID *' ? uids.filter(u => u === last)
            : range ? uids.filter(u => u >= Math.min(Number(range[1]), last))
            : criteria.startsWith('SINCE ') ? uids
            : null
          if (!found) return send(`${tag} BAD Unsupported search\r\n`)
          response = `* SEARCH${found.map(u => ` ${u}`).join('')}\r\n`
        } else if (command.startsWith('UID FETCH ')) {
          const set = new Set(command.split(' ')[2].split(',').map(Number))
          const fields = /HEADER\.FIELDS \([^)]+\)/.exec(command)
          wire.inbox.forEach((reply, i) => {
            if (!set.has(reply.uid)) return
            response += fields ? fetch(i + 1, reply, `BODY[${fields[0]}]`, `In-Reply-To: ${reply.reference}\r\n\r\n`) : fetch(i + 1, reply, 'BODY[]', raw(reply))
          })
        } else if (command === 'LOGOUT') response = '* BYE Logging out\r\n'
        else if (!command.startsWith('LOGIN ')) return send(`${tag} BAD Unsupported command\r\n`)
        send(`${response}${tag} OK Completed\r\n`)
      },
    }
  }
}

function store(t: TestContext) {
  const raw = new Database(':memory:')
  t.after(() => { wires.clear(); setUser(null); setDb(null); raw.close() })
  migrateAllSqlite(raw)
  setScanDb(raw)
  return raw
}

async function installMailbox(raw: Database.Database, tenant: string, consent: boolean, incoming: boolean, excerpt: string, uidNext = true) {
  setUser({ id: tenant, business_name: '' })
  const user = await requireUser()
  assert.ok(user)
  // Only the harness supplies an in-memory mailbox alias; the reply author and the sent recipient stay redacted.
  const mailbox = user.email
  raw.prepare('INSERT INTO users (id, email, password_hash, salt) VALUES (?, ?, ?, ?)').run(tenant, mailbox, '', '')
  await saveSmtpMailbox(sqliteDb(raw), tenant, {
    host: 'smtp.invalid', port: 465, username: mailbox, password: randomUUID(),
    imap: incoming ? { host: 'imap.invalid', port: 993 } : null,
  }, master)
  if (consent) acceptReadConsent(raw, tenant)

  wires.set(tenant, { dial: replyWire(tenant), lookups: 0, dials: 0, commands: [], inbox: [], uidNext })
  return sendAndReceiveReply(raw, tenant, 4, excerpt)
}

function sendAndReceiveReply(raw: Database.Database, tenant: string, uid: number, excerpt: string) {
  const mailbox = (raw.prepare('SELECT email FROM users WHERE id = ?').get(tenant) as { email: string }).email
  const sent = randomBytes(12).toString('hex')
  const reference = `<dazl.${sent}@${mailbox.split('@')[1]}>`
  const now = new Date()
  raw.prepare(`INSERT INTO outreach_messages
    (id, tenant_id, lead_id, to_email, subject, body, status, smtp_message_id, sent_from, sent_at)
    VALUES (?, ?, ?, '', 'Following up', 'Would you have time to take a look?', 'sent', ?, ?, ?)`)
    .run(sent, tenant, randomBytes(12).toString('hex'), reference, mailbox, Math.floor(now.getTime() / 1000) - 60)
  wires.get(tenant)!.inbox.push({ uid, reference, excerpt, at: now })
  return { tenant, sent, excerpt }
}

function storedReplies(raw: Database.Database) {
  return raw.prepare('SELECT tenant_id AS tenant, outreach_message_id AS sent, excerpt FROM inbound_messages').all()
}
function assertReadOnly(tenant: string) {
  const commands = wires.get(tenant)!.commands
  assert.ok(commands.includes('EXAMINE INBOX'))
  assert.ok(commands.some(command => command.startsWith('UID SEARCH ')))
  assert.ok(commands.some(command => command.startsWith('UID FETCH ')))
  for (const command of commands) {
    assert.match(command, /^(?:LOGIN|EXAMINE INBOX|UID SEARCH .+|UID FETCH .+BODY\.PEEK\[.+|LOGOUT)$/)
  }
}
function assertNoAccess(tenant: string) {
  const wire = wires.get(tenant)!
  assert.deepEqual([wire.lookups, wire.dials], [0, 0], 'ineligible mailbox must not reach DNS or dial')
}

test('#2122 mailbox verification opens INBOX without changing it', async t => {
  const raw = store(t)
  const tenant = 'verify'
  await installMailbox(raw, tenant, true, true, 'Thanks, could you send more details?')
  const wire = wires.get(tenant)!
  await verifyImapMailbox({ host: 'imap.invalid', port: 993, username: tenant, password: randomUUID() }, {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }], dial: wire.dial,
  })
  assert.deepEqual(wire.commands, ['LOGIN', 'EXAMINE INBOX', 'LOGOUT'])
})

test('#2122 tick discovers IMAP-only workspaces, ingests a reply and records no sending stage', async t => {
  const raw = store(t)
  const expected = await installMailbox(raw, 'scheduled', true, true, 'Thanks, could you send more details?')
  await installMailbox(raw, 'no-consent', false, true, 'Could you check back next week?')
  await installMailbox(raw, 'no-incoming-server', true, false, 'Can you share some more information?')
  const secret = randomUUID()
  process.env.AUTOPILOT_TICK_SECRET = secret
  t.after(() => { delete process.env.AUTOPILOT_TICK_SECRET })
  const { POST } = await import('../../app/api/internal/tick/route.ts')
  const response = await POST(new NextRequest(`${origin}/api/internal/tick`, {
    method: 'POST', headers: { authorization: `Bearer ${secret}` },
  }))
  assert.equal(response.status, 200)
  const result = await response.json()
  const rows = storedReplies(raw)
  assert.deepEqual(rows, [expected], 'the scheduled tick stores the referenced reply for the eligible tenant only')
  const progress = raw.prepare('SELECT tenant_id, kind, last_outcome FROM scheduler_progress ORDER BY tenant_id, kind').all()
  assert.deepEqual(progress, [{ tenant_id: expected.tenant, kind: 'reply_sync', last_outcome: 'success' }])
  assert.deepEqual([result.ok, result.tenants, result.tenant_holds, result.tenant_failures, result.first_touches, result.sequences], [true, 1, 0, 0, 0, 0])
  assertReadOnly('scheduled')
  assertNoAccess('no-consent')
  assertNoAccess('no-incoming-server')
  t.diagnostic(`HTTP ${response.status}; inbound rows: ${rows.length}; successful reply stages: ${progress.length}; sending stages: 0`)
})

async function manualPost() {
  const { POST } = await import('../../app/api/outreach/replies/route.ts')
  return POST(new NextRequest(`${origin}/api/outreach/replies`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, host: 'localhost' },
    body: JSON.stringify({ action: 'sync' }),
  }))
}

test('#2122 Check now counts and stores a distinct reply through the real IMAP reader', async t => {
  const raw = store(t)
  const expected = await installMailbox(raw, 'manual', true, true, 'Is there a time we could talk this week?')
  const response = await manualPost()
  assert.equal(response.status, 200)
  const result = await response.json()
  const rows = storedReplies(raw)
  assert.deepEqual(rows, [expected], 'Check now stores the referenced reply, not just a successful response')
  assert.deepEqual([result.ok, result.sync.replies, result.sync.error, result.followups], [true, 1, undefined, null])
  assertReadOnly('manual')
  t.diagnostic(`HTTP ${response.status}; reported replies: ${result.sync.replies}; inbound rows: ${rows.length}; follow-ups: 0`)
})

const storedPosition = (raw: Database.Database, tenant: string) =>
  raw.prepare("SELECT imap_uidvalidity AS uidValidity, imap_last_uid AS lastUid FROM mailbox_connections WHERE tenant_id = ? AND provider = 'smtp'").get(tenant)

test('#2122 a later Check now reads on from the stored position, read-only, and stores only the new reply', async t => {
  const raw = store(t)
  const tenant = 'incremental'
  const first = await installMailbox(raw, tenant, true, true, 'Is there a time we could talk this week?')
  assert.equal((await manualPost()).status, 200)
  const firstUid = wires.get(tenant)!.inbox[0].uid
  assert.deepEqual(storedPosition(raw, tenant), { uidValidity: 7, lastUid: firstUid })

  const second = sendAndReceiveReply(raw, tenant, firstUid + 1, 'Could you check back next week?')
  const commands = wires.get(tenant)!.commands
  commands.length = 0
  const response = await manualPost()
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.deepEqual([result.ok, result.sync.replies, result.sync.error], [true, 1, undefined])
  const bySent = (a: { sent: string }, b: { sent: string }) => a.sent.localeCompare(b.sent)
  assert.deepEqual((storedReplies(raw) as typeof first[]).sort(bySent), [first, second].sort(bySent), 'the first reply is not stored twice')
  assert.deepEqual(storedPosition(raw, tenant), { uidValidity: 7, lastUid: firstUid + 1 })
  // The stored position, not the first-read date window, chose what this session listed.
  assert.ok(commands.includes(`UID SEARCH UID ${firstUid + 1}:*`), commands.join('\n'))
  assert.ok(!commands.some(command => command.startsWith('UID SEARCH SINCE ')), commands.join('\n'))
  assertReadOnly(tenant)
  t.diagnostic(`second session: ${commands.length} commands; inbound rows: ${storedReplies(raw).length}`)
})

test('#2122 Check now reads a reply, read-only, from a server whose EXAMINE answer has no UIDNEXT', async t => {
  const raw = store(t)
  const tenant = 'no-uidnext'
  const expected = await installMailbox(raw, tenant, true, true, 'Thanks, could you send more details?', false)
  const response = await manualPost()
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.deepEqual([result.ok, result.sync.replies, result.sync.error], [true, 1, undefined])
  assert.deepEqual(storedReplies(raw), [expected])
  const commands = wires.get(tenant)!.commands
  // Without UIDNEXT the reader asks for the highest UID instead.
  assert.ok(commands.includes('UID SEARCH UID *'), commands.join('\n'))
  assertReadOnly(tenant)
  assert.deepEqual(storedPosition(raw, tenant), { uidValidity: 7, lastUid: wires.get(tenant)!.inbox[0].uid })
})

for (const [missing, consent, incoming] of [['consent', false, true], ['incoming server', true, false]] as const) {
  test(`#2122 Check now makes no IMAP read and stores no reply without ${missing}`, async t => {
    const raw = store(t)
    await installMailbox(raw, 'manual', consent, incoming, 'Is there another time that works?')
    const response = await manualPost()
    assert.equal(response.status, 200)
    const result = await response.json()
    assertNoAccess('manual')
    assert.deepEqual(storedReplies(raw), [])
    assert.deepEqual([result.sync.replies, result.sync.error, result.followups], [0, 'reading_not_enabled', null])
    t.diagnostic(`HTTP ${response.status}; ${result.sync.error}; reported replies: ${result.sync.replies}; inbound rows: 0; IMAP lookups and dials: 0`)
  })
}
