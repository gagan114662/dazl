import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { setScanDb } from './sequence-route-db.ts'
import { migrateScan } from '../../lib/scan/store.ts'
import { migrateOutreach } from '../../lib/outreach/store.ts'
import { migrateAutopilot } from '../../lib/outreach/autopilot.ts'
import { migrateLedger } from '../../lib/outreach/ledger.ts'
import { migrateReplies } from '../../lib/outreach/replies.ts'
import { migrateSequences } from '../../lib/outreach/sequences.ts'
import { migrateSchedulerRuns } from '../../lib/ops/scheduler-runs.ts'
import { GET, POST } from '../../app/api/outreach/sequences/route.ts'
import { setup as mailboxWorkspace, connect, MAILBOX } from './imap-mailbox.ts'
import { acceptReadConsent } from '../../lib/outreach/replies.ts'
import { NextRequest } from 'next/server'

// Real GET route; the stubbed requireUser is tenant 'A'. No network, no provider.
globalThis.fetch = (async (u: unknown) => { throw new Error('Unexpected network attempt: ' + String(u)) }) as typeof fetch
type Resp = { sequences: { id: string }[]; scheduler: string; gates: { id: string; ok: boolean; scope: string }[] }
const get = async () => { const r = await GET(); assert.equal(r.status, 200); return await r.json() as Resp }
const row = (db: Database.Database, tenant: string, id: string) =>
  db.prepare("INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body,status) VALUES (?,?,?,?,?,?,'uncertain')").run(id, tenant, 'l' + id, 'x@example.test', 's', 'This is a synthetic body for the route test.')

test('GET returns scheduler and account-scoped gates; another tenant uncertain send does not leak, own does', async () => {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db); migrateSequences(db); migrateSchedulerRuns(db)
  setScanDb(db)
  delete process.env.SEQUENCES_ENABLED; delete process.env.AUTOPILOT_KILL
  assert.equal((await get()).scheduler, 'operator_off')
  process.env.SEQUENCES_ENABLED = '1'
  const b = await get()
  assert.equal(b.scheduler, 'configured_on')
  assert.deepEqual(b.gates.map(g => [g.id, g.scope]), [['gmail', 'account'], ['read_consent', 'account'], ['sender_identity', 'account'], ['uncertain_send', 'account']])
  row(db, 'B', 'b1')
  assert.equal((await get()).gates.find(g => g.id === 'uncertain_send')!.ok, true, 'tenant B uncertain row must not block tenant A')
  row(db, 'A', 'a1')
  assert.equal((await get()).gates.find(g => g.id === 'uncertain_send')!.ok, false, 'own uncertain row blocks')
  process.env.AUTOPILOT_KILL = '1'
  assert.equal((await get()).scheduler, 'kill_switch')
})

// Intent: a confirmation of passed-over mail is bound to what the page showed (review of the unread-message hold).
test('POST unread_checked answers 409 and records nothing for a stale mailbox, count or set, and records the current page', async () => {
  const db = mailboxWorkspace()
  await connect(db)
  acceptReadConsent(db, 'A')
  setScanDb(db)
  process.env.SEQUENCES_ENABLED = '1'
  const note = (id: string) => db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES (?, 'A', 'imap_message_unreadable', 'one message was too large', ?, 1800000000)").run(id, MAILBOX.username)
  const post = async (body: unknown) => POST(new NextRequest('https://app.test/api/outreach/sequences', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  const confirmed = () => (db.prepare("SELECT count(*) AS n FROM autopilot_audit WHERE action = 'imap_unread_checked'").get() as { n: number }).n
  db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status, created_at) VALUES ('set1', 'A', 'l1', 'm1', 'x@example.test', 'active', 1800000000)").run()
  note('u1')
  // the page showed one note, then a second one arrived
  note('u2')
  const stale = await post({ action: 'unread_checked', mailbox: MAILBOX.username, count: 1, ids: ['set1'] })
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { error: 'unread_changed' })
  assert.equal(confirmed(), 0)
  const other = await post({ action: 'unread_checked', mailbox: 'sam@acme.example', count: 2, ids: ['set1'] })
  assert.equal(other.status, 409)
  assert.equal(confirmed(), 0)
  // one listed set and one unlisted set: the whole confirmation is refused, so the listed set is not written first
  const unlisted = await post({ action: 'unread_checked', mailbox: MAILBOX.username, count: 2, ids: ['set1', 'not-a-listed-set'] })
  assert.equal(unlisted.status, 409)
  assert.equal(confirmed(), 0)
  // the current page, naming the listed set, is recorded for that set
  const ok = await post({ action: 'unread_checked', mailbox: MAILBOX.username, count: 2, ids: ['set1'] })
  assert.equal(ok.status, 200)
  assert.equal(confirmed(), 1)
})

