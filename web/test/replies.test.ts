import { sqliteDb } from '../lib/db/client.ts'
import { threadMessages } from '../lib/outreach/inbox.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { completeOAuth, startOAuth, GMAIL_READ_SCOPE } from '../lib/gmail/oauth.ts'
import { saveSettings, getSettings, isSuppressed, cleanBookingUrl } from '../lib/outreach/service.ts'
import { ATTESTATIONS, CONSENT_VERSION, enable, getState, migrateAutopilot, recentAutopilotAudit } from '../lib/outreach/autopilot.ts'
import { grantConsent, hasConsent, migrateLedger, revokeAll } from '../lib/outreach/ledger.ts'
import { acceptReadConsent, classifyReply, migrateReplies, newText, syncReplies } from '../lib/outreach/replies.ts'
import { followupText, runFollowups, setFollowups } from '../lib/outreach/followups.ts'
import { inboxPage } from '../lib/outreach/inbox.ts'

const master = randomBytes(32)
const genv = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'cs', PUBLIC_BASE_URL: 'https://app.test' }
const NOW = 1_800_000_000
const DAY = 86400
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status })
const idToken = (email: string) => 'x.' + Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url') + '.y'
const SEND = 'https://www.googleapis.com/auth/gmail.send'

async function setup(withRead = true) {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  const state = new URL(startOAuth(db, 'A', { env: genv, now: NOW })).searchParams.get('state')!
  await completeOAuth(db, 'A', 'c', state, { env: genv, master, now: NOW, fetchImpl: (async () => json({ refresh_token: 'rt', scope: `${SEND}${withRead ? ' ' + GMAIL_READ_SCOPE : ''}`, id_token: idToken('me@acme.example') })) as unknown as typeof fetch })
  saveSettings(db, 'A', { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1' })
  enable(db, 'A', { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 5 })
  acceptReadConsent(db, 'A')
  return db
}
function sentLead(db: Database.Database, to: string, sentAt = NOW - 4 * DAY) {
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(lead, job, 'Northside', to, 'Hiring roofers', 'https://n.example/a', 'Northside is hiring', 90)
  // Test baseline is explicitly human-reviewed; no machine timing inference.
  db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE confidence IS NOT NULL AND evidence_excerpt IS NOT NULL").run()
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at, gmail_id, thread_id) VALUES (?, 'A', ?, ?, 'Quick question', 'bodybodybodybodybodybody', 'sent', ?, ?, ?, ?)").run(mid, lead, to, sentAt, sentAt, 'g-' + mid, 't-' + mid)
  return { lead, mid, thread: 't-' + mid }
}
import { sameThreadDsn } from './helpers/dsn-fixture.ts'
const msg = (id: string, from: string, body: string, at: number, extra: { name: string; value: string }[] = []) => ({ id, threadId: 't', internalDate: String(at * 1000), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: from }, ...extra], body: { data: Buffer.from(body).toString('base64url') } } })
function gmail(threads: Record<string, unknown[]>, calls: string[] = []) {
  return (async (url: string) => {
    const u = String(url); calls.push(u)
    if (u.includes('oauth2')) return json({ access_token: 'at' })
    const m = u.match(/threads\/([^?]+)/); if (m) return json({ messages: threads[m[1]] ?? [] })
    if (u.includes('messages?q=')) return json({ messages: [] }) // no daemon notices in these fixtures
    return json({}, 404)
  }) as unknown as typeof fetch
}

test('classification: opt-out and negative beat positive; unsure grants nothing; autoreplies ignored', () => {
  assert.equal(classifyReply('Please remove me from your list'), 'opt_out')
  assert.equal(classifyReply('Not interested, thanks'), 'negative')
  assert.equal(classifyReply("I'm interested but please stop emailing me"), 'opt_out')
  assert.equal(classifyReply('Sounds good, send me more information'), 'positive')
  assert.equal(classifyReply('Who is this?'), 'other')
  assert.equal(classifyReply('I am out', { autoSubmitted: 'auto-replied' }), 'auto')
  assert.equal(newText('Yes, call me\n\nOn Mon, Oct 5, Pat <me@acme.example> wrote:\n> hello'), 'Yes, call me')
})

