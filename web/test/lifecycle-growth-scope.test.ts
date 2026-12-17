// A dazl sign-up or conversion stops ONLY dazl's own outreach: the growth workspace named by DAZL_GROWTH_TENANT_ID.
// Every other tenant's cold sequence, warm follow-up and scheduler-held first touch to the same address runs on, and
// no 'converted' hold reaches them (that would tell a customer who has a dazl account). Unset, a conversion stops
// nobody's work, and the event is still recorded. Opt-outs (suppressions) are a separate, unchanged mechanism.
// Synthetic addresses only; no sends (stubbed transport).
import { seedOffers } from './helpers/seed-offer.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateAutopilot, runAutopilot, enable, getState, ATTESTATIONS, CONSENT_VERSION } from '../lib/outreach/autopilot.ts'
import { migrateSequences } from '../lib/outreach/sequences.ts'
import { migrateReplies } from '../lib/outreach/replies.ts'
import { startOAuth, completeOAuth } from '../lib/gmail/oauth.ts'
import { saveSettings, suppress, isSuppressed, type Deps } from '../lib/outreach/service.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { recordLifecycleEvent, recordLifecycleEventDb, activateLifecycleFor, queuePendingLifecycle, conversionBlockedNow, conversionEventFor, growthTenantId } from '../lib/outreach/lifecycle.ts'

const NOW = 1_800_000_000
const G = 'tenant_growth', C = 'tenant_customer'
const EMAIL = 'prospect@corp.example'
const BODY = 'bodybodybodybodybodybody'
const genv = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'cs', PUBLIC_BASE_URL: 'https://app.test' }
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status })
const idToken = (email: string) => 'x.' + Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url') + '.y'
const setGrowth = (v: string | undefined) => { if (v === undefined) delete process.env.DAZL_GROWTH_TENANT_ID; else process.env.DAZL_GROWTH_TENANT_ID = v }

function base() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateSequences(db); migrateReplies(db); seedOffers(db, ['A', G, C])
  return db
}
function mkLead(db: Database.Database, tenant: string, contact: string | null) {
  const job = createJob(db, tenant, { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const id = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence, score) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, job, `Corp ${id.slice(0, 4)}`, contact, 'Hiring', 'https://n.example/a', 'Co is hiring', 90, 80)
  db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE id = ?").run(id)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job)
  return id
}
// Each tenant's automated work to EMAIL: an active cold sequence (on a sent first touch), an open warm follow-up thread,
// and a scheduler-held first touch on its own lead.
function work(db: Database.Database, t: string) {
  const lead = mkLead(db, t, EMAIL), lead2 = mkLead(db, t, EMAIL)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at) VALUES (?, ?, ?, ?, 'hi', ?, 'sent', 1, 1)").run(`m-${t}`, t, lead, EMAIL, BODY)
  db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES (?, ?, ?, ?, ?, 'active')").run(`sq-${t}`, t, lead, `m-${t}`, EMAIL)
  db.prepare("INSERT INTO followup_threads (tenant_id, thread_id, lead_id, to_email, root_message_id, last_activity_at, last_lead_reply_at) VALUES (?, ?, ?, ?, ?, 100, 100)").run(t, `th-${t}`, lead, EMAIL, `m-${t}`)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, hold_reason, hold_until) VALUES (?, ?, ?, ?, 'hi', ?, 'draft', 'warmup_manual', ?)").run(`h-${t}`, t, lead2, EMAIL, BODY, NOW + 100)
}
const stateOf = (db: Database.Database, t: string) => ({
  sequence: (db.prepare('SELECT status FROM sequences WHERE id = ?').get(`sq-${t}`) as { status: string }).status,
  followup: (db.prepare('SELECT stopped FROM followup_threads WHERE thread_id = ?').get(`th-${t}`) as { stopped: string | null }).stopped,
  held: (db.prepare('SELECT status FROM outreach_messages WHERE id = ?').get(`h-${t}`) as { status: string }).status,
})
const STOPPED = { sequence: 'stopped', followup: 'policy_stop', held: 'skipped' }
const RUNNING = { sequence: 'active', followup: null, held: 'draft' }

