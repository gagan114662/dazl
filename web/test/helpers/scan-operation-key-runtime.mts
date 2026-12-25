import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { setSellerLine } from './scan-route-auth-stub.ts'
import { atFence } from './admission-fence.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { saveKey } from '../../lib/llm/key-store.ts'
import { briefHash } from '../../lib/scan/operation-key.ts'
import { WAITING_LIST_COPY } from '../../lib/scan/waiting-list-copy.ts'
import { POST } from '../../app/api/scan/route.ts'

// GetFoolish/dazl-qa#43: a start request may name itself with an Idempotency-Key header (or operation_key in the body).
// The real POST /api/scan handler, throwaway in-memory store, network fenced, after() captured and never flushed (no
// runner, no provider call). The trial wallet is synthetic fixture config, not a real key or spend.
process.env.DAZL_MASTER_KEY = randomBytes(32).toString('base64')
Object.assign(process.env, { DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture-not-real', DAZL_TRIAL_SCAN_RESERVE_USD: '0.30', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1', DAZL_TRIAL_GLOBAL_DAILY_USD: '10',
  TINYFISH_API_KEY: 'tf-fixture', DAZL_TRIAL_TINYFISH_SEARCH_USD: '0.004', DAZL_TRIAL_TINYFISH_FETCH_USD: '0.002' })
globalThis.fetch = (async (u: unknown) => { throw new Error(`network fenced: ${String(u)}`) }) as typeof fetch
let n = 0
const Q = 'Independent dental practices hiring a receptionist in New York in the past 90 days'
const OFFER = 'Appointment booking software'
const KEY = 'op_3f9c2a7e-51d4-4b0a-9a57-0c1d2e3f4a5b'
const brief = (extra: Record<string, unknown> = {}) => ({ query: Q, offer: OFFER, ...extra })
const req = (body: unknown, key?: string) => new NextRequest('http://localhost/api/scan', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', 'x-forwarded-for': `198.51.100.${++n % 250}`, ...(key === undefined ? {} : { 'idempotency-key': key }) }, body: JSON.stringify(body) })
const store = () => { const raw = new Database(':memory:'); migrateAllSqlite(raw); setScanDb(raw); return raw }
// A workspace with its own AI key.
function keyed(raw: Database.Database) { const id = `T${++n}`; saveKey(raw, id, 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'); return id }
// A keyless founder account: its scan draws on the trial, so a start reserves trial budget and counts a trial attempt.
function trial(raw: Database.Database) {
  const id = (++n).toString(16).padStart(32, '0'), email = `founder${n}@gmail.com`
  raw.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'b', 'x', 'y')").run(id, email)
  raw.prepare("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)").run(`sub-${id}`, id)
  raw.prepare("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'b', 'personal', ?, 1700000000)").run(id, id)
  setSellerLine(id, 'Independent compliance consulting')
  return { id, email }
}
const as = (id: string, email?: string) => setUser({ id, business_name: 'b', ...(email ? { email } : {}) })
const send = async (body: unknown, key?: string) => { const r = await POST(req(body, key)); return { status: r.status, body: await r.json() as Record<string, unknown> } }
const jobs = (raw: Database.Database, id: string) => raw.prepare('SELECT id, status, operation_key FROM scan_jobs WHERE user_id = ? ORDER BY rowid').all(id) as { id: string; status: string; operation_key: string | null }[]
const spend = (raw: Database.Database, id: string) => ({
  trialScans: (raw.prepare('SELECT count(*) AS n FROM trial_scans WHERE tenant_id = ?').get(id) as { n: number }).n,
  reservations: (raw.prepare('SELECT job_id FROM trial_reservations WHERE tenant_id = ?').all(id) as { job_id: string | null }[]).map(r => r.job_id),
})
const finish = (raw: Database.Database, jid: string) => { raw.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(jid); raw.prepare("UPDATE scan_jobs SET status = 'done', finished_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ?").run(jid) }

test('a repeat with the same key returns the same job at 200, marked as a repeat, while the search is still active', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const first = await send(brief(), KEY)
  assert.equal(first.status, 202, JSON.stringify(first)); assert.equal(first.body.repeat, undefined)
  const again = await send(brief(), KEY)
  assert.equal(again.status, 200, JSON.stringify(again))
  assert.deepEqual(again.body, { job_id: first.body.job_id, status: 'pending', repeat: true })
  assert.deepEqual(jobs(raw, id).map(j => j.id), [first.body.job_id])
})

test('a repeat after the first search ended returns that finished job and starts no second search', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const first = await send(brief(), KEY); finish(raw, first.body.job_id as string)
  const again = await send(brief(), KEY)
  assert.equal(again.status, 200, JSON.stringify(again))
  assert.deepEqual(again.body, { job_id: first.body.job_id, status: 'done', repeat: true })
  assert.equal(jobs(raw, id).length, 1, 'no second search')
})