test('consent ledger: grant, expiry, revoke-all, and suppression revokes', () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateLedger(db)
  grantConsent(db, 'A', 'X@Co.example', { channel: 'email', scope: 'followup', basis: 'reply_interest', evidenceRef: 'gmail:1', now: NOW })
  assert.equal(hasConsent(db, 'A', 'x@co.example', 'email', 'followup', NOW + DAY), true)
  assert.equal(hasConsent(db, 'A', 'x@co.example', 'email', 'followup', NOW + 181 * DAY), false)
  assert.equal(hasConsent(db, 'B', 'x@co.example', 'email', 'followup', NOW + DAY), false)
  revokeAll(db, 'A', 'x@co.example', 'test', NOW + 2 * DAY)
  assert.equal(hasConsent(db, 'A', 'x@co.example', 'email', 'followup', NOW + 3 * DAY), false)
})

test('reading needs consent and the read grant; it opens only threads dazl started', async () => {
  const db = await setup(false); const calls: string[] = []
  assert.equal((await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({}, calls) })).error, 'reading_not_enabled') // no read scope
  assert.equal(calls.length, 0)
  const db2 = await setup(true); const s = sentLead(db2, 'a@co.example'); const calls2: string[] = []
  await syncReplies(db2, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({ [s.thread]: [] }, calls2) })
  // #415 widened reading to daemon delivery-failure notices only: the one permitted non-thread call is the
  // bounded mailer-daemon/postmaster search. Nothing else in the mailbox may be listed, searched or labelled.
  assert.ok(calls2.filter(u => u.includes('gmail.googleapis.com')).every(u => u.includes(`threads/${s.thread}`) || (u.includes('messages?q=') && u.includes('mailer-daemon'))))
  assert.ok(!calls2.some(u => /labels/.test(u) || (u.includes('messages?') && !u.includes('mailer-daemon'))))
  db2.prepare('DELETE FROM mail_read_consent').run()
  assert.equal((await syncReplies(db2, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({}) })).error, 'reading_not_enabled')
})

test('sync: positive reply grants consent; opt-out suppresses and revokes; hard bounce suppresses; soft bounce does not', async () => {
  const db = await setup(); const p = sentLead(db, 'p@one.example'), o = sentLead(db, 'o@two.example'), b = sentLead(db, 'b@three.example'), sb = sentLead(db, 's@four.example')
  const th = {
    [p.thread]: [msg('m1', 'Pat <p@one.example>', 'Sounds good, send me more info', NOW - 2 * DAY)],
    [o.thread]: [msg('m2', 'o@two.example', 'Please unsubscribe me', NOW - 2 * DAY)],
    [b.thread]: [sameThreadDsn('m3', { recipient: 'b@three.example', at: NOW - 3 * DAY, ref: `<dazl.${b.mid}@acme.example>` })],
    [sb.thread]: [msg('m4', 'postmaster@four.example', 'Mailbox full 4.2.2', NOW - 3 * DAY)],
  }
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(th) })
  assert.deepEqual([r.consents, r.optOuts, r.bounces], [1, 1, 1])
  assert.equal(hasConsent(db, 'A', 'p@one.example', 'email', 'followup', NOW), true)
  assert.equal(isSuppressed(db, 'A', 'o@two.example'), true)
  assert.equal(isSuppressed(db, 'A', 'b@three.example'), true)
  assert.equal(isSuppressed(db, 'A', 's@four.example'), false)
  const again = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(th) }) // idempotent
  assert.deepEqual([again.consents, again.optOuts, again.bounces], [0, 0, 0])
  assert.equal((db.prepare("SELECT count(*) n FROM consent_ledger WHERE contact = 'p@one.example'").get() as { n: number }).n, 1)
  assert.ok((db.prepare('SELECT excerpt FROM inbound_messages WHERE gmail_id = ?').get('m1') as { excerpt: string }).excerpt.length <= 200)
})

