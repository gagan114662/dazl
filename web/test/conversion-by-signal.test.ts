import { migrateConnectors } from '../lib/connectors/store.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { pgDb, sqliteDb } from '../lib/db/client.ts'
import { runPgMigrations } from '../lib/db/migrate-pg.ts'
import { freshSchema, pgSkip, PG_URL } from './helpers/pg-test.ts'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateReplies } from '../lib/outreach/replies.ts'
import { snapshotSignalContext } from '../lib/outreach/attribution.ts'
import { migrateCalcom } from '../lib/calcom/index.ts'
import { conversionBySignal, conversionReport, conversionCsv, conversionNote, MIN_SAMPLE } from '../lib/outreach/conversion.ts'

// Local synthetic fixture (throwaway :memory: DB). Not live data, not a measurement of any real tenant.
function setup() {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateReplies(db); migrateCalcom(db)
  return db
}
let n = 0
function lead(db: Database.Database, tenant: string, kind: string | null, source: string | null, stage: string | null = null) {
  const job = createJob(db, tenant, { business_name: 'S', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(job)
  const id = `l${++n}`
  db.prepare("INSERT INTO leads (id,scan_job_id,company,signal,source_url,signal_kind,source_kind,stage) VALUES (?,?,?,?,?,?,?,?)").run(id, job, `Co${n}`, 'sig', 'https://x.invalid/p', kind, source, stage)
  return id
}
function msg(db: Database.Database, tenant: string, leadId: string, status: string, snapshot = true) {
  const id = `m${++n}`
  db.prepare("INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body,status) VALUES (?,?,?,?,?,?,?)").run(id, tenant, leadId, `${id}@x.invalid`, 'Hello', 'A message long enough to be valid', status)
  if (snapshot) snapshotSignalContext(db, tenant, id, 100)
  return id
}
const reply = (db: Database.Database, tenant: string, m: string, cls: string) =>
  db.prepare("INSERT INTO inbound_messages (gmail_id,tenant_id,thread_id,lead_id,from_email,excerpt,classification,received_at,outreach_message_id) VALUES (?,?,?,?,?,?,?,?,?)").run(`g${++n}`, tenant, `t${n}`, 'x', 'a@x.invalid', 'short', cls, 200, m)

test('rates per signal kind and source: denominator is sent messages only, zeros are real zeros', async () => {
  const db = setup()
  const h1 = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent')
  const h2 = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent')
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent')
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'draft')            // not sent: not in denominator
  msg(db, 'A', lead(db, 'A', 'funding', 'rss'), 'sent')              // sent, no reply: a real zero
  reply(db, 'A', h1, 'positive'); reply(db, 'A', h1, 'other')        // two inbound on one message: counted once
  reply(db, 'A', h2, 'auto')                                         // auto reply is not a reply
  const rows = (await conversionBySignal(sqliteDb(db), 'A'))
  const hiring = rows.find(r => r.signal_kind === 'hiring' && r.source_kind === 'query')!
  assert.deepEqual([hiring.sent, hiring.replied, hiring.interested, hiring.booked], [3, 1, 1, 0])
  assert.equal(hiring.reply_rate, 1 / 3)
  const funding = rows.find(r => r.signal_kind === 'funding')!
  assert.deepEqual([funding.sent, funding.replied, funding.interested, funding.booked, funding.reply_rate], [1, 0, 0, 0, 0])
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(r => r.signal_kind), ['hiring', 'funding'] ) // ranked by reply rate, then sent
})

test('opt-out, negative and other count as replies; bounce, soft_bounce and auto do not; negative is not interested', async () => {
  const db = setup()
  const ids = ['opt_out', 'negative', 'other', 'bounce', 'soft_bounce', 'auto'].map(c => { const m = msg(db, 'A', lead(db, 'A', 'k', 's'), 'sent'); reply(db, 'A', m, c); return m })
  const r = (await conversionBySignal(sqliteDb(db), 'A'))[0]
  assert.deepEqual([r.sent, r.replied, r.interested], [6, 3, 0])
  assert.equal(ids.length, 6)
})