test('a repeat reserves and counts nothing again: one trial reservation, one trial attempt, active or finished', async () => {
  const raw = store(); const t = trial(raw); as(t.id, t.email)
  const first = await send({ query: Q }, KEY)
  assert.equal(first.status, 202, JSON.stringify(first))
  const jid = first.body.job_id as string
  assert.deepEqual(spend(raw, t.id), { trialScans: 1, reservations: [jid] })
  assert.equal((await send({ query: Q }, KEY)).status, 200)
  finish(raw, jid)
  const again = await send({ query: Q }, KEY)
  assert.equal(again.status, 200); assert.equal(again.body.job_id, jid); assert.equal(again.body.repeat, true)
  assert.deepEqual(spend(raw, t.id), { trialScans: 1, reservations: [jid] }, 'nothing reserved or counted for the repeats')
  assert.equal(jobs(raw, t.id).length, 1)
})

test('the key in the body as operation_key works the same, and a repeat may arrive by either route', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const first = await send(brief({ operation_key: KEY }))
  assert.equal(first.status, 202, JSON.stringify(first))
  const byHeader = await send(brief(), KEY)
  assert.equal(byHeader.status, 200, JSON.stringify(byHeader)); assert.equal(byHeader.body.job_id, first.body.job_id)
  const both = await send(brief({ operation_key: KEY }), KEY)
  assert.equal(both.status, 200); assert.equal(both.body.job_id, first.body.job_id)
  assert.equal(jobs(raw, id).length, 1)
})


test('an accepted operation replays after plan eligibility changes; a new operation is refused', async () => {
  const names = ['HERMES_GATEWAY_URL', 'DAZL_HERMES_GATEWAY_TOKEN', 'DAZL_HERMES_SEARCH', 'DAZL_CHATGPT_TEST_USERS'] as const
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]))
  try {
    Object.assign(process.env, { HERMES_GATEWAY_URL: 'https://gateway.example.test', DAZL_HERMES_GATEWAY_TOKEN: 'fixture-token', DAZL_HERMES_SEARCH: '1' })
    const raw = store(); const id = keyed(raw); process.env.DAZL_CHATGPT_TEST_USERS = id; as(id)
    const first = await send(brief({ operation_key: KEY }))
    assert.equal(first.status, 202, JSON.stringify(first))
    process.env.DAZL_CHATGPT_TEST_USERS = ''
    const byBody = await send(brief({ operation_key: KEY }))
    assert.deepEqual(byBody, { status: 200, body: { job_id: first.body.job_id, status: 'pending', repeat: true } })
    const byHeader = await send(brief(), KEY)
    assert.deepEqual(byHeader, { status: 200, body: { job_id: first.body.job_id, status: 'pending', repeat: true } })
    const fresh = await send(brief(), KEY + '-new')
    assert.equal(fresh.status, 403, JSON.stringify(fresh)); assert.equal(fresh.body.error, 'waiting_list')
    assert.equal(jobs(raw, id).length, 1, 'eligibility change never creates another job')
  } finally {
    for (const name of names) {
      const value = previous[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('API-key early access follows the verified actor across workspaces', async () => {
  const keys = ['DAZL_MODEL_ACCESS', 'DAZL_EARLY_ACCESS_EMAILS'] as const
  const previous = keys.map(key => process.env[key])
  const raw = store()
  try {
    process.env.DAZL_MODEL_ACCESS = 'api_key'
    process.env.DAZL_EARLY_ACCESS_EMAILS = 'invited@example.test, unverified@example.test'
    const add = raw.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt, email_verified_at) VALUES (?, ?, 'n', 'b', 'x', 'y', ?)")
    add.run('invited', 'invited@example.test', 1)
    add.run('unlisted', 'unlisted@example.test', 1)
    add.run('unverified', 'unverified@example.test', null)

    setUser({ id: 'invited', actorId: 'unlisted', business_name: 'b', role: 'operator' })
    assert.deepEqual(await send({}), { status: 403, body: { error: 'waiting_list', message: WAITING_LIST_COPY } })

    setUser({ id: 'invited', actorId: 'unverified', business_name: 'b', role: 'operator' })
    assert.equal((await send({})).body.error, 'waiting_list')

    setUser({ id: 'unlisted', actorId: 'invited', business_name: 'b', role: 'operator' })
    assert.deepEqual(await send({}), { status: 400, body: { error: 'Describe who you are looking for' } })
    assert.deepEqual(jobs(raw, 'invited'), [])
    assert.deepEqual(jobs(raw, 'unlisted'), [])
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    })
    raw.close()
  }
})