test('a reply belongs to the referenced send, even if Gmail grouped another recipient into the thread (#2258)', async () => {
  const db = await setup()
  const first = sentLead(db, 'sam@buyer.example')
  const second = sentLead(db, 'lee@buyer.example', NOW - 2 * DAY)
  db.prepare('UPDATE outreach_messages SET thread_id = ? WHERE id = ?').run(first.thread, second.mid)
  const threads = { [first.thread]: [
    msg('earlier', 'sam@buyer.example', 'Sounds good, send me more info', NOW - 3 * DAY),
    msg('later', 'Sam <SAM@buyer.example>', 'Please unsubscribe me', NOW - DAY,
      [{ name: 'In-Reply-To', value: `<dazl.${first.mid}@acme.example>` }]),
  ] }
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(threads) })
  assert.equal(r.error, undefined)
  assert.equal(r.optOuts, 1)
  assert.deepEqual(db.prepare('SELECT lead_id, outreach_message_id FROM inbound_messages WHERE tenant_id = ?').all('A'),
    Array.from({ length: 2 }, () => ({ lead_id: first.lead, outreach_message_id: first.mid })))
  assert.equal(isSuppressed(db, 'A', 'sam@buyer.example'), true)
  assert.equal(isSuppressed(db, 'A', 'lee@buyer.example'), false)
  assert.deepEqual((await threadMessages(sqliteDb(db), 'A', first.thread)).map(row => row.at),
    [NOW - 4 * DAY, NOW - 3 * DAY, NOW - 2 * DAY, NOW - DAY])
  assert.deepEqual(await threadMessages(sqliteDb(db), 'B', first.thread), [])
})

test('an unassigned opt-out stops all possible recipients locally without opting unrelated people out globally (#2258)', async () => {
  const db = await setup()
  const first = sentLead(db, 'sam@buyer.example')
  const second = sentLead(db, 'lee@buyer.example')
  db.prepare('UPDATE outreach_messages SET thread_id = ? WHERE id = ?').run(first.thread, second.mid)
  const threads = { [first.thread]: [msg('cc', 'admin@buyer.example', 'Please unsubscribe me', NOW - DAY)] }
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(threads) })
  assert.deepEqual([r.error, r.optOuts], [undefined, 1])
  assert.deepEqual(db.prepare('SELECT lead_id, outreach_message_id FROM inbound_messages').get(),
    { lead_id: null, outreach_message_id: null })
  for (const email of ['sam@buyer.example', 'lee@buyer.example']) {
    assert.equal(isSuppressed(db, 'A', email), true)
    assert.equal(isSuppressed(db, 'B', email), false)
  }
  assert.equal(isSuppressed(db, 'B', 'admin@buyer.example'), true)
  threads[first.thread].push(msg('direct', 'sam@buyer.example', 'Please unsubscribe me', NOW - 60))
  const next = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(threads) })
  assert.deepEqual([next.error, next.optOuts], [undefined, 1])
  assert.equal(isSuppressed(db, 'B', 'sam@buyer.example'), true)
  assert.equal(isSuppressed(db, 'B', 'lee@buyer.example'), false)
})

test('a display name or a second From field cannot manufacture a reply from the recipient (#2258)', async () => {
  const db = await setup()
  const p = sentLead(db, 'sam@buyer.example')
  const threads = { [p.thread]: [
    msg('display', '"Sam <sam@buyer.example>" <lee@buyer.example>', 'Yes, please', NOW - DAY),
    msg('duplicate', 'sam@buyer.example', 'Yes, please', NOW - DAY, [{ name: 'From', value: 'lee@buyer.example' }]),
    msg('multiple', 'lee@buyer.example, Sam <sam@buyer.example>', 'Yes, please', NOW - DAY),
    { ...msg('undated', 'sam@buyer.example', 'Yes, please', NOW - DAY), internalDate: undefined },
  ] }
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(threads) })
  assert.deepEqual([r.error, r.consents, r.reviews], [undefined, 0, 4])
})