const seqRow = (db: Database.Database) => db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status, created_at) VALUES (?, 'A', ?, ?, 'x@example.test', ?, ?)")
const unreadNote = (db: Database.Database) => db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES ('u1', 'A', 'imap_message_unreadable', 'one message was too large', ?, 1800000100)").run(MAILBOX.username.toLowerCase())
const ready = async () => { const db = mailboxWorkspace(); await connect(db); acceptReadConsent(db, 'A'); migrateSchedulerRuns(db); setScanDb(db); return db }
const postChecked = (body: unknown) => POST(new NextRequest('https://app.test/api/outreach/sequences', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))

// Intent: Gmail-only workspaces keep the list as it was, and no set a person acts on is hidden by the unread-review order.
test('a workspace with no passed-over message lists newest first, so the newest draft and an email-done set stay on the page', async () => {
  const db = await ready()
  const ins = seqRow(db)
  for (let i = 0; i < 200; i++) ins.run(`appr${i}`, `l${i}`, `m${i}`, 'approved', 1800000000 + i)
  ins.run('newest-done', 'ld', 'md', 'done', 1800009998)
  ins.run('newest-draft', 'lr', 'mr', 'draft', 1800009999)
  const listed = (await get()).sequences.map(s => s.id)
  assert.equal(listed.length, 200)
  assert.deepEqual(listed.slice(0, 2), ['newest-draft', 'newest-done'])
})

test('once a message was passed over, open sets come first but an email-done set is still listed above older open ones', async () => {
  const db = await ready()
  unreadNote(db)
  const ins = seqRow(db)
  for (let i = 0; i < 200; i++) ins.run(`appr${i}`, `l${i}`, `m${i}`, 'approved', 1800000000 + i)
  for (let i = 0; i < 5; i++) ins.run(`stopped${i}`, `ls${i}`, `ms${i}`, 'stopped', 1800009000 + i)
  ins.run('newest-done', 'ld', 'md', 'done', 1800009998)
  ins.run('newest-draft', 'lr', 'mr', 'draft', 1800009999)
  const listed = (await get()).sequences.map(s => s.id)
  assert.deepEqual(listed.slice(0, 2), ['newest-draft', 'newest-done'])
  assert.ok(!listed.some(id => id.startsWith('stopped')), 'stopped history comes after the 200 open sets')
})

test('POST confirms a set the page shows over stopped history and refuses an off-page stopped row without writing', async () => {
  const db = await ready()
  unreadNote(db)
  const ins = seqRow(db)
  ins.run('open-old', 'lo', 'mo', 'active', 1800000000)
  for (let i = 0; i < 200; i++) ins.run(`stopped${i}`, `l${i}`, `m${i}`, 'stopped', 1800001000 + i)
  const written = () => (db.prepare("SELECT count(*) AS n FROM autopilot_audit WHERE action = 'imap_unread_checked'").get() as { n: number }).n
  const off = await postChecked({ action: 'unread_checked', mailbox: MAILBOX.username, count: 1, ids: ['open-old', 'stopped0'] })
  assert.equal(off.status, 409)
  assert.equal(written(), 0)
  const ok = await postChecked({ action: 'unread_checked', mailbox: MAILBOX.username, count: 1, ids: ['open-old'] })
  assert.equal(ok.status, 200)
  assert.equal(written(), 1)
})

test('a note left by a mailbox that is no longer the one read does not reorder the list', async () => {
  const db = await ready()
  db.prepare("INSERT INTO autopilot_audit (id, tenant_id, action, detail, message_id, created_at) VALUES ('uold', 'A', 'imap_message_unreadable', 'one message was too large', 'old-mailbox@example.test', 1800000100)").run()
  const ins = seqRow(db)
  for (let i = 0; i < 200; i++) ins.run(`appr${i}`, `l${i}`, `m${i}`, 'approved', 1800000000 + i)
  ins.run('newest-stopped', 'ls', 'ms', 'stopped', 1800009999)
  assert.equal((await get()).sequences[0].id, 'newest-stopped')
  // the same note under the mailbox now read puts open sets first again
  db.prepare("UPDATE autopilot_audit SET message_id = ? WHERE id = 'uold'").run(MAILBOX.username.toLowerCase())
  assert.ok(!(await get()).sequences.some(s => s.id === 'newest-stopped'))
})

test('connecting Gmail while the app-password mailbox and its note stay saved keeps the newest-first list', async () => {
  const db = await ready()
  unreadNote(db)
  const ins = seqRow(db)
  for (let i = 0; i < 200; i++) ins.run(`appr${i}`, `l${i}`, `m${i}`, 'approved', 1800000000 + i)
  ins.run('newest-stopped', 'ls', 'ms', 'stopped', 1800009999)
  assert.ok(!(await get()).sequences.some(s => s.id === 'newest-stopped'), 'while the app-password mailbox sends, open sets come first')
  db.prepare("INSERT INTO gmail_accounts (tenant_id, email, refresh_ct, status) VALUES ('A', 'owner@gmail.example', 'x', 'active')").run()
  assert.equal((await get()).sequences[0].id, 'newest-stopped')
})