test('booked needs a matched booking recorded at or after the send; earlier bookings, drafts and unlinked bookings do not count', async () => {
  const db = setup()
  const book = (leadId: string, uid: string, at: number) => db.prepare("INSERT INTO calcom_bookings (tenant_id,booking_uid,attendee_email,lead_id,created_at) VALUES ('A',?,?,?,?)").run(uid, `${uid}@x.invalid`, leadId, at)
  const sendAt = (m: string, at: number) => db.prepare('UPDATE outreach_messages SET sent_at = ? WHERE id = ?').run(at, m)
  const l1 = lead(db, 'A', 'k', 's'), l2 = lead(db, 'A', 'k', 's'), l3 = lead(db, 'A', 'k', 's'), l4 = lead(db, 'A', 'k', 's')
  const m1 = msg(db, 'A', l1, 'sent'); sendAt(m1, 1000); book(l1, 'u1', 2000); book(l1, 'u1b', 3000) // two bookings, one lead: counted once
  const m2 = msg(db, 'A', l2, 'sent'); sendAt(m2, 1000); book(l2, 'u2', 500)   // booked before the email: not attributed
  const m3 = msg(db, 'A', l3, 'sent')                                         // no sent_at: cannot order, not counted
  book(l3, 'u3', 5000)
  msg(db, 'A', l4, 'draft'); book(l4, 'u4', 5000)                              // draft: not in the denominator
  db.prepare("UPDATE leads SET stage='booked_call' WHERE id IN (?,?,?)").run(l2, l3, l4)  // stage alone never counts
  const r = (await conversionBySignal(sqliteDb(db), 'A'))[0]
  assert.deepEqual([r.sent, r.booked], [3, 1])
  void m3
})

test('one signal snapshot per message: later tag changes do not move a message, and a multi-signal lead is counted once', async () => {
  const db = setup()
  const l = lead(db, 'A', 'hiring', 'query')
  db.prepare("UPDATE leads SET signals = '[\"hiring\",\"funding\",\"launch\"]' WHERE id = ?").run(l)
  const m = msg(db, 'A', l, 'sent'); reply(db, 'A', m, 'positive')
  db.prepare("UPDATE leads SET signal_kind = 'funding', source_kind = 'rss' WHERE id = ?").run(l) // naive current-tag grouping would now put it under funding
  const rows = (await conversionBySignal(sqliteDb(db), 'A'))
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].signal_kind, rows[0].source_kind, rows[0].sent, rows[0].replied], ['hiring', 'query', 1, 1])
})

test('cross-tenant foreign links are never attributed: B reply or booking pointing at A message, and B message pointing at A lead', async () => {
  const db = setup()
  const la = lead(db, 'A', 'hiring', 'query')
  const ma = msg(db, 'A', la, 'sent'); db.prepare('UPDATE outreach_messages SET sent_at = 1000 WHERE id = ?').run(ma)
  db.prepare("INSERT INTO inbound_messages (gmail_id,tenant_id,thread_id,lead_id,from_email,excerpt,classification,received_at,outreach_message_id) VALUES ('gx','B','tx','x','a@x.invalid','short','positive',200,?)").run(ma)           // B-tenant reply row naming A's message
  db.prepare("INSERT INTO calcom_bookings (tenant_id,booking_uid,attendee_email,lead_id,created_at) VALUES ('B','ub','b@x.invalid',?,5000)").run(la) // B booking naming A's lead
  const a = (await conversionBySignal(sqliteDb(db), 'A'))
  assert.deepEqual([a[0].sent, a[0].replied, a[0].interested, a[0].booked], [1, 0, 0, 0])
  assert.deepEqual((await conversionBySignal(sqliteDb(db), 'B')), [])
  // A B-tenant message that names A's lead does not borrow A's booking either
  db.prepare("INSERT INTO calcom_bookings (tenant_id,booking_uid,attendee_email,lead_id,created_at) VALUES ('A','ua','a@x.invalid',?,5000)").run(la)
  const mb = `m${++n}`
  db.prepare("INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body,status,sent_at) VALUES (?,?,?,?,?,?,'sent',1000)").run(mb, 'B', la, 'b@x.invalid', 'Hello', 'A message long enough to be valid')
  const b = (await conversionBySignal(sqliteDb(db), 'B'))
  assert.deepEqual([b[0].sent, b[0].booked, b[0].signal_kind], [1, 0, null])
})

