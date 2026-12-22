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
import { LISTED_SEQUENCES_SQL } from '../../lib/outreach/mailbox.ts'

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

test('the page lists the newest draft above 200 older approved sets, and its list is the one a confirmation may name', async () => {
  const db = mailboxWorkspace()
  await connect(db)
  acceptReadConsent(db, 'A')
  migrateSchedulerRuns(db)
  setScanDb(db)
  const ins = db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status, created_at) VALUES (?, 'A', ?, ?, 'x@example.test', ?, ?)")
  for (let i = 0; i < 200; i++) ins.run(`appr${i}`, `l${i}`, `m${i}`, 'approved', 1800000000 + i)
  ins.run('newest-draft', 'ld', 'md', 'draft', 1800009999)
  const listed = (await get()).sequences.map(s => s.id)
  assert.equal(listed.length, 200)
  assert.ok(listed.includes('newest-draft'))
  assert.deepEqual(listed, (db.prepare(LISTED_SEQUENCES_SQL).all('A') as { id: string }[]).map(r => r.id))
})