test('two requests racing with the same key produce one search, and both are told its id', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const out = await Promise.all([send(brief(), KEY), send(brief(), KEY), send(brief(), KEY)])
  assert.deepEqual(out.map(o => o.status).sort(), [200, 200, 202], JSON.stringify(out))
  const won = out.find(o => o.status === 202)!.body.job_id
  for (const o of out) assert.equal(o.body.job_id, won)
  assert.deepEqual(jobs(raw, id).map(j => j.id), [won])
})

test('racing trial starts with the same key: one job, one trial attempt, one reservation; the loser gets the job, not a refusal', async () => {
  const raw = store(); const t = trial(raw); as(t.id, t.email)
  const out = await Promise.all([send({ query: Q }, KEY), send({ query: Q }, KEY)])
  assert.deepEqual(out.map(o => o.status).sort(), [200, 202], JSON.stringify(out))
  const won = out.find(o => o.status === 202)!.body.job_id as string
  assert.equal(out.find(o => o.status === 200)!.body.job_id, won)
  assert.deepEqual(spend(raw, t.id), { trialScans: 1, reservations: [won] })
  assert.equal(jobs(raw, t.id).length, 1)
})

// The window the early lookup cannot see: the first request commits (and its search even ends) after this request's
// lookup and before its admission. Only the recheck inside the admission transaction can answer with the first job.
test('a first request that lands and finishes between the lookup and the admission fence is still answered as a repeat', async () => {
  const raw = store(); const t = trial(raw); as(t.id, t.email)
  let landed = ''
  atFence(raw, () => {
    if (landed) return
    landed = 'landed'
    // the same request, admitted first by "another process", and already finished
    raw.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query) VALUES ('firstjob', ?, 'x', '(from request)', '-', ?)").run(t.id, Q)
    raw.prepare("UPDATE scan_jobs SET operation_key = ?, operation_hash = ? WHERE id = 'firstjob'").run(KEY, HASH)
    finish(raw, 'firstjob')
  })
  const HASH = briefHash({ query: Q })
  as(t.id, t.email)
  const out = await send({ query: Q }, KEY)
  assert.equal(landed, 'landed', 'the competing start landed at the fence')
  assert.equal(out.status, 200, JSON.stringify(out))
  assert.deepEqual(out.body, { job_id: 'firstjob', status: 'done', repeat: true })
  assert.deepEqual(jobs(raw, t.id).map(j => j.id), ['firstjob'], 'no second search')
  assert.deepEqual(spend(raw, t.id), { trialScans: 0, reservations: [] }, 'the reservation taken before the fence was released, nothing counted')
})

test('the same key with a different brief is refused with operation_key_conflict and starts nothing', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const first = await send(brief(), KEY); finish(raw, first.body.job_id as string)
  const other = await send(brief({ query: 'Independent veterinary clinics hiring a practice manager in Texas in the past 90 days' }), KEY)
  assert.equal(other.status, 409, JSON.stringify(other)); assert.equal(other.body.error, 'operation_key_conflict')
  assert.equal(other.body.job_id, undefined, 'the refusal names no job')
  assert.equal(jobs(raw, id).length, 1)
  // the price confirmation is not part of the brief: the same search re-sent with another ack is still the same search
  const acked = await send(brief({ estimate_ack: 'whatever-the-page-last-saw' }), KEY)
  assert.equal(acked.status, 200, JSON.stringify(acked)); assert.equal(acked.body.job_id, first.body.job_id)
})