test('a bounce for another recipient in the same thread is correlated before it is marked read (#2258)', async () => {
  const db = await setup()
  const earlier = sentLead(db, 'sam@buyer.example')
  const newer = sentLead(db, 'lee@buyer.example', NOW - 2 * DAY)
  db.prepare('UPDATE outreach_messages SET thread_id = ? WHERE id = ?').run(earlier.thread, newer.mid)
  const notice = sameThreadDsn('bounce', { recipient: 'sam@buyer.example', at: NOW - DAY, ref: `<dazl.${earlier.mid}@acme.example>` })
  const env = { ...genv, REPLY_SYNC_MAX_THREADS: '1' }
  const r = await syncReplies(db, 'A', { env, master, now: NOW, fetchImpl: gmail({ [earlier.thread]: [notice] }) })
  assert.deepEqual([r.error, r.bounces, r.reviews], [undefined, 1, 0])
  assert.deepEqual(db.prepare('SELECT lead_id, outreach_message_id FROM inbound_messages').get(),
    { lead_id: earlier.lead, outreach_message_id: earlier.mid })
  assert.equal(isSuppressed(db, 'A', 'sam@buyer.example'), true)
  assert.equal(isSuppressed(db, 'A', 'lee@buyer.example'), false)
})

test('a recent delivery notice identifies its exact earlier send outside the thread read window (#2258)', async () => {
  const db = await setup()
  const earlier = sentLead(db, 'sam@buyer.example', NOW - 121 * DAY)
  const recent = sentLead(db, 'lee@buyer.example', NOW - 2 * DAY)
  db.prepare('UPDATE outreach_messages SET thread_id = ? WHERE id = ?').run(recent.thread, earlier.mid)
  const notice = sameThreadDsn('late-bounce', { recipient: 'sam@buyer.example', at: NOW - DAY, ref: `<dazl.${earlier.mid}@acme.example>` })
  const opts = { env: genv, master, now: NOW, fetchImpl: gmail({ [recent.thread]: [notice] }) }
  const r = await syncReplies(db, 'A', opts)
  assert.deepEqual([r.error, r.threads, r.bounces, r.reviews], [undefined, 1, 1, 0])
  assert.deepEqual(db.prepare('SELECT lead_id, outreach_message_id FROM inbound_messages').get(),
    { lead_id: earlier.lead, outreach_message_id: earlier.mid })
  assert.equal(isSuppressed(db, 'A', 'sam@buyer.example'), true)
  assert.equal(isSuppressed(db, 'A', 'lee@buyer.example'), false)
  assert.equal((await syncReplies(db, 'A', opts)).bounces, 0)
})

test('a trailing mailbox comment does not hide an explicit opt-out or authorize contact (#2258)', async () => {
  const db = await setup()
  const p = sentLead(db, 'sam@buyer.example')
  const author = 'Sam <sam@buyer.example> (Sales)'
  const threads = { [p.thread]: [
    msg('comment-interest', author, 'Yes, please', NOW - DAY),
    msg('comment-stop', author, 'Please unsubscribe me', NOW - 60),
  ] }
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(threads) })
  assert.deepEqual([r.error, r.consents, r.optOuts], [undefined, 0, 1])
  assert.equal(isSuppressed(db, 'B', 'sam@buyer.example'), true)
})

test('honor an exact older opt-out found in the current thread without reading older threads (#2258)', async () => {
  const db = await setup()
  const older = sentLead(db, 'sam@buyer.example', NOW - 121 * DAY)
  const recent = sentLead(db, 'lee@buyer.example', NOW - 2 * DAY)
  db.prepare('UPDATE outreach_messages SET thread_id = ? WHERE id = ?').run(recent.thread, older.mid)
  const ref = [{ name: 'In-Reply-To', value: `<dazl.${older.mid}@acme.example>` }]
  const threads = { [recent.thread]: [
    msg('before', 'sam@buyer.example', 'Please unsubscribe me', NOW - 122 * DAY, ref),
    msg('old-interest', 'sam@buyer.example', 'Yes, please', NOW - 4 * DAY, ref),
    msg('old-stop', 'sam@buyer.example', 'Please unsubscribe me', NOW - 3 * DAY, ref),
  ] }
  const opts = { env: genv, master, now: NOW, fetchImpl: gmail(threads) }
  const r = await syncReplies(db, 'A', opts)
  assert.deepEqual([r.error, r.threads, r.consents, r.optOuts], [undefined, 1, 0, 1])
  assert.deepEqual(db.prepare('SELECT gmail_id, outreach_message_id FROM inbound_messages').all(),
    [{ gmail_id: 'old-stop', outreach_message_id: older.mid }])
  assert.equal(isSuppressed(db, 'B', 'sam@buyer.example'), true)
  assert.equal(isSuppressed(db, 'A', 'lee@buyer.example'), false)
  assert.equal((await syncReplies(db, 'A', opts)).optOuts, 0)
})

