// Review of #2409 (xhawk, cross-channel dedup): one workspace reading the same mailbox through Gmail and over IMAP. A reply
// is logged once, but what each copy proves (its own target, a sender the Gmail thread proves) is never thrown away with it.
// Isolated in-memory store, stub Gmail, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { completeOAuth, startOAuth, GMAIL_READ_SCOPE } from '../lib/gmail/oauth.ts'
import { saveSettings } from '../lib/outreach/service.ts'
import { ATTESTATIONS, CONSENT_VERSION, enable, migrateAutopilot } from '../lib/outreach/autopilot.ts'
import { migrateLedger } from '../lib/outreach/ledger.ts'
import { acceptReadConsent, migrateReplies, recordImapMessage, syncReplies, type SyncResult } from '../lib/outreach/replies.ts'
import { migrateSequences } from '../lib/outreach/sequences.ts'

const master = randomBytes(32)
const genv = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'cs', PUBLIC_BASE_URL: 'https://app.test' }
const NOW = 1_800_000_000, AT = NOW - 3600, DOMAIN = 'a-seller.example'
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status })
const idToken = (email: string) => 'x.' + Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url') + '.y'
const b64 = (s: string) => Buffer.from(s).toString('base64url')
const ctx = { senderDomain: DOMAIN, now: NOW, trustedAuthservIds: [], resolveMxFor: async () => [], authorityLost: () => false, mailboxEmail: `me@${DOMAIN}` }

async function workspace() {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db); migrateSequences(db)
  const state = new URL(startOAuth(db, 'A', { env: genv, now: NOW })).searchParams.get('state')!
  await completeOAuth(db, 'A', 'c', state, { env: genv, master, now: NOW, fetchImpl: (async () => json({ refresh_token: 'rt', scope: `https://www.googleapis.com/auth/gmail.send ${GMAIL_READ_SCOPE}`, id_token: idToken(`me@${DOMAIN}`) })) as unknown as typeof fetch })
  saveSettings(db, 'A', { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1' })
  enable(db, 'A', { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 5 })
  acceptReadConsent(db, 'A')
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  // an email sent through Gmail, with its sequence in flight
  const send = (to: string) => {
    const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex'), seq = 's-' + mid
    db.prepare("INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?, ?, 'Northside', ?, 'Hiring', 'https://n.example/a', 'Northside is hiring', 90)").run(lead, job, to)
    db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at, gmail_id, thread_id) VALUES (?, 'A', ?, ?, 'Quick question', 'bodybodybodybodybodybody', 'sent', ?, ?, ?, ?)").run(mid, lead, to, NOW - 86400, NOW - 86400, 'g-' + mid, 't-' + mid)
    db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES (?, 'A', ?, ?, ?, 'active')").run(seq, lead, mid, to)
    return { mid, thread: 't-' + mid, seq }
  }
  const message = (from: string, mid: string, text: string, messageId?: string) => ({ mimeType: 'text/plain', headers: [{ name: 'From', value: from }, { name: 'Subject', value: 'Re: Quick question' }, { name: 'In-Reply-To', value: `<dazl.${mid}@${DOMAIN}>` }, ...(messageId ? [{ name: 'Message-ID', value: messageId }] : [])], body: { data: b64(text) } })
  const imap = async (id: string, payload: unknown) => {
    const out: SyncResult = { threads: 0, replies: 0, optOuts: 0, bounces: 0, consents: 0, reviews: 0 }
    await recordImapMessage(db, 'A', { id, at: AT, payload: payload as never }, ctx, out)
    return out
  }
  const gmail = (threads: Record<string, { id: string; payload: unknown }[]>, now = NOW) => syncReplies(db, 'A', { env: genv, master, now, fetchImpl: (async (url: string) => {
    const u = String(url)
    if (u.includes('oauth2')) return json({ access_token: 'at' })
    const m = u.match(/threads\/([^?]+)/)
    if (m) return json({ messages: (threads[m[1]] ?? []).map(x => ({ id: x.id, threadId: m[1], internalDate: String(AT * 1000), payload: x.payload })) })
    if (u.includes('messages?q=')) return json({ messages: [] })
    return json({}, 404)
  }) as unknown as typeof fetch })
  const reason = (email: string) => (db.prepare("SELECT reason FROM suppressions WHERE tenant_id = 'A' AND email = ?").get(email) as { reason: string } | undefined)?.reason
  const seq = (id: string) => (db.prepare('SELECT status FROM sequences WHERE id = ?').get(id) as { status: string }).status
  const thread = (id: string) => db.prepare("SELECT stopped, last_lead_reply_at AS at FROM followup_threads WHERE tenant_id = 'A' AND thread_id = ?").get(id)
  // the Gmail reader's checkpoint: a send whose thread was read and processed is stamped and not read again until due
  const checked = (mid: string) => (db.prepare('SELECT reply_checked_at AS at FROM outreach_messages WHERE id = ?').get(mid) as { at: number | null }).at
  const logged = () => (db.prepare("SELECT COUNT(*) AS n FROM inbound_messages WHERE tenant_id = 'A'").get() as { n: number }).n
  const audits = (action: string) => (db.prepare("SELECT COUNT(*) AS n FROM autopilot_audit WHERE tenant_id = 'A' AND action = ?").get(action) as { n: number }).n
  return { db, send, message, imap, gmail, reason, seq, thread, logged, audits, checked }
}

