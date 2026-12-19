import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { migrateScan, createJob } from '../../lib/scan/store.ts'
import { migrateOutreach } from '../../lib/outreach/store.ts'
import { migrateReopen, createReopenDraft } from '../../lib/outreach/reopen.ts'
import { migrateReplies } from '../../lib/outreach/replies.ts'
import { migrateMonitors, createMonitor } from '../../lib/monitors.ts'
import { migrateSourceReview } from '../../lib/scan/source-review.ts'
import { migrateSequences } from '../../lib/outreach/sequences.ts'
import { migrateWatch } from '../../lib/watch.ts'
import { migrateKeys } from '../../lib/llm/key-store.ts'
import { migrateAdvanced } from '../../lib/advanced/index.ts'
import { migrateConnectors } from '../../lib/connectors/store.ts'
import { migratePlans } from '../../lib/plans.ts'
import { migrateBilling } from '../../lib/billing/stripe.ts'
import { migrateAutopilot } from '../../lib/outreach/autopilot.ts'
import { migrateLedger } from '../../lib/outreach/ledger.ts'
import { migrateCsv } from '../../lib/scan/csv-import.ts'
import { migrateCommenterImport } from '../../lib/scan/commenter-import.ts'
import { migrateMemory } from '../../lib/memory.ts'
import { migrateThreadReplies } from '../../lib/replies/threads.ts'
import { migrateTrial } from '../../lib/scan/trial.ts'
import { migrateCompetitors } from '../../lib/signals/competitor-reddit.ts'
import { migrateEvents } from '../../lib/events/store.ts'
import { migrateSeo } from '../../lib/seo/audit.ts'
import { migrateWarm } from '../../lib/warm/connections.ts'
import { migratePlatform } from '../../lib/db/platform-tables.ts'
import { PATCH as outreachPATCH, POST as outreachPOST } from '../../app/api/outreach/[id]/route.ts'
import { POST as reopenPOST } from '../../app/api/outreach/reopen/route.ts'
import { DELETE as confirmDELETE } from '../../app/api/leads/[lead]/confirm/route.ts'
import { GET as monitorGET, PATCH as monitorPATCH, DELETE as monitorDELETE } from '../../app/api/monitors/[id]/route.ts'
import { GET as playRunsGET } from '../../app/api/plays/[kind]/[id]/runs/route.ts'
import { GET as playNewGET } from '../../app/api/plays/[kind]/[id]/new/route.ts'
import { POST as playRunPOST } from '../../app/api/plays/[kind]/[id]/run/route.ts'
import { POST as cancelPOST } from '../../app/api/scan/cancel/route.ts'
import { POST as retryPOST } from '../../app/api/scan/retry/route.ts'

// Local synthetic fixture: two tenants, the real route handlers, session identity switched per call.
// Any outbound fetch fails the test. Nothing here is live data or a real send.
const fetchCalls: string[] = []
globalThis.fetch = (async (u: unknown) => { fetchCalls.push(String(u)); throw new Error('Unexpected network call') }) as typeof fetch
const A = { id: 'A', business_name: 'Acme' }, B = { id: 'B', business_name: 'Beta' }
const req = (path: string, method: string, body?: unknown) => new NextRequest(`http://localhost${path}`, {
  method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
const ctx = <T extends object>(p: T) => ({ params: Promise.resolve(p) })
const retryReq = (job_id: string) => new NextRequest('http://localhost/api/scan/retry', {
  method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'retry-fixture' }, body: JSON.stringify({ job_id }) })
const hex = () => randomBytes(12).toString('hex')

function snapshot(db: Database.Database): string {
  // rate_limits and app_leases are global platform tables (no tenant data); rateLimit() writes there through getDb().
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('rate_limits', 'app_leases') ORDER BY name").all() as { name: string }[]).map(t => t.name)
  return JSON.stringify(tables.map(t => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()]))
}