test('a key belongs to one workspace: another workspace using the same key gets its own search and never the first one', async () => {
  const raw = store(); const a = keyed(raw); const b = keyed(raw)
  as(a); const ra = await send(brief(), KEY)
  as(b); const rb = await send(brief(), KEY)
  assert.equal(ra.status, 202); assert.equal(rb.status, 202, JSON.stringify(rb))
  assert.notEqual(rb.body.job_id, ra.body.job_id)
  const again = await send(brief(), KEY)
  assert.equal(again.status, 200); assert.equal(again.body.job_id, rb.body.job_id)
  // a different brief under A's key from workspace B says nothing about A's job either
  const c = keyed(raw); as(c); const rc = await send(brief({ query: Q + ' with two or more locations' }), KEY)
  assert.equal(rc.status, 202, JSON.stringify(rc))
  assert.deepEqual([jobs(raw, a).length, jobs(raw, b).length, jobs(raw, c).length], [1, 1, 1])
})

test('a key older than 24 hours is forgotten: the same key starts a new search; one inside the window does not', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const first = await send(brief(), KEY); const jid = first.body.job_id as string; finish(raw, jid)
  raw.prepare("UPDATE scan_jobs SET created_at = CAST(strftime('%s','now') AS INTEGER) - 23 * 3600 WHERE id = ?").run(jid)
  assert.equal((await send(brief(), KEY)).status, 200, 'still remembered at 23 hours')
  raw.prepare("UPDATE scan_jobs SET created_at = CAST(strftime('%s','now') AS INTEGER) - 24 * 3600 - 5 WHERE id = ?").run(jid)
  const fresh = await send(brief(), KEY)
  assert.equal(fresh.status, 202, JSON.stringify(fresh)); assert.notEqual(fresh.body.job_id, jid)
  assert.deepEqual(jobs(raw, id).map(j => [j.id, j.operation_key]), [[jid, null], [fresh.body.job_id, KEY]], 'the key now names the new search only')
  const again = await send(brief(), KEY)
  assert.equal(again.status, 200); assert.equal(again.body.job_id, fresh.body.job_id)
})

test('a malformed key is refused with invalid_operation_key before anything starts', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  for (const bad of ['short', 'has spaces in it', 'semi;colon-key-1', 'k'.repeat(129), 'café-au-lait-1']) {
    const r = await send(brief(), bad)
    assert.equal(r.status, 400, `${bad}: ${JSON.stringify(r)}`); assert.equal(r.body.error, 'invalid_operation_key')
  }
  assert.equal(jobs(raw, id).length, 0)
  const id2 = keyed(raw); as(id2) // a fresh workspace: the route allows ten starts an hour
  for (const bad of [12345678, '', { k: KEY }, 'short']) {
    const r = await send(brief({ operation_key: bad }))
    assert.equal(r.status, 400, `${JSON.stringify(bad)}: ${JSON.stringify(r)}`); assert.equal(r.body.error, 'invalid_operation_key')
  }
  const split = await send(brief({ operation_key: KEY + '-b' }), KEY)
  assert.equal(split.status, 400, 'a header and a body that disagree'); assert.equal(split.body.error, 'invalid_operation_key')
  assert.equal(jobs(raw, id2).length, 0)
  const longest = await send(brief(), 'k'.repeat(128))
  assert.equal(longest.status, 202, JSON.stringify(longest))
})