const X = 'sam@personal.example'   // writes from an address we never wrote to, on another domain: IMAP cannot prove them

test('unproven over IMAP, then the same stop request proven by the Gmail thread: the sender is unsubscribed, once', async () => {
  const w = await workspace(), a = w.send('lead@leadco.example'), p = w.message(`Sam <${X}>`, a.mid, 'Please unsubscribe me.')
  const first = await w.imap('imap:one', p)
  assert.deepEqual([first.reviews, w.reason('lead@leadco.example'), w.reason(X), w.seq(a.seq)], [1, 'manual', undefined, 'replied'], 'IMAP alone: held, address written to stopped, sender not taken as known')
  assert.equal(w.checked(a.mid), null)
  await w.gmail({ [a.thread]: [{ id: 'g-one', payload: p }] })
  assert.equal(w.checked(a.mid), NOW, 'the Gmail copy is checkpointed: its thread is not read again')
  assert.equal(w.reason(X), 'unsubscribe', 'the thread proves who asked: they are unsubscribed')
  assert.equal(w.reason('lead@leadco.example'), 'unsubscribe')
  assert.equal(w.seq(a.seq), 'replied')
  assert.deepEqual(w.thread(a.thread), { stopped: 'opt_out', at: AT })
  assert.equal(w.logged(), 1, 'the message is logged once')
  assert.equal(w.audits('reply_opt_out'), 1)
  // a later pass of either reader changes nothing
  await w.gmail({ [a.thread]: [{ id: 'g-one', payload: p }] }, NOW + 600); await w.imap('imap:one', p)
  assert.deepEqual([w.logged(), w.audits('reply_opt_out'), w.reason(X)], [1, 1, 'unsubscribe'])
})

test('the reverse order: proven through Gmail first, the unproven IMAP copy after it changes nothing and holds nothing', async () => {
  const w = await workspace(), a = w.send('lead@leadco.example'), p = w.message(`Sam <${X}>`, a.mid, 'Please unsubscribe me.')
  const g = await w.gmail({ [a.thread]: [{ id: 'g-one', payload: p }] })
  assert.deepEqual([g.optOuts, w.reason(X), w.reason('lead@leadco.example'), w.seq(a.seq)], [1, 'unsubscribe', 'unsubscribe', 'replied'])
  const i = await w.imap('imap:one', p)
  assert.deepEqual([i.reviews, w.reason(X), w.reason('lead@leadco.example'), w.logged(), w.audits('reply_blocked_for_review')], [0, 'unsubscribe', 'unsubscribe', 1, 0])
  assert.deepEqual(w.thread(a.thread), { stopped: 'opt_out', at: AT })
})