test('the growth tenant is read from DAZL_GROWTH_TENANT_ID, trimmed; blank is unset', () => {
  assert.equal(growthTenantId({ DAZL_GROWTH_TENANT_ID: '  g1 ' }), 'g1')
  assert.equal(growthTenantId({ DAZL_GROWTH_TENANT_ID: '   ' }), null)
  assert.equal(growthTenantId({}), null)
})

test("a conversion stops the growth tenant's sequence, follow-up and held first touch, and blocks its sends", () => {
  setGrowth(G)
  const db = base()
  work(db, G); work(db, C)
  assert.equal(recordLifecycleEvent(db, 'signup', EMAIL, 'new-account', NOW), 3)
  assert.deepEqual(stateOf(db, G), STOPPED)
  assert.equal(conversionBlockedNow(db, G, EMAIL), true)
})

test("the same conversion leaves another tenant's sequence, follow-up and held first touch running, and never blocks its sends", () => {
  setGrowth(G)
  const db = base()
  work(db, G); work(db, C)
  recordLifecycleEvent(db, 'signup', EMAIL, 'new-account', NOW)
  assert.deepEqual(stateOf(db, C), RUNNING)
  assert.equal(conversionBlockedNow(db, C, EMAIL), false, "no 'converted' hold for a customer")
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM autopilot_audit WHERE tenant_id = ? AND action = 'sequence_stopped'").get(C) as { n: number }).n, 0, 'nothing in the customer audit feed either')
  // A verified-but-undrained pending conversion (the fail-closed path) blocks the growth tenant only.
  db.exec('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, email_verified_at INTEGER)')
  db.prepare("INSERT INTO users (id, email, email_verified_at) VALUES ('u2', 'second@corp.example', 1)").run()
  queuePendingLifecycle(db, 'signup', 'second@corp.example', 'u2', NOW)
  assert.equal(conversionBlockedNow(db, G, 'second@corp.example'), true)
  assert.equal(conversionBlockedNow(db, C, 'second@corp.example'), false)
})

test('activation of a pending conversion is scoped the same way', () => {
  setGrowth(G)
  const db = base()
  work(db, G); work(db, C)
  queuePendingLifecycle(db, 'signup', EMAIL, 'new-account', NOW)
  assert.equal(activateLifecycleFor(db, EMAIL, NOW + 1), 3)
  assert.deepEqual(stateOf(db, G), STOPPED)
  assert.deepEqual(stateOf(db, C), RUNNING)
})

test('the Db-layer conversion (billing webhook, auth routes) is scoped the same way', async () => {
  setGrowth(G)
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  work(db, G); work(db, C)
  assert.equal(await recordLifecycleEventDb(sqliteDb(db), 'payment', EMAIL, 'new-account', NOW), 3)
  assert.deepEqual(stateOf(db, G), STOPPED)
  assert.deepEqual(stateOf(db, C), RUNNING)
})

test('with DAZL_GROWTH_TENANT_ID unset (or blank) a conversion stops nothing and blocks nothing, but is still recorded', async () => {
  for (const v of [undefined, '   ']) {
    setGrowth(v)
    const db = base()
    work(db, G); work(db, C)
    assert.equal(recordLifecycleEvent(db, 'signup', EMAIL, 'new-account', NOW), 0)
    assert.deepEqual(conversionEventFor(db, EMAIL), { kind: 'signup', created_at: NOW }, 'the lifecycle event is still recorded')
    assert.deepEqual(stateOf(db, G), RUNNING)
    assert.deepEqual(stateOf(db, C), RUNNING)
    assert.equal(conversionBlockedNow(db, G, EMAIL), false)
    assert.equal(conversionBlockedNow(db, C, EMAIL), false)
    const pg = new Database(':memory:')
    migrateAllSqlite(pg)
    work(pg, G)
    assert.equal(await recordLifecycleEventDb(sqliteDb(pg), 'payment', EMAIL, null, NOW), 0)
    assert.deepEqual(stateOf(pg, G), RUNNING)
  }
})

