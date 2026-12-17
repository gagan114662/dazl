// GetFoolish/dazl-qa#2 (owner decision 2026-12-08): POST /api/plan-interest, the state GET /api/usage carries, and the
// operator's read, as the REAL handlers, on SQLite and (with DAZL_TEST_PG_URL) on Postgres from the same steps. Both
// engines must answer the same and leave the same rows. Synthetic accounts only; any outbound fetch fails the run; no
// email is sent by any of it (the outbox stays empty).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { getDb, setDb, pgDb, type Db } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { runPgMigrations } from '../../lib/db/migrate-pg.ts'
import { PG_URL, pgSkip, freshSchema } from './pg-test.ts'

process.env.DB_PATH = '/nonexistent-dazl-dir/app.db' // getAuthDb() cannot open: any raw access fails
process.env.DAZL_ENV = 'staging'
delete process.env.BILLING_AVAILABLE
delete process.env.AUTOPILOT_TICK_SECRET
const interest = await import('../../app/api/plan-interest/route.ts')
const usage = await import('../../app/api/usage/route.ts')
const operator = await import('../../app/api/internal/plan-interest/route.ts')

globalThis.fetch = (async (u: unknown) => { throw new Error(`Unexpected network call: ${String(u)}`) }) as typeof fetch