test('sent messages without a stored signal context fall in an explicit unknown bucket, never guessed', async () => {
  const db = setup()
  const m = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent', false)
  reply(db, 'A', m, 'positive')
  const rows = (await conversionBySignal(sqliteDb(db), 'A'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].signal_kind, null); assert.equal(rows[0].source_kind, null)
  assert.deepEqual([rows[0].sent, rows[0].replied, rows[0].interested], [1, 1, 1])
})

test('tenant isolated: B sees none of A, and a tenant with no sends gets an empty list, not invented rows', async () => {
  const db = setup()
  const m = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent'); reply(db, 'A', m, 'positive')
  assert.deepEqual((await conversionBySignal(sqliteDb(db), 'B')), [])
  msg(db, 'B', lead(db, 'B', 'funding', 'rss'), 'sent')
  const b = (await conversionBySignal(sqliteDb(db), 'B'))
  assert.equal(b.length, 1); assert.equal(b[0].signal_kind, 'funding'); assert.equal(b[0].replied, 0)
  assert.equal((await conversionBySignal(sqliteDb(db), 'A')).length, 1)
})

test('test-mode messages are excluded from the denominator', async () => {
  const db = setup()
  const m = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent')
  db.prepare('UPDATE outreach_messages SET test = 1 WHERE id = ?').run(m)
  assert.deepEqual((await conversionBySignal(sqliteDb(db), 'A')), [])
})

test('the unknown bucket always ranks last, even with a higher rate on fewer sends', async () => {
  const db = setup()
  const u = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent', false); reply(db, 'A', u, 'positive')
  msg(db, 'A', lead(db, 'A', 'funding', 'rss'), 'sent')
  assert.deepEqual((await conversionBySignal(sqliteDb(db), 'A')).map(r => r.signal_kind), ['funding', null])
})

test('reply reading off: replied, interested and rate are unknown (null), observed counts are kept, rows rank by sent; on: real values with real zeros', async () => {
  const db = setup()
  const a = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent'); reply(db, 'A', a, 'positive')
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent')
  for (let i = 0; i < 3; i++) msg(db, 'A', lead(db, 'A', 'funding', 'rss'), 'sent')
  const off = await conversionReport(sqliteDb(db), 'A', false)
  assert.equal(off.reply_reading, false)
  assert.deepEqual(off.rows.map(r => r.signal_kind), ['funding', 'hiring'])
  for (const r of off.rows) assert.deepEqual([r.replied, r.interested, r.reply_rate], [null, null, null])
  assert.deepEqual(off.rows.map(r => [r.sent, r.observed_replied, r.observed_interested]), [[3, 0, 0], [2, 1, 1]])
  const on = await conversionReport(sqliteDb(db), 'A', true)
  assert.deepEqual(on.rows.map(r => [r.signal_kind, r.replied, r.reply_rate]), [['hiring', 1, 0.5], ['funding', 0, 0]])
})

// ---- #1591: per 100 approved leads, by signal ----
const many = (db: Database.Database, tenant: string, kind: string, source: string, status: string, count: number) =>
  Array.from({ length: count }, () => msg(db, tenant, lead(db, tenant, kind, source), status))

test('#1591 approved is the denominator: queued, sent, interrupted and stopped-after-approval count; drafts, never-approved skips and test messages do not', async () => {
  const db = setup()
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent')
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'approved')         // approved, waiting to send
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'uncertain')        // approved, the send was interrupted: not counted as sent
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'skipped')          // approved (snapshot), then stopped before sending
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'skipped', false)   // skipped as a draft: the person never approved it
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'draft')            // edited after approval: back to a draft, not approved now
  const t = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'approved')
  db.prepare('UPDATE outreach_messages SET test = 1 WHERE id = ?').run(t)
  msg(db, 'A', lead(db, 'A', 'funding', 'rss'), 'approved')          // approved only: a row with nothing sent yet
  msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'sent', false)      // sent before snapshots existed: approved, signal unknown
  msg(db, 'B', lead(db, 'B', 'hiring', 'query'), 'approved')         // another workspace
  const rows = await conversionBySignal(sqliteDb(db), 'A')
  assert.deepEqual(rows.map(r => [r.signal_kind, r.approved, r.sent, r.reply_rate]), [['hiring', 4, 1, 0], ['funding', 1, 0, null], [null, 1, 1, 0]])
  for (const r of rows) assert.ok(r.approved >= r.sent)
})

