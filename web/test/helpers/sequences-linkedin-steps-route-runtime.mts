// #1039 through the real sequences route handlers: creating a sequence adds the two manual LinkedIn steps, the GET lists
// them with what is due, and the person's own actions (done, skip, remove, add, reply) are recorded for their workspace
// only. A viewer cannot operate. No outbound request of any kind. Synthetic fixture: throwaway SQLite, mocked session.
import { randomBytes } from 'node:crypto'
Object.assign(process.env, { DAZL_MASTER_KEY: randomBytes(32).toString('base64') })
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { createJob } from '../../lib/scan/store.ts'
import * as route from '../../app/api/outreach/sequences/route.ts'

const db = new Database(':memory:')
migrateAllSqlite(db)
setScanDb(db)
for (const [t, m, role] of [['A', 'A', 'owner'], ['A', 'V', 'viewer'], ['B', 'B', 'owner']]) db.prepare('INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, ?, ?, 0)').run(t, m, role)
const outbound: string[] = []
globalThis.fetch = (async (u: string) => { outbound.push(String(u)); throw new Error(`unexpected outbound call ${u}`) }) as typeof fetch

const PROFILE = 'https://www.linkedin.com/in/jane-doe-example/'
const job = createJob(db, 'A', { business_name: 'Northwind', industry: 'x', location: 'y' })
db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
db.prepare("INSERT INTO leads (id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,source_kind) VALUES ('lead1',?,'Acme','Jane Doe','jane@acme.example','Hiring roofers','https://acme.example/jobs','Hiring roofers',90,'discover')").run(job)
db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE id = 'lead1'").run()
const row = db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, source_url, source_date, retrieved_at) VALUES (?, 'lead1', 'A', 'discover', ?, ?, NULL, 'https://acme.example/team', '2026-11-01', 1800000000)")
row.run('e1', 'person', 'Jane Doe, Head of Operations'); row.run('e2', 'linkedin', PROFILE)
db.prepare("INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body) VALUES ('m1','A','lead1','jane@acme.example','Quick question for Acme',?)").run('Hi Jane,\n\nI saw your job posting for roofers.\n\nAt Northwind, we offer crew scheduling.\n\nOpen to a quick chat?\n\nThanks,\nPat')