test('no key: exactly the old behaviour - 202 with the job id alone, a second start refused scan_active, no key stored', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const first = await send(brief())
  assert.equal(first.status, 202); assert.deepEqual(Object.keys(first.body), ['job_id'])
  const second = await send(brief())
  assert.equal(second.status, 409); assert.deepEqual(second.body, { error: 'scan_active', message: 'A scan is still running or finishing. Wait for it to end before starting another.' })
  finish(raw, first.body.job_id as string)
  const third = await send(brief())
  assert.equal(third.status, 202, 'a keyless repeat after the first ended is a new search, as before')
  assert.deepEqual(jobs(raw, id).map(j => j.operation_key), [null, null])
  // a keyed start beside an active search with another key (or none) is still refused: the key only ever names its own job
  const keyedStart = await send(brief(), KEY)
  assert.equal(keyedStart.status, 409); assert.equal(keyedStart.body.error, 'scan_active'); assert.equal(keyedStart.body.job_id, undefined)
})

// Review findings on the first version of this change.
test('a trial wallet that fits one reservation: racing starts with one key still all get the job, none is told the trial is used up', async () => {
  const before = process.env.DAZL_TRIAL_ACCOUNT_TOTAL_USD
  process.env.DAZL_TRIAL_ACCOUNT_TOTAL_USD = '0.30'
  try {
    const raw = store(); const t = trial(raw); as(t.id, t.email)
    const out = await Promise.all([send({ query: Q }, KEY), send({ query: Q }, KEY), send({ query: Q }, KEY)])
    assert.deepEqual(out.map(o => o.status).sort(), [200, 200, 202], JSON.stringify(out))
    const won = out.find(o => o.status === 202)!.body.job_id as string
    for (const o of out) assert.equal(o.body.job_id, won)
    assert.deepEqual(spend(raw, t.id), { trialScans: 1, reservations: [won] })
  } finally { process.env.DAZL_TRIAL_ACCOUNT_TOTAL_USD = before }
})

// Another process admits the same request (still pending) after this one's lookup: the active-scan check refuses this one
// first, and the key is read again before that refusal is returned.
test('a start with the same key admitted by another process after the lookup: answered with that job, not scan_active', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  let landed = false
  atFence(raw, () => {
    if (landed) return
    landed = true
    raw.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query) VALUES ('otherproc', ?, 'x', '(from request)', '-', ?)").run(id, Q)
    raw.prepare("UPDATE scan_jobs SET operation_key = ?, operation_hash = ? WHERE id = 'otherproc'").run(KEY, briefHash(brief()))
  })
  const out = await send(brief(), KEY)
  assert.equal(landed, true)
  assert.equal(out.status, 200, JSON.stringify(out))
  assert.deepEqual(out.body, { job_id: 'otherproc', status: 'pending', repeat: true })
  assert.deepEqual(jobs(raw, id).map(j => j.id), ['otherproc'])
})

test('repeats sent with the header are answered before the hourly start limit and do not use it up', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const first = await send(brief(), KEY)
  assert.equal(first.status, 202, JSON.stringify(first))
  for (let i = 0; i < 12; i++) {
    const r = await send(brief(), KEY)
    assert.equal(r.status, 200, `repeat ${i + 1}: ${JSON.stringify(r)}`); assert.equal(r.body.job_id, first.body.job_id)
  }
  finish(raw, first.body.job_id as string)
  // the allowance is intact for real starts: nine more new searches this hour, then the limit
  const next = await send(brief(), KEY + '-2')
  assert.equal(next.status, 202, JSON.stringify(next))
  // a cross-site request with a key is still refused, and before any lookup
  const cross = await POST(new NextRequest('http://localhost/api/scan', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', origin: 'https://elsewhere.example', 'idempotency-key': KEY }, body: JSON.stringify(brief()) }))
  assert.equal(cross.status, 400); assert.deepEqual(await cross.json(), { error: 'Bad request' })
})

test('a body nested too deeply to hash is refused with a 400 when it carries a key, never a 500', async () => {
  const raw = store(); const id = keyed(raw); as(id)
  const r = await POST(new NextRequest('http://localhost/api/scan', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', 'idempotency-key': KEY }, body: `{"query":${JSON.stringify(Q)},"offer":${JSON.stringify(OFFER)},"ignored":${'['.repeat(20000)}1${']'.repeat(20000)}}` }))
  assert.equal(r.status, 400); assert.equal((await r.json() as { error: string }).error, 'invalid_operation_key')
  assert.equal(jobs(raw, id).length, 0)
})