test('a failed opt-out write leaves the reply available to retry before the next send (#2258)', async () => {
  const db = await setup()
  const p = sentLead(db, 'sam@buyer.example')
  const opts = { env: genv, master, now: NOW, fetchImpl: gmail({ [p.thread]: [msg('unsub', 'sam@buyer.example', 'Please unsubscribe me', NOW - DAY)] }) }
  db.exec("CREATE TRIGGER block_optout BEFORE INSERT ON suppressions BEGIN SELECT RAISE(ABORT, 'write unavailable'); END")
  assert.equal((await syncReplies(db, 'A', opts)).error, 'reply_sync_failed')
  db.exec('DROP TRIGGER block_optout')
  assert.equal((await syncReplies(db, 'A', opts)).optOuts, 1)
  assert.equal(isSuppressed(db, 'A', 'sam@buyer.example'), true)
})

test('an unrelated mailbox on the same domain cannot authorize automated follow-ups (#2258)', async () => {
  const db = await setup()
  const p = sentLead(db, 'sam@buyer.example')
  const threads = { [p.thread]: [msg('cc', 'lee@buyer.example', 'Sounds good, send me more info', NOW - DAY)] }
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(threads) })
  assert.deepEqual([r.consents, r.reviews], [0, 1])
  assert.equal(hasConsent(db, 'A', 'lee@buyer.example', 'email', 'followup', NOW), false)
  assert.equal(hasConsent(db, 'A', 'sam@buyer.example', 'email', 'followup', NOW), false)
  assert.deepEqual(db.prepare('SELECT classification FROM inbound_messages').get(), { classification: 'uncertain' })
})

test('earlier mail, sent aliases and unsent drafts never count as replies (#2258)', async () => {
  const db = await setup()
  const p = sentLead(db, 'sam@buyer.example')
  const threads = { [p.thread]: [
    msg('history', 'sam@buyer.example', 'Please unsubscribe me', NOW - 5 * DAY),
    { ...msg('alias', 'other@acme.example', 'Please unsubscribe me', NOW - DAY), labelIds: ['SENT'] },
    { ...msg('draft', 'other@acme.example', 'Please unsubscribe me', NOW - DAY), labelIds: ['DRAFT'] },
  ] }
  const r = await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail(threads) })
  assert.deepEqual([r.error, r.replies, r.optOuts], [undefined, 0, 0])
  assert.equal(isSuppressed(db, 'A', 'sam@buyer.example'), false)
  assert.equal(db.prepare('SELECT 1 FROM inbound_messages').get(), undefined)
})