type Step = { id: string; sequence_id: string; kind: string; status: string; due: boolean; profile_url: string | null; body: string; done_at: number | null; replied_at: number | null }
const as = (tenant: string, role: 'owner' | 'viewer' = 'owner', member = tenant) => setUser({ id: tenant, actorId: member, business_name: `Co ${tenant}`, role })
const post = (body: unknown) => route.POST(new NextRequest('http://localhost/api/outreach/sequences', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' }, body: JSON.stringify(body) }))
const steps = async (): Promise<Step[]> => { const r = await route.GET(); assert.equal(r.status, 200); return ((await r.json()) as { linkedin_steps: Step[] }).linkedin_steps }

test('#1039 sequences route: LinkedIn steps are created, listed, recorded and kept to their workspace; a viewer cannot operate', async () => {
  as('A')
  const created = await post({ action: 'create', message_id: 'm1' })
  assert.equal(created.status, 200, JSON.stringify(await created.clone().json()))
  const createdBody = (await created.json()) as { id: string; linkedin_steps: string }
  assert.equal(createdBody.linkedin_steps, 'added')
  const seq = createdBody.id
  let list = await steps()
  assert.deepEqual(list.map(s => [s.kind, s.status, s.due]), [['connect', 'pending', true], ['message', 'pending', false]])
  assert.equal(list[0].profile_url, PROFILE)
  assert.match(list[0].body, /^Hi Jane, I saw your job posting for roofers\./)
  const connect = list[0].id, message = list[1].id

  as('B'); assert.deepEqual(await steps(), [], 'another workspace sees none of them')
  for (const action of ['linkedin_done', 'linkedin_skip', 'linkedin_remove', 'linkedin_replied']) assert.equal((await post({ action, step_id: connect })).status, 404, `${action} from another workspace`)
  assert.equal((await post({ action: 'linkedin_add', id: seq, kind: 'connect' })).status, 404)
  as('A', 'viewer', 'V'); assert.equal((await post({ action: 'linkedin_done', step_id: connect })).status, 403, 'a viewer cannot operate')
  as('A')
  assert.deepEqual((await steps()).map(s => s.status), ['pending', 'pending'], 'nothing changed')

  assert.equal((await post({ action: 'linkedin_done' })).status, 400)
  assert.equal((await post({ action: 'linkedin_nonsense', step_id: connect })).status, 400)
  assert.equal((await post({ action: 'linkedin_done', step_id: connect })).status, 200)
  assert.equal((await post({ action: 'linkedin_done', step_id: connect })).status, 404, 'already done')
  assert.equal((await post({ action: 'linkedin_remove', step_id: message })).status, 200)
  assert.equal((await post({ action: 'linkedin_add', id: seq, kind: 'message' })).status, 200)
  assert.equal((await post({ action: 'linkedin_add', id: seq, kind: 'anything' })).status, 404)
  list = await steps()
  assert.deepEqual(list.map(s => [s.kind, s.status]), [['connect', 'done'], ['message', 'pending']])
  assert.ok(list[0].done_at)
  assert.equal((db.prepare('SELECT count(*) AS n FROM sequence_steps WHERE sequence_id = ?').get(seq) as { n: number }).n, 3, 'the three email steps are untouched')

  assert.equal((await post({ action: 'linkedin_replied', step_id: connect })).status, 200)
  assert.deepEqual(db.prepare('SELECT status, stop_reason FROM sequences WHERE id = ?').get(seq), { status: 'replied', stop_reason: 'reply' })
  assert.deepEqual((await steps()).filter(s => s.due), [])

  // Outcomes reads one bounded count for a play, not the whole sequences read
  const count = async (tenant: string) => { as(tenant); const r = await route.GET(new NextRequest(`http://localhost/api/outreach/sequences?linkedin_touches_for=${job}`)); assert.equal(r.status, 200); return r.json() }
  assert.deepEqual(Object.keys(await count('A')), ['linkedin_touches'])
  assert.equal(((await count('A')) as { linkedin_touches: { count: number } }).linkedin_touches.count, 1)
  assert.equal(((await count('B')) as { linkedin_touches: { count: number } }).linkedin_touches.count, 0)
  as('A')
  assert.equal(((await (await route.GET()).json()) as { linkedin_steps_cut: boolean }).linkedin_steps_cut, false)

  // A sequence is still created, and says so, when its LinkedIn steps could not be added
  db.prepare("INSERT INTO leads (id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,source_kind) VALUES ('lead2',?,'Bolt','Sam Roe','sam@bolt.example','Hiring','https://bolt.example/jobs','Hiring',90,'discover')").run(job)
  db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE id = 'lead2'").run()
  db.prepare("INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body) VALUES ('m2','A','lead2','sam@bolt.example','Quick question for Bolt','This is a draft message for review.')").run()
  db.exec('ALTER TABLE sequence_linkedin_steps RENAME TO sequence_linkedin_steps_away')
  const second = await post({ action: 'create', message_id: 'm2' })
  db.exec('ALTER TABLE sequence_linkedin_steps_away RENAME TO sequence_linkedin_steps')
  assert.equal(second.status, 200)
  const made = (await second.json()) as { id: string; linkedin_steps: string }
  assert.equal(made.linkedin_steps, 'not_added')
  assert.ok(db.prepare('SELECT 1 FROM sequences WHERE id = ?').get(made.id))
  assert.equal((await post({ action: 'linkedin_add', id: made.id, kind: 'connect' })).status, 200, 'the step can be added afterwards')
  assert.deepEqual(outbound, [], 'no outbound request')
})