test('two different stop requests from one person in the same second, each to another of our emails: nothing goes on', async () => {
  const w = await workspace(), a = w.send(X), b = w.send(X)
  await w.imap('imap:one', w.message(`Sam <${X}>`, a.mid, 'Please unsubscribe me.'))
  // the first one's unsubscribe already stops every sequence to that address
  assert.deepEqual([w.reason(X), w.seq(a.seq), w.seq(b.seq)], ['unsubscribe', 'replied', 'stopped'])
  await w.gmail({ [b.thread]: [{ id: 'g-two', payload: w.message(`Sam <${X}>`, b.mid, 'Remove me from this list too.') }] })
  assert.notEqual(w.seq(b.seq), 'active')
  assert.deepEqual(w.thread(b.thread), { stopped: 'opt_out', at: AT })
  assert.equal(w.audits('reply_opt_out'), 1, 'the sender was already unsubscribed: no second record')
})

test('two different replies of the same kind from one person in the same second, each to another of our emails: both sequences stop', async () => {
  const w = await workspace(), a = w.send(X), b = w.send(X)
  await w.imap('imap:one', w.message(`Sam <${X}>`, a.mid, 'Who is this?'))
  assert.deepEqual([w.seq(a.seq), w.seq(b.seq), w.reason(X)], ['replied', 'active', undefined])
  await w.gmail({ [b.thread]: [{ id: 'g-two', payload: w.message(`Sam <${X}>`, b.mid, 'Who is this?') }] })
  assert.equal(w.seq(b.seq), 'replied', 'the second reply stops its own sequence although it shares the first one\'s second and kind')
  assert.equal(w.checked(b.mid), NOW, 'checkpointed only with its effect in place')
  assert.equal((w.thread(b.thread) as { at: number }).at, AT)
  assert.equal(w.reason(X), undefined, 'an unclear reply suppresses no one')
})

test('two distinct replies with their own Message-IDs, same sender, second and kind, one through each reader: both are logged', async () => {
  const w = await workspace(), a = w.send(X), b = w.send(X)
  await w.imap('imap:one', w.message(`Sam <${X}>`, a.mid, 'Who is this?', '<one@personal.example>'))
  await w.gmail({ [b.thread]: [{ id: 'g-two', payload: w.message(`Sam <${X}>`, b.mid, 'Who is this?', '<two@personal.example>') }] })
  assert.equal(w.logged(), 2, 'two messages, two rows in the inbox')
  assert.deepEqual([w.seq(a.seq), w.seq(b.seq)], ['replied', 'replied'])
  assert.equal(w.checked(b.mid), NOW)
})

test('one message with one Message-ID, seen through both readers: logged once', async () => {
  const w = await workspace(), a = w.send(X), p = w.message(`Sam <${X}>`, a.mid, 'Who is this?', '<one@personal.example>')
  await w.imap('imap:one', p)
  await w.gmail({ [a.thread]: [{ id: 'g-one', payload: p }] })
  assert.equal(w.logged(), 1)
  // also when its seconds differ between the readers: the Message-ID decides, not the time
  const v = await workspace(), c = v.send(X), q = v.message(`Sam <${X}>`, c.mid, 'Who is this?', '<three@personal.example>')
  await v.gmail({ [c.thread]: [{ id: 'g-three', payload: q }] })
  const out: SyncResult = { threads: 0, replies: 0, optOuts: 0, bounces: 0, consents: 0, reviews: 0 }
  await recordImapMessage(v.db, 'A', { id: 'imap:three', at: AT + 1, payload: q as never }, ctx, out)
  assert.equal(v.logged(), 1)
})

test('a row from before message keys: the same message through the other reader is still recognised by sender, second and kind', async () => {
  const w = await workspace(), a = w.send(X), p = w.message(`Sam <${X}>`, a.mid, 'Who is this?', '<one@personal.example>')
  await w.imap('imap:one', p)
  w.db.prepare("UPDATE inbound_messages SET message_key = NULL WHERE tenant_id = 'A'").run()
  await w.gmail({ [a.thread]: [{ id: 'g-one', payload: p }] })
  assert.equal(w.logged(), 1)
})

test('CONTROL: Gmail alone, as before', async () => {
  const w = await workspace(), a = w.send('lead@leadco.example'), p = w.message(`Sam <${X}>`, a.mid, 'Please unsubscribe me.')
  const g = await w.gmail({ [a.thread]: [{ id: 'g-one', payload: p }] })
  assert.deepEqual([g.optOuts, w.reason(X), w.seq(a.seq), w.logged()], [1, 'unsubscribe', 'replied', 1])
  assert.deepEqual(w.thread(a.thread), { stopped: 'opt_out', at: AT })
})