const flags = { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1' }
function sendSpy() { const sent: { raw: string; thread?: string }[] = []; return { sent, sendFn: (async (_t: string, raw: string, _f: unknown, thread?: string) => { sent.push({ raw, thread }); return { id: 'f1' } }) as never } }
const base = (over: object = {}) => ({ flags, env: genv, master, now: NOW, baseUrl: 'https://app.test', fetchImpl: gmail({}), ...over })

async function interested(db: Database.Database, to = 'p@one.example', repliedAt = NOW - 4 * DAY) {
  const s = sentLead(db, to)
  await syncReplies(db, 'A', { env: genv, master, now: NOW, fetchImpl: gmail({ [s.thread]: [msg('r' + s.mid, to, 'Interested, tell me more', repliedAt)] }) })
  return s
}

test('follow-ups: off by default, then only for opted-in repliers, after the quiet gap, threaded, with unsubscribe', async () => {
  const db = await setup(); const s = await interested(db); const { sent, sendFn } = sendSpy()
  assert.equal((await runFollowups(db, 'A', 'Acme', base({ sendFn }))).stopped, 'followups_off')
  setFollowups(db, 'A', true)
  const r = await runFollowups(db, 'A', 'Acme', base({ sendFn }))
  assert.equal(r.sent, 1); assert.equal(sent[0].thread, s.thread)
  const mime = Buffer.from(sent[0].raw, 'base64url').toString()
  assert.match(mime, /In-Reply-To: <dazl\./); assert.match(mime, /List-Unsubscribe:/); assert.match(mime, /Subject: Re: Quick question/)
  assert.equal((await runFollowups(db, 'A', 'Acme', base({ sendFn }))).sent, 0) // gap not reached for step 2
  assert.equal((await runFollowups(db, 'A', 'Acme', base({ sendFn, now: NOW + 6 * DAY }))).sent, 1)
  assert.equal((await runFollowups(db, 'A', 'Acme', base({ sendFn, now: NOW + 30 * DAY }))).sent, 0) // max 2
  assert.equal(sent.length, 2)
})

test('follow-ups never go to people without consent, who opted out, whose consent expired, or after a new reply', async () => {
  const db = await setup(); setFollowups(db, 'A', true); const { sent, sendFn } = sendSpy()
  const s1 = sentLead(db, 'cold@one.example'); db.prepare('UPDATE followup_threads SET last_lead_reply_at = ? WHERE thread_id = ?').run(NOW - 4 * DAY, s1.thread) // no ledger row
  await interested(db, 'ok@two.example'); await interested(db, 'out@three.example'); await interested(db, 'old@four.example'); await interested(db, 'again@five.example')
  revokeAll(db, 'A', 'out@three.example', 'opt_out', NOW)
  db.prepare("UPDATE consent_ledger SET expires_at = ? WHERE contact = 'old@four.example'").run(NOW - 1)
  db.prepare("UPDATE followup_threads SET followups_sent = 1, last_followup_at = ?, last_lead_reply_at = ? WHERE to_email = 'again@five.example'").run(NOW - 10 * DAY, NOW - 1 * DAY)
  const r = await runFollowups(db, 'A', 'Acme', base({ sendFn, now: NOW + 6 * DAY }))
  assert.equal(r.sent, 1); assert.ok(Buffer.from(sent[0].raw, 'base64url').toString().includes('To: ok@two.example'))
})

test('follow-ups obey pause, the operator kill switch, the shared daily cap, and an unsubscribe between runs', async () => {
  const db = await setup(); await interested(db, 'a@one.example'); await interested(db, 'b@two.example'); setFollowups(db, 'A', true); const { sent, sendFn } = sendSpy()
  assert.equal((await runFollowups(db, 'A', 'Acme', base({ sendFn, flags: { ...flags, AUTOPILOT_KILL: '1' } }))).stopped, 'not_available')
  db.prepare('UPDATE autopilot_settings SET daily_cap = 1').run()
  const r = await runFollowups(db, 'A', 'Acme', base({ sendFn }))
  assert.equal(r.sent, 1); assert.equal(r.stopped, 'daily_cap')
  db.prepare('UPDATE autopilot_settings SET paused = 1').run()
  assert.equal((await runFollowups(db, 'A', 'Acme', base({ sendFn, now: NOW + 6 * DAY }))).stopped, 'autopilot_off')
  assert.equal(sent.length, 1); assert.equal(getState(db, 'A').paused, true)
  assert.ok(recentAutopilotAudit(db, 'A').some(a => a.action === 'followup_sent'))
})

test('an uncertain follow-up send pauses autopilot', async () => {
  const db = await setup(); await interested(db); setFollowups(db, 'A', true)
  const r = await runFollowups(db, 'A', 'Acme', base({ sendFn: (async () => { throw new Error('network') }) as never }))
  assert.equal(r.stopped, 'uncertain_send'); assert.equal(getState(db, 'A').paused, true)
  assert.match(followupText(0, { company: 'C', name: 'Pat Q', signal: 's', source_url: 'https://x.example' }, 'Acme'), /^Hi Pat,/)
})

test('inboxPage: one row per thread, its deciding reply joined to lead company and follow-up state, tenant-scoped', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  const jobId = createJob(db, 'A', { business_name: 'B', industry: 'I', location: 'L' })
  db.prepare("UPDATE scan_jobs SET status='running' WHERE id = ?").run(jobId)
  db.prepare("INSERT INTO leads (id, scan_job_id, name, company, signal, source_url) VALUES ('lead1', ?, 'Ada', 'Acme Co', 'hiring', 'https://x.com/1')").run(jobId)
  // Test baseline is explicitly human-reviewed; no machine timing inference.
  db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE confidence IS NOT NULL AND evidence_excerpt IS NOT NULL").run()
  const ins = "INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at) VALUES (?, 'A', 't1', 'lead1', 'ada@acme.example', ?, ?, ?)"
  db.prepare(ins).run('g1', 'yes, tell me more about pricing', 'positive', NOW - 100)
  db.prepare(ins).run('g2', 'not interested, thanks', 'negative', NOW - 50)
  db.prepare("INSERT INTO followup_threads (tenant_id, thread_id, lead_id, to_email, root_message_id, last_activity_at, followups_sent, stopped) VALUES ('A', 't1', 'lead1', 'ada@acme.example', 'root', ?, 1, NULL)").run(NOW - 90)
  db.prepare("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at) VALUES ('g3', 'B', 't9', NULL, 'x@y.example', 'hi', 'other', ?)").run(NOW)
  const { threads: rows } = await inboxPage(db, 'A')
  assert.equal(rows.length, 1) // one thread; tenant B's row is invisible
  assert.equal(rows[0].gmail_id, 'g2') // the newest reply decides: the later "no" closes the earlier "yes"
  assert.equal(rows[0].replies, 2)
  assert.equal(rows[0].company, 'Acme Co')
  assert.equal(rows[0].lead_name, 'Ada')
  assert.equal(rows[0].followups_sent, 1)
  assert.equal(rows[0].stopped, null)
  assert.equal(rows[0].needs_owner, false)
})