test('#1591 delivery notices are not replies: a bounce held for review or unmatched is never counted as replied; opt-outs and confirmed bounces are counted on their own', async () => {
  const db = setup()
  const [a, b, c, d, e] = many(db, 'A', 'hiring', 'query', 'sent', 5)
  reply(db, 'A', a, 'bounce_review'); reply(db, 'A', b, 'bounce_unmatched'); reply(db, 'A', c, 'bounce'); reply(db, 'A', d, 'opt_out'); reply(db, 'A', e, 'positive')
  const queued = msg(db, 'A', lead(db, 'A', 'hiring', 'query'), 'approved')
  reply(db, 'A', queued, 'positive')                                 // a reply tied to a message that was never sent is not a reply to sent mail
  const r = (await conversionBySignal(sqliteDb(db), 'A'))[0]
  assert.deepEqual([r.approved, r.sent, r.replied, r.interested, r.opted_out, r.bounced], [6, 5, 2, 1, 1, 1])
})

test('#1591 small numbers stay counts: no per-100 figure under the minimum, exact figures at it, unknown without reply reading', async () => {
  assert.equal(MIN_SAMPLE, 30)
  const db = setup()
  const big = many(db, 'A', 'hiring', 'query', 'sent', 30)
  many(db, 'A', 'hiring', 'query', 'approved', 10)                   // 40 approved, 30 sent
  for (const m of big.slice(0, 6)) reply(db, 'A', m, 'other')
  for (const m of big.slice(0, 3)) reply(db, 'A', m, 'positive')
  const small = many(db, 'A', 'funding', 'rss', 'sent', 29)          // one short of the minimum, with a perfect reply record
  for (const m of small) reply(db, 'A', m, 'positive')
  many(db, 'A', 'expansion', 'rss', 'approved', 25); many(db, 'A', 'expansion', 'rss', 'sent', 5) // 30 approved, 5 sent
  const on = await conversionReport(sqliteDb(db), 'A', true)
  assert.equal(on.min_sample, 30)
  const pick = (rep: typeof on, k: string) => { const r = rep.rows.find(x => x.signal_kind === k)!; return [r.approved, r.sent, r.sent_per_100_approved, r.replied_per_100_approved, r.interested_per_100_approved, r.booked_per_100_approved] }
  assert.deepEqual(pick(on, 'hiring'), [40, 30, 75, 15, 7.5, 0])
  assert.deepEqual(pick(on, 'funding'), [29, 29, null, null, null, null], '29 of 29 replied is still too few to call a rate')
  assert.deepEqual(pick(on, 'expansion'), [30, 5, 16.7, null, null, null], 'enough approved to say how many were sent, too few sent to say anything about replies')
  const off = await conversionReport(sqliteDb(db), 'A', false)
  assert.deepEqual(pick(off, 'hiring'), [40, 30, 75, null, null, 0], 'replies were not read, so reply figures are unknown, not zero')
  const row = off.rows.find(x => x.signal_kind === 'hiring')!
  assert.deepEqual([row.opted_out, row.bounced], [null, null])
})