const A = 'a'.repeat(32), B = 'b'.repeat(32), TEAM = 'c'.repeat(32)
const HOST = 'app.dazl.test'
const post = (body: unknown = {}, headers: Record<string, string> = {}) => new NextRequest(`https://${HOST}/api/plan-interest`, {
  method: 'POST', headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': '203.0.113.7', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
const send = (path: string, method: string, body: unknown = {}, headers: Record<string, string> = {}) => new NextRequest(`https://${HOST}${path}`, {
  method, headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': '203.0.113.7', ...headers }, body: JSON.stringify(body) })
const SECRET = 'fixture-operator-secret-not-real', AUTH = { authorization: `Bearer ${SECRET}` }
const get = (path: string, headers: Record<string, string> = {}) => new NextRequest(`https://${HOST}${path}`, { headers: { host: HOST, 'x-forwarded-for': '203.0.113.7', ...headers } })
const answer = async (r: Response | Promise<Response>) => { const x = await r; return { status: x.status, body: await x.json() as Record<string, unknown> } }
const ana = () => setUser({ id: A, business_name: 'Acme', email: 'ana@example.test' })
const ben = () => setUser({ id: B, business_name: 'Beta', email: 'ben@example.test' })
const state = async () => { const u = (await answer(usage.GET(get('/api/usage')))).body; return { plan_interest: u.plan_interest, plan_interest_email: u.plan_interest_email, billing_available: u.billing_available } }
const recent = (v: unknown): unknown => v === null ? null : Number(v) > 1700000000 ? 'now' : v
const rows = async (db: Db) => (await db.all<Record<string, unknown>>('SELECT user_id, workspace_id, email, reason, created_at, notified_at FROM plan_interest ORDER BY user_id')).map((r): Record<string, unknown> => ({ ...r, created_at: recent(r.created_at), notified_at: recent(r.notified_at) }))

async function seed(db: Db): Promise<void> {
  for (const [id, email] of [[A, 'ana@example.test'], [B, 'ben@example.test']]) {
    await db.run("INSERT INTO users (id, email, password_hash, salt, business_name, created_at) VALUES (?, ?, 'h', 's', 'w', 1700000000)", [id, email])
    await db.run("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'w', 'personal', ?, 1700000000)", [id, id])
  }
}

// Every step's answer, in order, and the rows left behind: compared between the engines at the end.
async function scenario(db: Db): Promise<{ out: unknown[]; rows: unknown }> {
  const out: unknown[] = []
  const step = async <T,>(v: T | Promise<T>): Promise<T> => { const x = await v; out.push(x); return x }

  // signed out: refused, nothing written
  setUser(null)
  assert.deepEqual(await step(answer(interest.POST(post({ reason: 'attempts_cap' })))), { status: 401, body: { error: 'Not signed in' } })
  assert.equal((await answer(usage.GET(get('/api/usage')))).status, 401)
  assert.deepEqual(await rows(db), [])

  // signed in, before any press: not registered, and the address the box will show is the account's own
  ana()
  assert.deepEqual(await step(state()), { plan_interest: false, plan_interest_email: 'ana@example.test', billing_available: false })

  // the same-origin rules of the app's other POST routes: another site's page, or a form post, is refused
  assert.equal((await step(answer(interest.POST(post({}, { origin: 'https://evil.example' }))))).status, 400)
  assert.equal((await step(answer(interest.POST(post({}, { origin: 'null' }))))).status, 400)
  assert.equal((await step(answer(interest.POST(post('reason=attempts_cap', { 'content-type': 'application/x-www-form-urlencoded' }))))).status, 400)
  assert.deepEqual(await rows(db), [])

  // the press. Nothing in the body is trusted for who or where: only the session decides, and the reason is one of a fixed list
  const first = await step(answer(interest.POST(post({ reason: 'attempts_cap', email: 'someone.else@example.test', user_id: B, workspace_id: B, tenant_id: B }))))
  assert.deepEqual(first, { status: 200, body: { plan_interest: true, email: 'ana@example.test' } })
  assert.deepEqual(await rows(db), [{ user_id: A, workspace_id: A, email: 'ana@example.test', reason: 'attempts_cap', created_at: 'now', notified_at: null }])

  // pressed twice: still one row, still confirmed
  assert.deepEqual(await step(answer(interest.POST(post({ reason: 'domain_used' })))), { status: 200, body: { plan_interest: true, email: 'ana@example.test' } })
  assert.equal((await rows(db)).length, 1)

  // the confirmed state survives a reload: a fresh usage read says so, with the address that was saved
  assert.deepEqual(await step(state()), { plan_interest: true, plan_interest_email: 'ana@example.test', billing_available: false })

  // another account sees nothing of it, and gets its own row. A body that is not JSON, or a reason nobody listed, still saves 'other'.
  ben()
  assert.deepEqual(await step(state()), { plan_interest: false, plan_interest_email: 'ben@example.test', billing_available: false })
  assert.deepEqual(await step(answer(interest.POST(post('not json')))), { status: 200, body: { plan_interest: true, email: 'ben@example.test' } })
  assert.deepEqual(await step(state()), { plan_interest: true, plan_interest_email: 'ben@example.test', billing_available: false })
  ana()
  assert.deepEqual(await step(state()), { plan_interest: true, plan_interest_email: 'ana@example.test', billing_available: false })

  // a member acting in someone else's workspace: the row is the member's own (their account, their address), and it
  // records the workspace they were refused in
  await db.run('DELETE FROM plan_interest WHERE user_id = ?', [B])
  setUser({ id: TEAM, actorId: B, role: 'operator', business_name: 'Team', email: 'ben@example.test' })
  assert.deepEqual(await step(state()), { plan_interest: false, plan_interest_email: 'ben@example.test', billing_available: false })
  assert.equal((await step(answer(interest.POST(post({ reason: 'trial_used' }))))).status, 200)
  assert.deepEqual(await rows(db), [
    { user_id: A, workspace_id: A, email: 'ana@example.test', reason: 'attempts_cap', created_at: 'now', notified_at: null },
    { user_id: B, workspace_id: TEAM, email: 'ben@example.test', reason: 'trial_used', created_at: 'now', notified_at: null },
  ])
  // and it is theirs in their own workspace too
  ben()
  assert.deepEqual(await step(state()), { plan_interest: true, plan_interest_email: 'ben@example.test', billing_available: false })

  // the operator's read: absent without the operator secret, and without the right one
  assert.equal((await step(answer(operator.GET(get('/api/internal/plan-interest'))))).status, 404)
  process.env.AUTOPILOT_TICK_SECRET = SECRET
  try {
    assert.equal((await step(answer(operator.GET(get('/api/internal/plan-interest', { authorization: 'Bearer wrong' }))))).status, 404)
    assert.equal((await step(answer(operator.GET(get('/api/internal/plan-interest'))))).status, 404)
    const list = await answer(operator.GET(get('/api/internal/plan-interest', AUTH)))
    assert.equal(list.status, 200)
    assert.equal(list.body.count, 2)
    const listed = (list.body.rows as Record<string, unknown>[]).map((r): Record<string, unknown> => ({ ...r, created_at: recent(r.created_at) })).sort((a, b) => String(a.email).localeCompare(String(b.email)))
    // the account, its current address, the address shown at the press, the reason, when, and whether it was mailed
    assert.deepEqual(await step(listed), [
      { user_id: A, email: 'ana@example.test', email_shown: 'ana@example.test', reason: 'attempts_cap', created_at: 'now', notified_at: null },
      { user_id: B, email: 'ben@example.test', email_shown: 'ben@example.test', reason: 'trial_used', created_at: 'now', notified_at: null },
    ])
  } finally { delete process.env.AUTOPILOT_TICK_SECRET }

  // once a plan can be bought the box is gone, and so is the sign-up: nothing new is saved
  await db.run('DELETE FROM plan_interest WHERE user_id = ?', [B])
  process.env.BILLING_AVAILABLE = '1'
  try {
    assert.deepEqual(await step(answer(interest.POST(post({ reason: 'attempts_cap' })))), { status: 409, body: { error: 'plans_open' } })
    assert.deepEqual(await step(state()), { plan_interest: false, plan_interest_email: 'ben@example.test', billing_available: true })
  } finally { delete process.env.BILLING_AVAILABLE }

  // rate limited like the app's other small writes: a burst from one account is refused after the limit, and saves nothing more
  const burst: number[] = []
  for (let i = 0; i < 12; i++) burst.push((await answer(interest.POST(post({ reason: 'attempts_cap' })))).status)
  out.push(burst)
  assert.ok(burst.includes(429), `a burst is limited: ${burst.join(',')}`)
  assert.equal(burst[0], 200)
  assert.equal(burst.at(-1), 429)
  // another account is not held back by it
  ana()
  assert.equal((await step(answer(interest.POST(post({ reason: 'attempts_cap' }))))).status, 200)

  // the address is the account's CURRENT one: after Ana changes her email the confirmation names the new address, and
  // so does the operator's list; the row keeps what the box showed when she pressed
  await db.run("UPDATE users SET email = 'ana.new@example.test' WHERE id = ?", [A])
  const anaNow = () => setUser({ id: A, business_name: 'Acme', email: 'ana.new@example.test' })
  anaNow()
  assert.deepEqual(await step(state()), { plan_interest: true, plan_interest_email: 'ana.new@example.test', billing_available: false })
  assert.deepEqual(await step(answer(interest.POST(post({ reason: 'attempts_cap' })))), { status: 200, body: { plan_interest: true, email: 'ana.new@example.test' } })
  assert.equal((await rows(db)).find(r => r.user_id === A)!.email, 'ana@example.test')

  // the operator mails once: export who has not been mailed, mark that batch, and a second export cannot return them
  const unnotified = async () => { const l = await answer(operator.GET(get('/api/internal/plan-interest?unnotified=1', AUTH))); return { status: l.status, count: l.body.count, who: (l.body.rows as { user_id: string; email: string }[]).map(r => [r.user_id, r.email]).sort() } }
  assert.equal((await step(answer(operator.POST(send('/api/internal/plan-interest', 'POST', { user_ids: [A] }))))).status, 404, 'marking needs the operator secret too')
  process.env.AUTOPILOT_TICK_SECRET = SECRET
  try {
    assert.equal((await step(answer(operator.POST(send('/api/internal/plan-interest', 'POST', { user_ids: [A] }, { authorization: 'Bearer wrong' }))))).status, 404)
    assert.deepEqual(await step(unnotified()), { status: 200, count: 2, who: [[A, 'ana.new@example.test'], [B, 'ben@example.test']] })
    for (const bad of [{}, { user_ids: 'all' }, { user_ids: [7] }, { user_ids: [] }, { user_ids: Array.from({ length: 5001 }, (_, i) => `u${i}`) }]) assert.equal((await answer(operator.POST(send('/api/internal/plan-interest', 'POST', bad, AUTH)))).status, 400, JSON.stringify(bad).slice(0, 40))
    assert.deepEqual(await step(answer(operator.POST(send('/api/internal/plan-interest', 'POST', { user_ids: [A, 'nobody'] }, AUTH)))), { status: 200, body: { marked: 1 } })
    assert.deepEqual(await step(answer(operator.POST(send('/api/internal/plan-interest', 'POST', { user_ids: [A] }, AUTH)))), { status: 200, body: { marked: 0 } })
    assert.deepEqual(await step(unnotified()), { status: 200, count: 1, who: [[B, 'ben@example.test']] })
    assert.equal((await rows(db)).find(r => r.user_id === A)!.notified_at, 'now')
  } finally { delete process.env.AUTOPILOT_TICK_SECRET }

  // "Don't email me": the same checks as the press, and it deletes the caller's own row and nobody else's
  setUser(null)
  assert.deepEqual(await step(answer(interest.DELETE(send('/api/plan-interest', 'DELETE')))), { status: 401, body: { error: 'Not signed in' } })
  anaNow()
  assert.equal((await step(answer(interest.DELETE(send('/api/plan-interest', 'DELETE', {}, { origin: 'https://evil.example' }))))).status, 400)
  assert.equal((await rows(db)).length, 2)
  assert.deepEqual(await step(answer(interest.DELETE(send('/api/plan-interest', 'DELETE', { user_id: B })))), { status: 200, body: { plan_interest: false, email: 'ana.new@example.test' } })
  assert.deepEqual((await rows(db)).map(r => r.user_id), [B], "only the caller's own row went")
  assert.deepEqual(await step(state()), { plan_interest: false, plan_interest_email: 'ana.new@example.test', billing_available: false })
  // withdrawing twice is the same answer; asking again afterwards is a new row, not yet mailed, at the current address
  assert.deepEqual(await step(answer(interest.DELETE(send('/api/plan-interest', 'DELETE')))), { status: 200, body: { plan_interest: false, email: 'ana.new@example.test' } })
  assert.deepEqual(await step(answer(interest.POST(post({ reason: 'attempts_cap' })))), { status: 200, body: { plan_interest: true, email: 'ana.new@example.test' } })
  assert.deepEqual((await rows(db)).find(r => r.user_id === A), { user_id: A, workspace_id: A, email: 'ana.new@example.test', reason: 'attempts_cap', created_at: 'now', notified_at: null })
  // withdrawing still works once plans are open (the box is gone, the promise is not)
  process.env.BILLING_AVAILABLE = '1'
  try { assert.equal((await step(answer(interest.DELETE(send('/api/plan-interest', 'DELETE'))))).status, 200) } finally { delete process.env.BILLING_AVAILABLE }
  assert.deepEqual((await rows(db)).map(r => r.user_id), [B])

  // no email is sent by any of this
  assert.equal(Number((await db.get<{ n: number }>('SELECT count(*) AS n FROM system_mail_outbox'))!.n), 0)
  return { out, rows: await rows(db) }
}

let lite: { out: unknown[]; rows: unknown } | null = null
test('[sqlite] plan interest: signed-out refusal, one row however often pressed, own state only, survives reload', async () => {
  const raw = new Database(':memory:')
  migrateAllSqlite(raw)
  setScanDb(raw)
  const db = await getDb()
  assert.equal(db.kind, 'sqlite')
  await seed(db)
  lite = await scenario(db)
})

test('[pg] plan interest: the same steps answer the same and leave the same rows', { skip: pgSkip }, async () => {
  const s = await freshSchema()
  const pg = pgDb({ connectionString: PG_URL!, searchPath: s.schema, max: 3 })
  try {
    await runPgMigrations(pg.pool)
    setScanDb(null as unknown as Database.Database) // getScanDb() now throws 'test database unset'
    setDb(pg)
    assert.equal((await getDb()).kind, 'pg', 'engine canary: the route-facing store IS Postgres')
    await seed(pg)
    const onPg = await scenario(pg)
    assert.ok(lite, 'the SQLite run came first')
    assert.deepEqual(onPg, lite)
    console.log('PLAN INTEREST ROUTES IDENTICAL')
  } finally { await pg.close(); await s.drop() }
})