test('threadMessages: original outreach and replies interleave oldest-first; another tenant sees nothing', async () => {
  const db = await setup()
  const { lead, mid, thread } = sentLead(db, 'sam@northside.example')
  db.prepare("INSERT INTO followup_threads (tenant_id, thread_id, lead_id, to_email, root_message_id, last_activity_at, last_lead_reply_at) VALUES ('A', ?, ?, ?, ?, ?, ?)").run(thread, lead, 'sam@northside.example', mid, NOW - 4 * DAY, NOW - DAY)
  db.prepare("INSERT INTO followup_messages (tenant_id, thread_id, step, status, created_at) VALUES ('A', ?, 0, 'sent', ?)").run(thread, NOW - 2 * DAY)
  db.prepare("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at) VALUES ('g-r1', 'A', ?, ?, 'sam@northside.example', 'Sounds good, tell me more', 'positive', ?)").run(thread, lead, NOW - DAY)
  const t = await threadMessages(sqliteDb(db), 'A', thread)
  assert.deepEqual(t.map(m => m.kind), ['original', 'followup', 'reply'])
  assert.equal(t[0].dir, 'out'); assert.equal(t[0].subject, 'Quick question')
  assert.equal(t[1].subject, 'Follow-up 1')
  assert.equal(t[2].dir, 'in'); assert.equal(t[2].classification, 'positive')
  assert.deepEqual(await threadMessages(sqliteDb(db), 'B', thread), []) // tenant isolation
})