test('#1591 the CSV carries the same numbers as the report, says why a figure is missing, and neutralises formula cells', async () => {
  const db = setup()
  const big = many(db, 'A', 'hiring', 'query', 'sent', 30)
  many(db, 'A', 'hiring', 'query', 'approved', 10)
  for (const m of big.slice(0, 6)) reply(db, 'A', m, 'other')
  reply(db, 'A', big[0], 'positive'); reply(db, 'A', big[29], 'opt_out')
  msg(db, 'A', lead(db, 'A', '=cmd', 'rss'), 'sent')
  msg(db, 'A', lead(db, 'A', 'funding_round', 'rss'), 'approved')
  msg(db, 'A', lead(db, 'A', null, null), 'sent')
  const lines = (rep: Awaited<ReturnType<typeof conversionReport>>) => conversionCsv(rep).replace(/^﻿/, '').trimEnd().split('\r\n')
  const on = lines(await conversionReport(sqliteDb(db), 'A', true))
  assert.equal(on[0], 'Signal,Source,Approved,Sent,Sent yourself (replies cannot be read),Replied,Interested (automatic label),Booked,Held,No-show,Cancelled,Opted out,Bounced,Sent per 100 approved,Replied per 100 approved,Interested per 100 approved,Booked per 100 approved,Note')
  assert.deepEqual(on.slice(1), [
    'hiring,query,40,30,0,7,1,0,0,0,0,1,0,75,17.5,2.5,0,',
    "'=cmd,rss,1,1,0,0,0,0,0,0,0,0,0,,,,,Too early to tell: fewer than 30 approved",
    'funding round,rss,1,0,0,0,0,0,0,0,0,0,0,,,,,Too early to tell: fewer than 30 approved',
    'unknown,unknown,1,1,0,0,0,0,0,0,0,0,0,,,,,Too early to tell: fewer than 30 approved',
  ])
  const off = lines(await conversionReport(sqliteDb(db), 'A', false))
  assert.equal(off[1], 'hiring,query,40,30,0,unknown,unknown,0,0,0,0,unknown,unknown,75,,,0,Replies unknown: dazl is not reading replies in every mailbox these emails were sent from')
})

const byHand = (db: Database.Database, ids: string[]) => { for (const id of ids) db.prepare('UPDATE outreach_messages SET sent_manually_at = 150, sent_at = 150 WHERE id = ?').run(id) }

test('#1591 review: mail sent from the person\'s own email app stays in Sent but out of the reply base; with nothing readable, replies are unknown, not zero', async () => {
  const db = setup()
  byHand(db, many(db, 'A', 'hiring', 'query', 'sent', 40))             // a workspace with no mailbox: every send recorded by hand
  const read = many(db, 'A', 'funding', 'rss', 'sent', 30)             // 30 sent through the mailbox, 6 replied
  byHand(db, many(db, 'A', 'funding', 'rss', 'sent', 20))              // and 20 by hand: 50 sent, 50 approved
  for (const m of read.slice(0, 6)) reply(db, 'A', m, 'opt_out')
  byHand(db, many(db, 'A', 'expansion', 'rss', 'sent', 25)); many(db, 'A', 'expansion', 'rss', 'sent', 10) // 35 sent, 10 readable
  const rep = await conversionReport(sqliteDb(db), 'A', true)
  const row = (k: string) => rep.rows.find(x => x.signal_kind === k)!
  const hiring = row('hiring')
  assert.deepEqual([hiring.approved, hiring.sent, hiring.sent_by_hand, hiring.replied, hiring.interested, hiring.opted_out, hiring.bounced, hiring.reply_rate], [40, 40, 40, null, null, null, null, null])
  assert.deepEqual([hiring.sent_per_100_approved, hiring.replied_per_100_approved, hiring.interested_per_100_approved, hiring.booked_per_100_approved], [100, null, null, 0])
  const funding = row('funding')
  assert.deepEqual([funding.sent, funding.sent_by_hand, funding.replied, funding.reply_rate], [50, 20, 6, 0.2], '6 of the 30 that could be read, not 6 of 50')
  assert.deepEqual([funding.replied_per_100_approved, funding.interested_per_100_approved], [20, 0], 'per 100 approved leads whose replies could be read (50 approved less 20 sent by hand)')
  const expansion = row('expansion')
  assert.deepEqual([expansion.sent, expansion.replied, expansion.replied_per_100_approved, expansion.booked_per_100_approved], [35, 0, null, 0], 'only 10 readable sends: a count, no rate')
  const lines = conversionCsv(rep).trimEnd().split('\r\n')
  const note = (k: string) => lines.find(l => l.startsWith(k))!.split(',').slice(-1)[0]
  assert.equal(lines.find(l => l.startsWith('hiring'))!, 'hiring,query,40,40,40,unknown,unknown,0,0,0,0,unknown,unknown,100,,,0,Replies unknown: every email was sent from your own email app where dazl cannot read replies')
  assert.equal(note('expansion'), 'Too early to tell for replies: fewer than 30 sent emails whose replies dazl can read')
  assert.equal(note('funding'), '')
})