async function build() {
  const db = new Database(':memory:')
  // Same migration set and order as the production getScanDb.
  for (const m of [migrateScan, migrateSourceReview, migrateWatch, migrateKeys, migratePlans, migrateConnectors, migrateAdvanced, migrateBilling, migrateOutreach, migrateAutopilot, migrateLedger, migrateReplies, migrateThreadReplies, migrateSequences, migrateTrial, migrateCompetitors, migrateEvents, migrateWarm, migrateSeo, migrateMonitors, migrateCsv, migrateCommenterImport, migrateMemory, migrateReopen, migratePlatform]) m(db) // migratePlatform: the shared rate_limits table (#1042's run route fails closed without it)
  setScanDb(db)
  const now = Math.floor(Date.now() / 1000)
  const job = createJob(db, 'A', { business_name: 'Synthetic A', industry: 'test', location: 'test' })
  db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(job)
  const lead = hex()
  db.prepare("INSERT INTO leads(id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,human_confirmed_at,score) VALUES(?,?,?,'Pat',NULL,'Hiring','https://x.invalid/jobs',?,80,1,70)").run(lead, job, 'Synthetic A Co', 'Synthetic A Co is hiring')
  const draft = hex()
  db.prepare("INSERT INTO outreach_messages(id,tenant_id,lead_id,to_email,subject,body,status) VALUES(?,?,?,?,?,?,'draft')").run(draft, 'A', lead, 'info@a.invalid', 'FIXTURE subject', 'Fixture body text long enough for the guard, twenty chars plus.')
  const lead2 = hex()
  db.prepare("INSERT INTO leads(id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,human_confirmed_at,score) VALUES(?,?,?,'Pat',NULL,'Hiring','https://x.invalid/jobs2',?,80,1,70)").run(lead2, job, 'Synthetic A2 Co', 'Synthetic A2 Co is hiring')
  const first = hex()
  db.prepare("INSERT INTO outreach_messages(id,tenant_id,lead_id,to_email,subject,body,status,sent_at) VALUES(?,?,?,?,?,?,'sent',?)").run(first, 'A', lead2, 'info@a.invalid', 'FIXTURE first', 'Hi Pat, first mail body here.', now - 86400 * 50)
  db.prepare("INSERT INTO followup_threads(tenant_id,thread_id,lead_id,to_email,root_message_id,last_activity_at,last_lead_reply_at,followups_sent) VALUES('A','tA',?,'info@a.invalid','r@x',?,?,2)").run(lead2, now - 86400 * 45, now - 86400 * 45)
  db.prepare("INSERT INTO inbound_messages(gmail_id,tenant_id,thread_id,lead_id,from_email,excerpt,classification,received_at) VALUES ('g','A','tA',?,'info@a.invalid','sounds interesting','positive',?)").run(lead2, now - 86400 * 45)
  createReopenDraft(db, 'A', 'tA', 'Acme')
  const created = await createMonitor(sqliteDb(db), 'A', { query: 'synthetic query' })
  assert.ok('id' in created, 'fixture: monitor created')
  // Independent valid fixtures for the approve and reopen-edit positive controls (their own leads, drafts and thread).
  const { saveSettings } = await import('../../lib/outreach/service.ts')
  saveSettings(db, 'A', { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1' })
  db.prepare("INSERT INTO gmail_accounts(tenant_id,email,refresh_ct) VALUES('A','a@example.test','x')").run()
  const lead3 = hex()
  db.prepare("INSERT INTO leads(id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,human_confirmed_at,score) VALUES(?,?,?,'Pat',NULL,'Hiring','https://x.invalid/jobs3',?,80,1,70)").run(lead3, job, 'Synthetic A3 Co', 'Synthetic A3 Co is hiring')
  const draft3 = hex()
  db.prepare("INSERT INTO outreach_messages(id,tenant_id,lead_id,to_email,subject,body,status) VALUES(?,?,?,?,?,?,'draft')").run(draft3, 'A', lead3, 'info@a3.invalid', 'FIXTURE approve', 'Fixture body text long enough for the guard, twenty chars plus.')
  // Copy-out (Refs #2198): an approved email of A's for the "I sent it" actions.
  const lead5 = hex()
  db.prepare("INSERT INTO leads(id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,human_confirmed_at,score) VALUES(?,?,?,'Pat',NULL,'Hiring','https://x.invalid/jobs5',?,80,1,70)").run(lead5, job, 'Synthetic A5 Co', 'Synthetic A5 Co is hiring')
  const approved5 = hex()
  db.prepare("INSERT INTO outreach_messages(id,tenant_id,lead_id,to_email,subject,body,status) VALUES(?,?,?,?,?,?,'draft')").run(approved5, 'A', lead5, 'info@a5.invalid', 'FIXTURE copy out', 'Fixture body text long enough for the guard, twenty chars plus.')
  const { approve } = await import('../../lib/outreach/service.ts')
  approve(db, 'A', approved5)
  const lead4 = hex()
  db.prepare("INSERT INTO leads(id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,human_confirmed_at,score) VALUES(?,?,?,'Pat',NULL,'Hiring','https://x.invalid/jobs4',?,80,1,70)").run(lead4, job, 'Synthetic A4 Co', 'Synthetic A4 Co is hiring')
  db.prepare("INSERT INTO outreach_messages(id,tenant_id,lead_id,to_email,subject,body,status,sent_at) VALUES(?,?,?,?,?,?,'sent',?)").run(hex(), 'A', lead4, 'info@a4.invalid', 'FIXTURE first', 'Hi Pat, first mail body here.', now - 86400 * 50)
  db.prepare("INSERT INTO followup_threads(tenant_id,thread_id,lead_id,to_email,root_message_id,last_activity_at,last_lead_reply_at,followups_sent) VALUES('A','tA4',?,'info@a4.invalid','r4@x',?,?,2)").run(lead4, now - 86400 * 45, now - 86400 * 45)
  db.prepare("INSERT INTO inbound_messages(gmail_id,tenant_id,thread_id,lead_id,from_email,excerpt,classification,received_at) VALUES ('g4','A','tA4',?,'info@a4.invalid','sounds interesting','positive',?)").run(lead4, now - 86400 * 45)
  createReopenDraft(db, 'A', 'tA4', 'Acme')
  const mon = (created as { id: string }).id
  // #351: one recorded run of A's monitor (A's job), and A's weekly play, so the runs route has A's rows to protect
  db.prepare('INSERT INTO monitor_runs (id, monitor_id, job_id, ran_at, new_count) VALUES (?, ?, ?, ?, 1)').run(hex(), mon, job, now)
  const { createWatch } = await import('../../lib/watch.ts')
  const watch = (await createWatch(sqliteDb(db), 'A', 'synthetic weekly play', '{"summary":"s"}')).watch!.id
  const pending = createJob(db, 'A', { business_name: 'Synthetic pending', industry: 'test', location: 'test' })
  return { db, job, lead, draft, draft3, approved5, mon, watch, pending }
}

test('tenant B cannot read or change tenant A rows through the real route handlers; A controls succeed', async () => {
  const { db, job, lead, draft, draft3, approved5, mon, watch, pending } = await build()
  const reopenStatus = () => (db.prepare("SELECT status FROM reopen_messages WHERE tenant_id='A' AND thread_id='tA'").get() as { status: string }).status
  assert.equal(reopenStatus(), 'draft', 'fixture: A has a reopen draft')
  const before = snapshot(db)
  const cohort: string[] = []
  const hit = async (name: string, f: () => Promise<Response>, status: number, code?: string) => { cohort.push(name); setUser(B); const r = await f(); const j = await r.json().catch(() => ({})) as { error?: string }; assert.equal(r.status, status, `${name}: B got ${r.status} ${JSON.stringify(j)}`); if (code) assert.equal(j.error, code, `${name}: error code`); assert.equal(snapshot(db), before, `${name}: tenant A data byte-unchanged`) }

  await hit('PATCH /api/outreach/[id]', () => outreachPATCH(req(`/api/outreach/${draft}`, 'PATCH', { subject: 'HIJACK', body: 'HIJACK body text long enough to pass the guard here.' }), ctx({ id: draft })), 404, 'not_found')
  await hit('POST /api/outreach/[id] skip', () => outreachPOST(req(`/api/outreach/${draft}`, 'POST', { action: 'skip' }), ctx({ id: draft })), 404, 'not_found')
  await hit('POST /api/outreach/[id] approve', () => outreachPOST(req(`/api/outreach/${draft3}`, 'POST', { action: 'approve' }), ctx({ id: draft3 })), 404, 'not_found')
  await hit('POST /api/outreach/[id] approve_copy', () => outreachPOST(req(`/api/outreach/${draft3}`, 'POST', { action: 'approve_copy' }), ctx({ id: draft3 })), 404, 'not_found')
  await hit('POST /api/outreach/[id] sent_manually', () => outreachPOST(req(`/api/outreach/${approved5}`, 'POST', { action: 'sent_manually', words_rev: 0 }), ctx({ id: approved5 })), 404, 'not_found')
  await hit('POST /api/outreach/[id] followup_sent_manually', () => outreachPOST(req(`/api/outreach/${approved5}`, 'POST', { action: 'followup_sent_manually' }), ctx({ id: approved5 })), 404, 'not_found')
  await hit('POST /api/outreach/reopen skip', () => reopenPOST(req('/api/outreach/reopen', 'POST', { action: 'skip', thread_id: 'tA' })), 404, 'not_found')
  await hit('POST /api/outreach/reopen edit', () => reopenPOST(req('/api/outreach/reopen', 'POST', { action: 'edit', thread_id: 'tA4', body: 'HIJACK body long enough to pass.' })), 404, 'not_found')
  await hit('DELETE /api/leads/[lead]/confirm', () => confirmDELETE(req(`/api/leads/${lead}/confirm`, 'DELETE'), ctx({ lead })), 404, undefined)
  await hit('GET /api/monitors/[id]', () => monitorGET(req(`/api/monitors/${mon}`, 'GET'), ctx({ id: mon })), 404, undefined) // #387 detection report
  await hit('PATCH /api/monitors/[id]', () => monitorPATCH(req(`/api/monitors/${mon}`, 'PATCH', { enabled: false }), ctx({ id: mon })), 404, undefined)
  await hit('DELETE /api/monitors/[id]', () => monitorDELETE(req(`/api/monitors/${mon}`, 'DELETE'), ctx({ id: mon })), 404, undefined)
  await hit('GET /api/plays/[kind]/[id]/runs', () => playRunsGET(req(`/api/plays/monitor/${mon}/runs`, 'GET'), ctx({ kind: 'monitor', id: mon })), 404, undefined) // #351
  await hit('GET /api/plays/[kind]/[id]/runs (watch)', () => playRunsGET(req(`/api/plays/watch/${watch}/runs`, 'GET'), ctx({ kind: 'watch', id: watch })), 404, undefined) // #351
  await hit('GET /api/plays/[kind]/[id]/new', () => playNewGET(req(`/api/plays/monitor/${mon}/new?since=0`, 'GET'), ctx({ kind: 'monitor', id: mon })), 404, undefined) // #1042
  await hit('GET /api/plays/[kind]/[id]/new (watch)', () => playNewGET(req(`/api/plays/watch/${watch}/new?since=0`, 'GET'), ctx({ kind: 'watch', id: watch })), 404, undefined) // #1042
  await hit('POST /api/plays/[kind]/[id]/run', () => playRunPOST(req(`/api/plays/monitor/${mon}/run`, 'POST', {}), ctx({ kind: 'monitor', id: mon })), 404, 'not_found') // #1042
  await hit('POST /api/plays/[kind]/[id]/run (watch)', () => playRunPOST(req(`/api/plays/watch/${watch}/run`, 'POST', {}), ctx({ kind: 'watch', id: watch })), 404, 'not_found') // #1042
  await hit('POST /api/scan/cancel', () => cancelPOST(req('/api/scan/cancel', 'POST', { job_id: pending })), 404, undefined)
  // POST /api/scan/retry (976a3694) reads the stored search by the job id in the body; B naming A's job is told it does not exist.
  await hit('POST /api/scan/retry', () => retryPOST(retryReq(pending)), 404, 'Search not found')
  assert.equal(snapshot(db), before)
  // Positive controls for the two negative-only actions run on their own valid fixtures before the final checks below.
  // Unauthenticated is refused too.
  setUser(null)
  assert.equal((await monitorDELETE(req(`/api/monitors/${mon}`, 'DELETE'), ctx({ id: mon }))).status, 401)
  assert.equal(snapshot(db), before)

  // Positive controls: the same calls as tenant A really change A's rows, so a handler that always rejects cannot pass.
  setUser(A)
  assert.equal((await outreachPATCH(req(`/api/outreach/${draft}`, 'PATCH', { subject: 'A edit', body: 'A edited body text long enough to pass the guard here.' }), ctx({ id: draft }))).status, 200)
  assert.equal((db.prepare('SELECT subject FROM outreach_messages WHERE id=?').get(draft) as { subject: string }).subject, 'A edit')
  assert.equal((await outreachPOST(req(`/api/outreach/${draft}`, 'POST', { action: 'skip' }), ctx({ id: draft }))).status, 200)
  assert.equal((db.prepare('SELECT status FROM outreach_messages WHERE id=?').get(draft) as { status: string }).status, 'skipped')
  const ap = await outreachPOST(req(`/api/outreach/${draft3}`, 'POST', { action: 'approve' }), ctx({ id: draft3 }))
  assert.equal(ap.status, 200, JSON.stringify(await ap.json().catch(() => ({}))))
  assert.equal((db.prepare('SELECT status FROM outreach_messages WHERE id=?').get(draft3) as { status: string }).status, 'approved')
  const ms = await outreachPOST(req(`/api/outreach/${approved5}`, 'POST', { action: 'sent_manually', words_rev: 0 }), ctx({ id: approved5 }))
  assert.equal(ms.status, 200, JSON.stringify(await ms.clone().json().catch(() => ({}))))
  assert.deepEqual(await ms.json(), { result: 'recorded' })
  assert.equal((db.prepare('SELECT status FROM outreach_messages WHERE id=?').get(approved5) as { status: string }).status, 'sent')
  assert.ok((db.prepare('SELECT sent_manually_at FROM outreach_messages WHERE id=?').get(approved5) as { sent_manually_at: number | null }).sent_manually_at)
  const ed = await reopenPOST(req('/api/outreach/reopen', 'POST', { action: 'edit', thread_id: 'tA4', body: 'A edited reopen body, long enough to pass.' }))
  assert.equal(ed.status, 200, JSON.stringify(await ed.json().catch(() => ({}))))
  assert.equal((db.prepare("SELECT body FROM reopen_messages WHERE tenant_id='A' AND thread_id='tA4'").get() as { body: string }).body, 'A edited reopen body, long enough to pass.')
  assert.equal((await reopenPOST(req('/api/outreach/reopen', 'POST', { action: 'skip', thread_id: 'tA' }))).status, 200)
  assert.equal(reopenStatus(), 'skipped')
  assert.equal((await confirmDELETE(req(`/api/leads/${lead}/confirm`, 'DELETE'), ctx({ lead }))).status, 200)
  const runsA = await playRunsGET(req(`/api/plays/monitor/${mon}/runs`, 'GET'), ctx({ kind: 'monitor', id: mon }))
  assert.equal(runsA.status, 200) // #351: A reads its own play's runs, its recorded run included
  const bodyA = await runsA.json() as { runs: { job_id: string }[]; more: boolean }
  assert.deepEqual([bodyA.runs.map(r => r.job_id), bodyA.more], [[job], false])
  // #1042: A reads its own play's "new since" list; A's Find leads now without its own key is refused and writes nothing
  const newA = await playNewGET(req(`/api/plays/monitor/${mon}/new?since=0`, 'GET'), ctx({ kind: 'monitor', id: mon }))
  assert.equal(newA.status, 200)
  assert.deepEqual(await newA.json(), { since: 0, total: 0, latest_at: null, seen_through: null, truncated: false, items: [] })
  const beforeRun = snapshot(db)
  const runA = await playRunPOST(req(`/api/plays/monitor/${mon}/run`, 'POST', {}), ctx({ kind: 'monitor', id: mon }))
  assert.deepEqual([runA.status, (await runA.json() as { error: string }).error], [400, 'no_api_key'])
  assert.equal(snapshot(db), beforeRun, 'a refused Find leads now writes nothing')
  // #351: a viewer member of workspace A (a different person from the owner) reads the workspace's play runs too
  setUser({ ...A, actorId: 'M', role: 'viewer' })
  const runsM = await playRunsGET(req(`/api/plays/monitor/${mon}/runs`, 'GET'), ctx({ kind: 'monitor', id: mon }))
  assert.equal(runsM.status, 200); assert.deepEqual((await runsM.json() as { runs: { job_id: string }[] }).runs.map(r => r.job_id), [job])
  setUser(A)
  const detA = await monitorGET(req(`/api/monitors/${mon}`, 'GET'), ctx({ id: mon }))
  assert.equal(detA.status, 200) // #387: A reads its own monitor's detection report
  assert.deepEqual((await detA.json() as { alert_policy: string; detection: { last_run: { missed_runs: number } | null } }).alert_policy, 'all')
  assert.equal((await monitorPATCH(req(`/api/monitors/${mon}`, 'PATCH', { enabled: false }), ctx({ id: mon }))).status, 200)
  assert.equal((db.prepare('SELECT enabled FROM monitors WHERE id=?').get(mon) as { enabled: number }).enabled, 0)
  assert.equal((await monitorDELETE(req(`/api/monitors/${mon}`, 'DELETE'), ctx({ id: mon }))).status, 200)
  assert.equal(db.prepare('SELECT 1 FROM monitors WHERE id=?').get(mon), undefined)
  // Retry control first, while A's job is still pending: A reaches its own stored search (still running, so nothing starts).
  assert.equal((await retryPOST(retryReq(pending))).status, 409)
  assert.equal((await cancelPOST(req('/api/scan/cancel', 'POST', { job_id: pending }))).status, 200)
  assert.equal((db.prepare('SELECT status FROM scan_jobs WHERE id=?').get(pending) as { status: string }).status, 'failed')
  // #2124 Even a stale retry button must not dispatch settled discovery twice.
  const saved = createJob(db, 'A', { business_name: 'Synthetic', industry: 'test', location: 'test' })
  db.prepare("UPDATE scan_jobs SET status='running', query='dentists in Oakville', offer='supplies' WHERE id=?").run(saved)
  db.prepare("UPDATE scan_jobs SET status='failed', error='discovery_save_failed' WHERE id=?").run(saved)
  const beforeRetry = snapshot(db)
  const refused = await retryPOST(retryReq(saved))
  assert.equal(refused.status, 409)
  const refusal = await refused.json()
  assert.equal(refusal.code, 'discovery_save_failed')
  assert.match(refusal.error, /search ran.*save/i)
  assert.doesNotMatch(refusal.error, /uncertain|try again|no charge/i)
  assert.equal(snapshot(db), beforeRetry)
  setUser(B)
  assert.equal((await retryPOST(retryReq(saved))).status, 404)
  assert.equal(fetchCalls.length, 0, 'no network call')
  console.log('COHORT', cohort.length, JSON.stringify(cohort))
})