test('booking link: https-only, stored on sender settings, lands in follow-up text only when set', async () => {
  const db = await setup()
  assert.throws(() => cleanBookingUrl('http://cal.com/pat'), /bad_booking_url/)
  assert.throws(() => cleanBookingUrl('javascript:alert(1)'), /bad_booking_url/)
  assert.equal(cleanBookingUrl(''), '')
  saveSettings(db, 'A', { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1', booking_url: 'https://cal.com/pat/15min' })
  assert.equal(getSettings(db, 'A')?.booking_url, 'https://cal.com/pat/15min')
  const lead = { company: 'Northside', name: 'Sam Lee', signal: 'Hiring roofers', source_url: 'https://n.example/a' }
  assert.ok(followupText(0, lead, 'Acme', 'https://cal.com/pat/15min').includes('https://cal.com/pat/15min'))
  assert.ok(followupText(1, lead, 'Acme', 'https://cal.com/pat/15min').includes('https://cal.com/pat/15min'))
  assert.ok(!followupText(0, lead, 'Acme').includes('cal.com'))
  saveSettings(db, 'A', { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1', booking_url: '' })
  assert.equal(getSettings(db, 'A')?.booking_url, null) // cleared
})
test('a send-only grant connects without error and reply reading stays off', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db)
  // The connect requests send only (#1603), so the granted scope has no read access.
  const state = new URL(startOAuth(db, 'A', { env: genv, now: NOW })).searchParams.get('state')!
  const r = await completeOAuth(db, 'A', 'c', state, { env: genv, master, now: NOW, fetchImpl: (async () => json({ refresh_token: 'rt', scope: SEND, id_token: idToken('me@acme.example') })) as unknown as typeof fetch })
  assert.equal(r.email, 'me@acme.example')
  const acc = db.prepare('SELECT status, read_granted FROM gmail_accounts WHERE tenant_id = ?').get('A') as { status: string; read_granted: number }
  assert.deepEqual(acc, { status: 'active', read_granted: 0 })
  // Reading stays off even if the in-app notice was accepted: read_granted is the gate.
  acceptReadConsent(db, 'A')
  const sync = await syncReplies(db, 'A', { env: genv, master, now: NOW })
  assert.equal(sync.error, 'reading_not_enabled')
  assert.equal(sync.threads, 0)
})

test('held lead cannot receive warm followups',async()=>{
 const db=await setup(),s=await interested(db),{sent,sendFn}=sendSpy()
 setFollowups(db,'A',true)
 db.prepare('UPDATE leads SET fit=0,intent=NULL WHERE id=?').run(s.lead)
 assert.equal((await runFollowups(db,'A','Acme',base({sendFn}))).sent,0)
 assert.equal(sent.length,0)
})

test('reply capture stores the actual root outreach message link, not a guessed signal conversion', async () => {
  const db = await setup(); const s = sentLead(db,'p@one.example')
  await syncReplies(db,'A',{env:genv,master,now:NOW,fetchImpl:gmail({[s.thread]:[msg('linked-reply','p@one.example','Who is this?',NOW-1)]})})
  const row = db.prepare('SELECT outreach_message_id,lead_id,classification FROM inbound_messages WHERE gmail_id=?').get('linked-reply') as { outreach_message_id: unknown; lead_id: unknown; classification: unknown } | undefined
  assert.deepEqual(row,{outreach_message_id:s.mid,lead_id:s.lead,classification:'other'})
})

test('warm follow-up: an unverifiable handoff is uncertain, pauses autopilot, stores no provider id and is never retried', async () => {
  for (const bad of [undefined, null, {}, { id: '' }, { id: '   ' }, { id: 7 }, { id: ['x'] }, { threadId: 'th1' }]) {
    const db = await setup(); await interested(db); setFollowups(db, 'A', true)
    let calls = 0
    const sendFn = (async () => { calls++; return bad }) as never
    const r = await runFollowups(db, 'A', 'Acme', base({ sendFn }))
    assert.equal(r.stopped, 'uncertain_send', JSON.stringify(bad)); assert.equal(getState(db, 'A').paused, true)
    const f = db.prepare('SELECT status, gmail_id FROM followup_messages').get() as { status: string; gmail_id: string | null }
    assert.equal(f.status, 'uncertain'); assert.ok(!f.gmail_id)
    assert.equal((await runFollowups(db, 'A', 'Acme', base({ sendFn }))).sent, 0)
    assert.equal(calls, 1)
  }
})