test('#1591 review: with enough approved but too few sent, the note names the figures it covers', async () => {
  const db = setup()
  many(db, 'A', 'expansion', 'rss', 'approved', 25); many(db, 'A', 'expansion', 'rss', 'sent', 5)
  const rep = await conversionReport(sqliteDb(db), 'A', true)
  assert.equal(conversionNote(rep.rows[0], rep), 'Too early to tell for replies and bookings: fewer than 30 sent')
  assert.equal(conversionCsv(rep).trimEnd().split('\r\n')[1], 'expansion,rss,30,5,0,0,0,0,0,0,0,0,0,16.7,,,,Too early to tell for replies and bookings: fewer than 30 sent')
})

test('Postgres conversion keeps reply metrics tenant scoped and hides rates without reading consent', { skip: pgSkip }, async () => {
  const { schema, drop } = await freshSchema()
  const db = pgDb({ connectionString: PG_URL!, searchPath: schema, max: 1 })
  try {
    await runPgMigrations(db.pool)
    for (const [id, tenant] of [['mine', 'owner'], ['other', 'neighbor']]) {
      await db.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES (?, ?, 'Seller', 'Services', 'Region', 'running')", [id, tenant])
      await db.run("INSERT INTO leads (id, scan_job_id, company, signal, source_url) VALUES (?, ?, 'Example Business', 'Hiring', 'https://example.test/jobs')", [id, id])
      await db.run("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at) VALUES (?, ?, ?, 'sales@example.test', 'Hello', 'A message long enough to be valid', 'sent', 90)", [id, tenant, id])
    }
    await db.run("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at, outreach_message_id) VALUES ('reply', 'owner', 'thread', 'mine', 'sales@example.test', 'Interested', 'positive', 100, 'mine')")
    await db.run("INSERT INTO calcom_bookings (tenant_id, booking_uid, attendee_email, lead_id, status, created_at) VALUES ('owner', 'booking', 'sales@example.test', 'mine', 'held', 110)")
    // #1591: one more approved lead waiting to send, a draft, and a delivery notice held for review on the neighbor's send
    for (const [id, status] of [['queued', 'approved'], ['unapproved', 'draft']]) {
      await db.run("INSERT INTO leads (id, scan_job_id, company, signal, source_url) VALUES (?, 'mine', 'Example Business', 'Hiring', 'https://example.test/jobs')", [id])
      await db.run("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status) VALUES (?, 'owner', ?, 'sales@example.test', 'Hello', 'A message long enough to be valid', ?)", [id, id, status])
    }
    await db.run("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at, outreach_message_id) VALUES ('notice', 'neighbor', 'notice-thread', 'other', 'sales@example.test', 'dsn status 5.1.1', 'bounce_review', 100, 'other')")
    const owner = await conversionReport(db, 'owner', true)
    assert.deepEqual(owner.rows.map(r => [r.booked, r.held]), [[1, 1]])
    assert.deepEqual(owner.rows.map(r => [r.approved, r.sent, r.opted_out, r.bounced, r.sent_per_100_approved, r.replied_per_100_approved]), [[2, 1, 0, 0, null, null]])
    assert.deepEqual(owner.rows.map(r => [r.sent, r.replied, r.interested, r.reply_rate]), [[1, 1, 1, 1]])
    const hidden = await conversionReport(db, 'owner', false)
    assert.deepEqual(hidden.rows.map(r => [r.sent, r.replied, r.observed_replied, r.reply_rate]), [[1, null, 1, null]])
    const neighbor = await conversionReport(db, 'neighbor', true)
    assert.deepEqual(neighbor.rows.map(r => [r.sent, r.replied, r.interested, r.reply_rate]), [[1, 0, 0, 0]])
    assert.deepEqual(neighbor.rows.map(r => r.approved), [1])
    assert.deepEqual((await conversionReport(db, 'unrelated', true)).rows, [])
  } finally { await db.close(); await drop() }
})