// An autopilot-enabled tenant 'A' past warmup with a send-recording stub (as in lifecycle-417.test.ts).
async function autopilotTenant() {
  const db = base()
  const master = randomBytes(32)
  const state = new URL(startOAuth(db, 'A', { env: genv, now: NOW })).searchParams.get('state')!
  await completeOAuth(db, 'A', 'c', state, { env: genv, master, now: NOW, fetchImpl: (async () => json({ refresh_token: 'rt', scope: 'https://www.googleapis.com/auth/gmail.send', id_token: idToken('me@acme.example') })) as unknown as typeof fetch })
  saveSettings(db, 'A', { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1' })
  enable(db, 'A', { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 3 })
  assert.ok(getState(db, 'A').enabled)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at) VALUES ('w1','A','x1','o1@z.example','s',?,'sent',1,1)").run(BODY)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at) VALUES ('w2','A','x2','o2@z.example','s',?,'sent',2,2)").run(BODY)
  const sent: string[] = []
  const d: Deps & { flags: Record<string, string> } = { flags: { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1', AUTOPILOT_WARMUP: '2' }, env: genv, master, now: NOW, baseUrl: 'https://app.test', fetchImpl: (async (u: string) => String(u).includes('token') ? json({ access_token: 'at' }) : json({}, 404)) as unknown as typeof fetch, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'g' } }) as never }
  return { db, sent, d }
}
const draftedTo = (db: Database.Database) => (db.prepare("SELECT to_email FROM outreach_messages WHERE tenant_id = 'A' AND id NOT IN ('w1','w2')").all() as { to_email: string }[]).map(x => x.to_email)

test("autopilot: a converted address stays a candidate, and is sent to, for a tenant that is not dazl's growth tenant", async () => {
  setGrowth(G)
  const { db, sent, d } = await autopilotTenant()
  mkLead(db, 'A', 'buyer@corp.example')
  recordLifecycleEvent(db, 'payment', 'buyer@corp.example', 'new-account', NOW)
  await runAutopilot(db, 'A', 'Acme', d)
  assert.deepEqual(draftedTo(db), ['buyer@corp.example'], 'the candidate prefilter does not exclude it')
  assert.equal(sent.length, 1, 'and the send boundary does not hold it as converted')
})

test('autopilot: for the growth tenant itself a converted address is never a candidate', async () => {
  setGrowth('A')
  const { db, sent, d } = await autopilotTenant()
  mkLead(db, 'A', 'buyer@corp.example')
  mkLead(db, 'A', 'cold@prospect.example')
  recordLifecycleEvent(db, 'payment', 'buyer@corp.example', 'new-account', NOW)
  await runAutopilot(db, 'A', 'Acme', d)
  assert.deepEqual(draftedTo(db), ['cold@prospect.example'])
  assert.equal(sent.length, 1)
})

test("an explicit unsubscribe is untouched by the scoping: it still blocks the tenant it was given to, growth tenant or not, and a conversion neither writes nor clears one", () => {
  // Opt-outs live in suppressions (service.ts suppress/isSuppressed), keyed by the sending tenant, and are the
  // mechanism a recipient uses to stop a sender; a conversion is not one (lifecycle.ts header).
  for (const growth of [G, undefined]) {
    setGrowth(growth)
    const db = base()
    work(db, G); work(db, C)
    suppress(db, G, EMAIL, 'unsubscribe'); suppress(db, C, EMAIL, 'unsubscribe')
    recordLifecycleEvent(db, 'signup', EMAIL, 'new-account', NOW)
    for (const t of [G, C]) {
      assert.equal(isSuppressed(db, t, EMAIL), true, `${t}: the opt-out still holds`)
      assert.equal((db.prepare('SELECT status FROM outreach_messages WHERE id = ?').get(`h-${t}`) as { status: string }).status, 'skipped')
      assert.equal((db.prepare('SELECT status FROM sequences WHERE id = ?').get(`sq-${t}`) as { status: string }).status, 'stopped')
    }
    assert.deepEqual(db.prepare('SELECT tenant_id, reason FROM suppressions ORDER BY tenant_id').all(), [{ tenant_id: C, reason: 'unsubscribe' }, { tenant_id: G, reason: 'unsubscribe' }])
  }
})
