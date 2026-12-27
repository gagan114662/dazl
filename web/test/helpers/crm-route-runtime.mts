// #365: the REAL /api/crm POST handler, two tenants, a fixture SQLite store. Only the session lookup is replaced
// (tenant-route-db.ts) and fetch is a per-case mock: no CRM request leaves the process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { claimPush, finishClaim, reclaimPush, saveCrmConfig, STALE_CLAIM_SECONDS } from '../../lib/crm/index.ts'

process.env.DB_PATH ??= path.join(mkdtempSync(path.join(tmpdir(), 'dazl-crm-')), 'app.db')
process.env.DAZL_MASTER_KEY = randomBytes(32).toString('base64')
const crm = await import('../../app/api/crm/route.ts')

// calls: what was written (creates, and updates by id); reads: the GETs, answered by read (a CRM that holds what it
// created, by default) or by answer when read is null. A lookup by email (#365: HubSpot ?idProperty=email, Pipedrive
// /persons/search) is answered by lookup: a CRM that cannot be asked (503) unless a test says what it finds.
const calls: string[] = [], reads: string[] = []
let answer: (u: string) => Response | Promise<Response> = () => { throw new Error('Unexpected network call') }
const truthfulRead = (u: string) => {
  const id = /\/(\d+)\?/.exec(u)?.[1] ?? ''
  return new Response(JSON.stringify(u.startsWith('https://api.hubapi.com/') ? { id, properties: { email: 'pat@synthetic.example', firstname: 'Pat', lastname: 'Example', company: 'Synthetic Co' }, archived: false }
    : { success: true, data: { id: Number(id), name: 'Pat Example', active_flag: true, email: [{ value: 'pat@synthetic.example', primary: true }] } }), { status: 200 })
}
let read: ((u: string) => Response | Promise<Response>) | null = truthfulRead
const lookupDown = () => new Response('{}', { status: 503 })
let lookup: (u: string) => Response = lookupDown
const isLookup = (u: string) => u.includes('idProperty=email') || u.includes('/persons/search?')
const accountCalls: string[] = [], noteCalls: string[] = []
const accounts = new Map<string, number>()
const notes = new Map<number, { id: string; contact: string; body: string }[]>()
let delayedNote: (() => void) | null = null
let dropNoteResponse = false
let refuseNote = false
function evidenceResponse(u: URL, init?: RequestInit): Response | null {
  const path = u.pathname, method = init?.method ?? 'GET'
  if (!path.includes('/notes')) return null
  noteCalls.push(`${method} ${path}`)
  const hs = u.hostname === 'api.hubapi.com'
  assert.ok(hs || u.hostname === 'api.pipedrive.com')
  const auth = hs ? new Headers(init?.headers).get('authorization') : u.searchParams.get('api_token')
  assert.ok(auth)
  const accountId = accounts.get(auth.replace(/^Bearer /, '')) ?? 96
  const account = notes.get(accountId) ?? []
  notes.set(accountId, account)
  const hsNote = (note: typeof account[number]) => ({ id: note.id, properties: { hs_note_body: note.body } })
  const pdNote = (note: typeof account[number]) => ({ id: Number(note.id), person_id: Number(note.contact), content: note.body })
  const payload = init?.body ? JSON.parse(String(init.body)) : null
  if (hs && method === 'POST' && path.endsWith('/batch/read')) {
    const found = account.filter(note => payload.inputs.some((item: { id: string }) => item.id === note.id))
    return Response.json({ status: 'COMPLETE', results: found.map(hsNote) })
  }
  if (method === 'GET') {
    const contact = hs ? path.split('/')[5] : u.searchParams.get('person_id')
    const list = account.filter(note => note.contact === contact)
    return Response.json(hs ? { results: list.map(note => ({ toObjectId: Number(note.id) })) }
      : { success: true, data: list.map(pdNote), additional_data: { pagination: { more_items_in_collection: false } } })
  }
  const content = hs ? payload.properties.hs_note_body : payload.content
  if (method === (hs ? 'PATCH' : 'PUT')) {
    const note = account.find(n => n.id === path.split('/').at(-1))
    assert.ok(note, 'only a note in the current account may be updated')
    note.body = content
    return Response.json(hs ? hsNote(note) : { success: true, data: pdNote(note) })
  }
  assert.equal(method, 'POST')
  if (!hs && refuseNote) return Response.json({ success: false, error: 'Note content is required', data: null })
  const note = { id: String(account.length + 1), contact: hs ? payload.associations[0].to.id : String(payload.person_id), body: content }
  if (dropNoteResponse) {
    dropNoteResponse = false
    delayedNote = () => account.push(note)
    throw new TypeError('fetch failed')
  }
  account.push(note)
  return Response.json(hs ? hsNote(note) : { success: true, data: pdNote(note) })
}
const providerCalls = () => calls.length + reads.length + noteCalls.length + accountCalls.length
const providerFetch: typeof fetch = async (u, init) => {
  const url = new URL(String(u)), path = url.pathname
  const headers = new Headers(init?.headers)
  if (path === '/account-info/v3/details' || path === '/v1/users/me') {
    const hs = path === '/account-info/v3/details'
    assert.equal(url.origin, hs ? 'https://api.hubapi.com' : 'https://api.pipedrive.com')
    const key = hs ? headers.get('authorization')?.replace(/^Bearer /, '') : headers.get('x-api-token')
    assert.ok(key)
    accountCalls.push(path)
    const id = accounts.get(key) ?? 96
    if (!id) return new Response(null, { status: 403 })
    return Response.json(hs ? { portalId: id } : { success: true, data: { company_id: id } })
  }
  if (path === '/oauth/v2/private-apps/get/access-token-info') {
    assert.equal(url.origin, 'https://api.hubapi.com')
    assert.equal(init?.method, 'POST')
    accountCalls.push(path)
    const body = JSON.parse(String(init?.body))
    if (typeof body.tokenKey !== 'string' || Object.keys(body).length !== 1) return Response.json({ message: 'tokenKey is required' }, { status: 400 })
    return body.tokenKey === 'synthetic-private-app' ? Response.json({ hubId: 96 }) : new Response(null, { status: 403 })
  }
  const evidence = evidenceResponse(url, init)
  if (evidence) return evidence
  if ((init?.method ?? 'GET') === 'GET') { reads.push(String(u)); return isLookup(String(u)) ? lookup(String(u)) : (read ?? answer)(String(u)) }
  calls.push(String(u)); return answer(String(u))
}
globalThis.fetch = providerFetch

const db = new Database(':memory:'); migrateAllSqlite(db); setScanDb(db)
for (const [t, provider] of [['A', 'hubspot'], ['B', 'hubspot'], ['C', 'pipedrive']] as const) {
  saveCrmConfig(db, t, { provider, key: `synthetic-key-${t}` })
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES (?, ?, 'b', 'i', 'l', 'running')").run(`job-${t}`, t)
  // the same company and email in every tenant: nothing of one tenant's push state may reach another
  db.prepare("INSERT INTO leads (id, scan_job_id, company, name, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?, ?, 'Synthetic Co', 'Pat Example', 'pat@synthetic.example', 's', 'https://news.example/a', 'q', 80)").run(`lead-${t}`, `job-${t}`)
}
// each test starts under the route's per-tenant rate limit (20 a minute), which the whole file would exceed
const as = (id: string) => { db.prepare('DELETE FROM rate_limits').run(); setUser({ id, business_name: id }) }
const post = async (body: unknown) => {
  const r = (await crm.POST(new NextRequest('http://localhost/api/crm', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost' }, body: JSON.stringify(body) })))!
  return { status: r.status, json: await r.json() as Record<string, unknown> }
}
const push = (t: string) => post({ action: 'push', lead_id: `lead-${t}` })
async function overlappingPushes(tenant: string, result: (url: string) => Response) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let firstWrite = true
  answer = async url => {
    if (firstWrite) { firstWrite = false; entered.resolve(); await release.promise }
    return result(url)
  }
  const first = push(tenant)
  await Promise.race([entered.promise, first.then(() => assert.fail('the first push never reached the CRM'))])
  const second = await push(tenant).finally(() => release.resolve())
  return [await first, second]
}
const claimOf = (t: string) => db.prepare('SELECT status, external_id FROM crm_push_claims WHERE tenant_id = ?').all(t)
const auditOf = (t: string) => (db.prepare('SELECT connector, scan_job_id, lookup, status, results FROM connector_audit WHERE tenant_id = ? ORDER BY created_at, insert_seq').all(t) as { status: string }[])
const reply = (body: string | null, status = 200) => () => new Response(body, { status })

test('HubSpot 200 with no contact id is unknown, recorded as uncertain, and blocks a blind retry until the user resolves it', async () => {
  as('A'); answer = reply('{}')
  let r = await push('A')
  assert.equal(r.status, 502); assert.equal(r.json.outcome, 'unknown'); assert.equal(r.json.ok, undefined)
  assert.match(String(r.json.error), /may or may not have been created/)
  assert.deepEqual(auditOf('A'), [{ connector: 'crm:hubspot', scan_job_id: 'job-A', lookup: 'Synthetic Co', status: 'uncertain', results: 0 }])
  // a retry looks the contact up first; HubSpot cannot be asked just now, so nothing is written: no duplicate create
  calls.length = 0; reads.length = 0
  r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, calls.length, reads.length], [409, 'unknown', 0, 1])
  assert.match(reads[0], /\/contacts\/pat%40synthetic\.example\?idProperty=email/)
  // tenant B, same company and email, is not blocked by A's unknown push; B cannot resolve A's lead
  as('B'); answer = reply(JSON.stringify({ id: '9001' }), 201)
  r = await push('B')
  assert.deepEqual([r.status, r.json.ok, r.json.external_id], [200, true, '9001'])
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: false })).status, 404)
  assert.equal(auditOf('A').length, 2, 'B wrote nothing on A')
  // A checks HubSpot: not there. The push may run again and now succeeds with a real id.
  as('A')
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A' })).status, 400, 'must say what was found')
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: false })).status, 200)
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: false })).status, 409, 'nothing left to resolve')
  answer = reply(JSON.stringify({ id: '1234' }), 201)
  r = await push('A')
  assert.deepEqual([r.status, r.json.ok, r.json.message, r.json.external_id], [200, true, 'Contact created in HubSpot', '1234'])
  assert.deepEqual(auditOf('A').map(a => [a.status, (a as unknown as { results: number }).results]), [['uncertain', 0], ['uncertain', 0], ['resolved_not_created', 0], ['ok', 1]])
})

test('every malformed or wrong-type HubSpot success is unknown through the route; resolving "it is there" ends the block without pushing', async () => {
  for (const [why, body] of [['empty body', ''], ['malformed', '{"id":'], ['null', 'null'], ['numeric id', '{"id":1234}'], ['empty id', '{"id":""}']] as const) {
    db.prepare("DELETE FROM connector_audit WHERE tenant_id = 'A'").run(); db.prepare("DELETE FROM crm_push_claims WHERE tenant_id = 'A'").run()
    as('A'); answer = reply(body)
    const r = await push('A')
    assert.deepEqual([r.status, r.json.outcome], [502, 'unknown'], why)
    assert.deepEqual(auditOf('A').map(a => a.status), ['uncertain'], why)
    assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: true })).status, 200)
    assert.deepEqual(auditOf('A').map(a => a.status), ['uncertain', 'resolved_created'], why)
  }
})

test('HubSpot 409 for another person\'s contact is a refusal (failed, not "already there"); the lead\'s own contact is found', async () => {
  db.prepare("DELETE FROM connector_audit WHERE tenant_id = 'A'").run(); db.prepare("DELETE FROM crm_push_claims WHERE tenant_id = 'A'").run()
  as('A'); read = null
  const conflict = (email: string) => (u: string) => u.endsWith('/contacts')
    ? new Response(JSON.stringify({ message: 'Contact already exists. Existing ID: 77' }), { status: 409 })
    : new Response(JSON.stringify({ id: '77', properties: { email } }), { status: 200 })
  answer = conflict('someone@else.example')
  let r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, r.json.ok], [502, 'failed', undefined])
  assert.match(String(r.json.error), /not this lead/)
  assert.deepEqual(auditOf('A').map(a => a.status), ['worker_error'])
  // failed is not a block: nothing was created, so trying again is allowed
  answer = conflict('PAT@synthetic.example')
  r = await push('A')
  assert.deepEqual([r.status, r.json.message, r.json.external_id], [200, 'Already in HubSpot (matching contact exists)', '77'])
  assert.deepEqual(auditOf('A').map(a => a.status), ['worker_error', 'ok'])
  read = truthfulRead
})

test('Pipedrive through the route: string id is unknown, success:false is failed, a real person id is ok', async () => {
  as('C')
  answer = reply(JSON.stringify({ success: true, data: { id: '5' } }))
  let r = await push('C')
  assert.deepEqual([r.status, r.json.outcome], [502, 'unknown'])
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-C', created: false })).status, 200)
  answer = reply(JSON.stringify({ success: false, error: 'invalid' }))
  r = await push('C')
  assert.deepEqual([r.status, r.json.outcome], [502, 'failed'])
  answer = reply(JSON.stringify({ success: true, data: { id: 5 } }), 201)
  r = await push('C')
  assert.deepEqual([r.status, r.json.message, r.json.external_id], [200, 'Person created in Pipedrive', '5'])
  assert.deepEqual(auditOf('C').map(a => a.status), ['uncertain', 'resolved_not_created', 'worker_error', 'ok'])
  assert.ok([...calls, ...reads].every(u => /^https:\/\/api\.(hubapi|pipedrive)\.com\//.test(u)), 'only the mocked CRM endpoints were addressed')
})

// #569 (reopened): a create the CRM answered with a well-formed id is recorded as ok only after the read-back shows
// the lead; otherwise it is unknown through the whole route: uncertain claim and audit row, 502, a blind retry blocked.
test('a create whose read-back does not show the lead is unknown through the route, and blocks a blind retry', async () => {
  for (const [t, create, bad] of [
    ['A', JSON.stringify({ id: '4321' }), () => new Response(JSON.stringify({ id: '4321', properties: { email: 'someone@else.example' } }), { status: 200 })],
    ['C', JSON.stringify({ success: true, data: { id: 43 } }), () => new Response(JSON.stringify({ success: false, error: 'Person not found' }), { status: 404 })],
  ] as const) {
    db.prepare('DELETE FROM crm_push_claims WHERE tenant_id = ?').run(t); db.prepare('DELETE FROM connector_audit WHERE tenant_id = ?').run(t)
    calls.length = 0; reads.length = 0
    as(t); answer = reply(create, 201); read = bad
    try {
      let r = await push(t)
      assert.deepEqual([r.status, r.json.outcome, r.json.ok, calls.length, reads.length], [502, 'unknown', undefined, 1, 1], t)
      assert.match(String(r.json.error), /named (contact 4321|person 43) but .*may or may not have been created/)
      // the id the CRM named is kept as the record to look up, though nothing confirmed it
      assert.deepEqual(claimOf(t), [{ status: 'uncertain', external_id: t === 'A' ? '4321' : '43' }])
      assert.deepEqual(auditOf(t).map(a => [a.status, (a as unknown as { results: number }).results]), [['uncertain', 0]])
      r = await push(t)
      assert.deepEqual([r.status, r.json.outcome, calls.length], [409, 'unknown', 1], 'no second create')
      // the user checks the CRM and finds it there: done, never created again
      assert.equal((await post({ action: 'resolve', lead_id: `lead-${t}`, created: true })).status, 200)
      r = await push(t)
      assert.deepEqual([r.status, r.json.already, calls.length], [200, true, 1])
    } finally { read = truthfulRead }
  }
})

// Instinct's HOLD on 9ff1eb0: the claim is taken atomically before the create is sent, follows the lead id (not its
// company text), survives a crash as unknown, and a result that cannot be recorded never makes a retry safe.
test('two concurrent pushes of one lead send ONE create; the other is refused as in progress', async () => {
  db.prepare("DELETE FROM crm_push_claims").run(); calls.length = 0
  as('A')
  const rs = await overlappingPushes('A', () => new Response('{}', { status: 200 }))
  assert.equal(calls.length, 1, 'exactly one create left the handler')
  assert.deepEqual(rs.map(r => [r.status, r.json.outcome]).sort(), [[409, 'in_progress'], [502, 'unknown']])
  assert.deepEqual(claimOf('A'), [{ status: 'uncertain', external_id: null }])
})

test('the hold follows the lead, not its company text: a rename in the same scan keeps the unknown push blocked', async () => {
  as('A'); calls.length = 0
  db.prepare("UPDATE leads SET company = 'Synthetic Co (renamed)' WHERE id = 'lead-A'").run()
  const r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, calls.length], [409, 'unknown', 0])
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: false })).status, 200)
  db.prepare("UPDATE leads SET company = 'Synthetic Co' WHERE id = 'lead-A'").run()
})

test('a crashed request (claim left pending) blocks as in progress, then as unknown once stale; only then can it be resolved', async () => {
  as('A'); calls.length = 0
  const now = Math.floor(Date.now() / 1000)
  db.prepare("UPDATE crm_push_claims SET status = 'pending', claimed_at = ? WHERE tenant_id = 'A'").run(now - 10)
  let r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, calls.length], [409, 'in_progress', 0])
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: false })).status, 409, 'a live claim cannot be resolved')
  db.prepare("UPDATE crm_push_claims SET claimed_at = ? WHERE tenant_id = 'A'").run(now - 301)
  r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, calls.length], [409, 'unknown', 0])
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: true })).status, 200)
  assert.deepEqual(claimOf('A'), [{ status: 'resolved_created', external_id: null }])
})

test('a result that cannot be recorded after the create answers ok: reported unknown, and the retry stays blocked', async () => {
  as('A'); calls.length = 0; db.prepare("DELETE FROM crm_push_claims").run()
  db.exec("CREATE TRIGGER crm_claim_write_fails BEFORE UPDATE ON crm_push_claims WHEN NEW.external_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END")
  try {
    answer = reply(JSON.stringify({ id: '555' }), 201)
    const r = await push('A')
    assert.deepEqual([r.status, r.json.outcome, calls.length], [502, 'unknown', 1])
  } finally { db.exec('DROP TRIGGER crm_claim_write_fails') }
  assert.deepEqual(claimOf('A'), [{ status: 'pending', external_id: null }])
  const again = await push('A')
  assert.deepEqual([again.status, again.json.outcome, calls.length], [409, 'in_progress', 1], 'no second create')
})

test('disconnect and reconnect with a new key, same CRM: the unknown push stays blocked until resolved', async () => {
  db.prepare("DELETE FROM crm_push_claims").run(); calls.length = 0
  as('A'); answer = reply('{}')
  let r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, calls.length], [502, 'unknown', 1])
  assert.equal((await post({ action: 'disconnect' })).status, 200)
  saveCrmConfig(db, 'A', { provider: 'hubspot', key: 'synthetic-key-A-rotated' })
  r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, calls.length], [409, 'unknown', 1], 'no create with the new key')
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: false })).status, 200)
  answer = reply(JSON.stringify({ id: '777' }), 201)
  r = await push('A')
  assert.deepEqual([r.status, r.json.external_id, calls.length], [200, '777', 2])
})

test('status is read-only: none, in_progress, unknown and done from the durable claim; never sends; tenant-scoped', async () => {
  db.prepare("DELETE FROM crm_push_claims").run()
  const outboundCalls = providerCalls()
  as('A')
  const status = async () => (({ state, external_id, result, text, tracked }) => ({ state, external_id, text: `${result}: ${text}`, tracked }))((await post({ action: 'status', lead_id: 'lead-A' })).json)
  assert.deepEqual(await status(), { state: 'none', external_id: null, text: 'null: ', tracked: true })
  const now = Math.floor(Date.now() / 1000)
  db.prepare("INSERT INTO crm_push_claims (tenant_id, destination, lead_id, status, attempt_id, claimed_at, updated_at) VALUES ('A', 'hubspot', 'lead-A', 'pending', 'x', ?, ?)").run(now, now)
  assert.deepEqual(await status(), { state: 'in_progress', external_id: null, text: 'null: Being pushed right now.', tracked: true })
  db.prepare("UPDATE crm_push_claims SET claimed_at = ? WHERE tenant_id = 'A'").run(now - 301)
  const unknown = { state: 'unknown', external_id: null, text: 'unknown: Result unknown, check your CRM.', tracked: true }
  assert.deepEqual(await status(), unknown)
  db.prepare("UPDATE crm_push_claims SET status = 'uncertain' WHERE tenant_id = 'A'").run()
  assert.deepEqual(await status(), unknown)
  // a row written before push results were recorded (no result column value) still reads as created
  db.prepare("UPDATE crm_push_claims SET status = 'ok', external_id = '42' WHERE tenant_id = 'A'").run()
  assert.deepEqual(await status(), { state: 'done', external_id: '42', text: 'created: Created in HubSpot (record 42)', tracked: true })
  db.prepare("UPDATE crm_push_claims SET status = 'failed', external_id = NULL WHERE tenant_id = 'A'").run()
  assert.deepEqual(await status(), { state: 'none', external_id: null, text: 'failed: Not pushed.', tracked: true })
  as('B')
  assert.equal((await post({ action: 'status', lead_id: 'lead-A' })).status, 404)
  assert.equal(providerCalls(), outboundCalls, 'status reads the claim without contacting the CRM')
})

// Instinct's HOLD on 17ee4c5: a lead the CRM already has (recorded success, or the user found it there) is never created
// again. A push returns the recorded result; only failed and resolved_not_created claims allow a new create.
test('response lost after a recorded success: the replayed push (and a reload) returns the recorded record, never a second create', async () => {
  reset()
  as('A'); answer = reply(JSON.stringify({ id: '1234' }), 201)
  let r = await push('A') // the response to this push is the one the user's browser lost
  assert.deepEqual([r.status, r.json.external_id, calls.length], [200, '1234', 1])
  for (let i = 0; i < 3; i++) { // retries, replays, a reload's push
    r = await push('A')
    assert.deepEqual([r.status, r.json.ok, r.json.already, r.json.external_id, r.json.message], [200, true, true, '1234', 'Already in HubSpot (contact 1234)'])
  }
  assert.equal(calls.length, 1, 'one create in total')
  assert.deepEqual((({ state, external_id, result, text }) => [state, external_id, result, text])((await post({ action: 'status', lead_id: 'lead-A' })).json), ['done', '1234', 'already', 'Already in HubSpot (record 1234)'])
  // "already there" cannot be resolved into a new create either
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: false })).status, 409)
})

test('"It is in my CRM" is durable: a later push returns done and never creates', async () => {
  db.prepare("DELETE FROM crm_push_claims").run(); calls.length = 0
  as('A'); answer = reply('{}')
  assert.equal((await push('A')).json.outcome, 'unknown')
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: true })).status, 200)
  for (let i = 0; i < 2; i++) {
    const r = await push('A')
    assert.deepEqual([r.status, r.json.already, r.json.external_id, r.json.message], [200, true, null, 'Already in your CRM'])
  }
  assert.equal(calls.length, 1, 'only the first, unknown attempt reached the CRM')
  // "It is not there" is the one way to a new create
  db.prepare("UPDATE crm_push_claims SET status = 'uncertain' WHERE tenant_id = 'A'").run()
  assert.equal((await post({ action: 'resolve', lead_id: 'lead-A', created: false })).status, 200)
  answer = reply(JSON.stringify({ id: '5678' }), 201)
  assert.equal((await push('A')).json.external_id, '5678')
  assert.equal(calls.length, 2)
})

test('Pipedrive create counter: one person created however many times the lead is pushed', async () => {
  db.prepare("DELETE FROM crm_push_claims").run(); calls.length = 0
  as('C'); answer = reply(JSON.stringify({ success: true, data: { id: 42 } }), 201)
  const rs = [await push('C'), await push('C'), await push('C')]
  const creates = calls.filter(u => u.startsWith('https://api.pipedrive.com/v1/persons')).length
  assert.equal(creates, 1)
  assert.deepEqual(rs.map(r => [r.status, r.json.external_id, r.json.already ?? false]), [[200, '42', false], [200, '42', true], [200, '42', true]])
  // A definite create refusal has no external ID; it can be retried.
  db.prepare("UPDATE crm_push_claims SET status = 'failed', external_id = NULL WHERE tenant_id = 'C'").run()
  assert.equal((await push('C')).json.result, 'created')
  assert.equal(calls.filter(u => u.startsWith('https://api.pipedrive.com/v1/persons')).length, 2)
})

// ---------- #365, the outbound half: stored record id, lookup before a retry, the result recorded per lead ----------
const reset = () => { db.prepare('DELETE FROM crm_push_claims').run(); db.prepare('DELETE FROM connector_audit').run(); calls.length = 0; reads.length = 0; accounts.clear(); notes.clear(); noteCalls.length = 0; accountCalls.length = 0; delayedNote = null; dropNoteResponse = false; refuseNote = false; lookup = lookupDown; read = truthfulRead }
test('#2352: unreadable CRM credential is repairable and the status omits credential details', async () => {
  const tenant = 'connection-repair-fixture'
  const stored = db.prepare("UPDATE tenant_connectors SET ciphertext = ? WHERE tenant_id = ? AND connector = 'crm'")
  const get = () => crm.GET(new NextRequest('http://localhost/api/crm'))
  const outboundCalls = providerCalls()
  as(tenant)
  saveCrmConfig(db, tenant, { provider: 'hubspot', key: 'synthetic-before' })
  stored.run('unreadable-fixture-credential', tenant)
  const broken = await get()
  assert.equal(broken.status, 503)
  assert.deepEqual(await broken.json(), { error: 'The saved CRM connection could not be read.', code: 'crm_credential_unreadable' })
  as('B')
  assert.deepEqual(await (await get()).json(), { configured: true, provider: 'hubspot' })
  setUser({ id: tenant, business_name: tenant, role: 'viewer' })
  assert.equal((await post({ action: 'save', provider: 'pipedrive', key: 'synthetic-replacement' })).status, 403)
  assert.equal((await get()).status, 503)
  as(tenant)
  const repaired = await post({ action: 'save', provider: 'pipedrive', key: 'synthetic-replacement' })
  assert.equal(repaired.status, 200)
  assert.deepEqual(await (await get()).json(), { configured: true, provider: 'pipedrive' })
  assert.equal(providerCalls(), outboundCalls)
})

const shown = async (ids: string) => ((await (await crm.GET(new NextRequest(`http://localhost/api/crm?leads=${ids}`)))!.json()) as { leads?: Record<string, { state: string; result: string | null; text: string; external_id: string | null; at: number | null; tracked: boolean }> }).leads ?? {}
const hubspotHas = (id: string) => () => new Response(JSON.stringify({ id, properties: { email: 'pat@synthetic.example', firstname: 'Pat', lastname: 'Example', company: 'Synthetic Co' }, archived: false }), { status: 200 })
const notThere = () => new Response(JSON.stringify({ message: 'resource not found' }), { status: 404 })

test('#365 the response to a create is lost: the lead shows "Result unknown, check your CRM"; the retry finds the contact and records it, with no second create', async () => {
  reset(); as('A')
  answer = () => { throw new TypeError('fetch failed') } // the request left; no answer came back
  let r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, r.json.result, calls.length], [502, 'unknown', 'unknown', 1])
  assert.deepEqual((await shown('lead-A'))['lead-A'], { state: 'unknown', external_id: null, result: 'unknown', text: 'Result unknown, check your CRM. HubSpot did not answer; the contact may or may not have been created', at: (await shown('lead-A'))['lead-A'].at, tracked: true })
  // HubSpot did create it (contact 808). The retry reads it by the lead's email and adopts it.
  lookup = hubspotHas('808')
  r = await push('A')
  assert.deepEqual([r.status, r.json.ok, r.json.result, r.json.already, r.json.external_id, r.json.message], [200, true, 'already', true, '808', 'Already in HubSpot (found contact 808)'])
  assert.equal(calls.length, 1, 'the only write was the first create')
  assert.deepEqual(claimOf('A'), [{ status: 'ok', external_id: '808' }])
  assert.deepEqual((({ state, result, text }) => [state, result, text])((await shown('lead-A'))['lead-A']), ['done', 'already', 'Already in HubSpot (record 808)'])
})

test('#365 an unknown push whose contact is not in the CRM: the retry looks first, then creates exactly once', async () => {
  reset(); as('A')
  answer = () => { throw new TypeError('fetch failed') }
  await push('A')
  lookup = notThere; answer = reply(JSON.stringify({ id: '909' }), 201)
  const r = await push('A')
  assert.deepEqual([r.status, r.json.result, r.json.external_id, r.json.message], [200, 'created', '909', 'Contact created in HubSpot'])
  assert.deepEqual(calls.length, 2)
  assert.ok(reads.findIndex(u => u.includes('idProperty=email')) === 0, 'the lookup came before the create')
  assert.deepEqual((({ result, text }) => [result, text])((await shown('lead-A'))['lead-A']), ['created', 'Created in HubSpot (record 909)'])
})

test('#365 a second push of a lead dazl created adds what is empty in that record by its stored id, never creates; two tabs send one update', async () => {
  reset(); as('A')
  // pushed before dazl had an email for the lead
  db.prepare("UPDATE leads SET contact = NULL WHERE id = 'lead-A'").run()
  try {
    answer = reply(JSON.stringify({ id: '1234' }), 201)
    assert.equal((await push('A')).json.result, 'created')
    // an email was found since; the contact in HubSpot still has none
    db.prepare("UPDATE leads SET contact = 'pat@synthetic.example' WHERE id = 'lead-A'").run()
    read = () => new Response(JSON.stringify({ id: '1234', properties: { email: null, firstname: 'Pat', lastname: 'Example', company: 'Synthetic Co' }, archived: false }), { status: 200 })
    const written: string[] = []
    const rs = await overlappingPushes('A', u => { written.push(u); return Response.json({ id: '1234' }) })
    assert.deepEqual(written, ['https://api.hubapi.com/crm/v3/objects/contacts/1234'], 'one PATCH to the stored record, and no create')
    assert.deepEqual(rs.map(r => [r.status, r.json.result ?? r.json.outcome]).sort(), [[200, 'updated'], [409, 'in_progress']])
    assert.deepEqual(claimOf('A'), [{ status: 'ok', external_id: '1234' }])
    assert.equal((await shown('lead-A'))['lead-A'].text, 'Updated in HubSpot (record 1234)')
    // HubSpot refuses the next update: the lead keeps its record, and the card says why nothing changed
    answer = () => new Response(JSON.stringify({ message: 'Property values were not valid' }), { status: 400 })
    const r = await push('A')
    assert.deepEqual([r.status, r.json.outcome, r.json.external_id], [502, 'failed', '1234'])
    assert.deepEqual(claimOf('A'), [{ status: 'ok', external_id: '1234' }])
    assert.equal((await shown('lead-A'))['lead-A'].text, 'In HubSpot (record 1234). HubSpot did not update contact 1234: HubSpot 400: Property values were not valid. Nothing else was created.')
    // once the CRM holds a value (here a salesperson's own), pushing again writes nothing
    read = () => new Response(JSON.stringify({ id: '1234', properties: { email: 'patricia@corrected.example', firstname: 'Patricia', lastname: 'Example', company: 'Synthetic Co' }, archived: false }), { status: 200 })
    answer = () => { throw new Error('nothing may be written') }
    const same = await push('A')
    assert.deepEqual([same.status, same.json.result, same.json.external_id], [200, 'already', '1234'])
  } finally { db.prepare("UPDATE leads SET contact = 'pat@synthetic.example' WHERE id = 'lead-A'").run() }
})

// Review of #2388: a contact dazl did not create (HubSpot named it for a duplicate email) is linked, never written.
test('#365 a lead linked to a contact that was already in the CRM: pushing again reads it and never writes, whatever it holds', async () => {
  reset(); as('A'); read = null
  answer = u => u.endsWith('/contacts')
    ? new Response(JSON.stringify({ message: 'Contact already exists. Existing ID: 77' }), { status: 409 })
    : new Response(JSON.stringify({ id: '77', properties: { email: 'pat@synthetic.example', firstname: 'Alice', lastname: null, company: null }, archived: false }), { status: 200 })
  let r = await push('A')
  assert.deepEqual([r.status, r.json.result, r.json.external_id], [200, 'already', '77'])
  const outboundCalls = providerCalls()
  r = await push('A')
  assert.deepEqual([r.status, r.json.result, r.json.external_id], [200, 'already', '77'])
  assert.equal(providerCalls() - outboundCalls, 2, 'only the connected account and the unowned contact are read')
  assert.equal((await shown('lead-A'))['lead-A'].text, 'Already in HubSpot (record 77)')
})

// Review of #2388: a stored record that stops answering by id does not release the lead while the lookup is inconclusive.
test('#365 the stored contact answers 404 and the lookup by email cannot be made: unknown, the claim keeps its record, nothing is created', async () => {
  reset(); as('A'); answer = reply(JSON.stringify({ id: '1234' }), 201)
  await push('A')
  calls.length = 0; read = u => u.includes('/contacts/1234?') ? notThere() : truthfulRead(u) // the lookup by email stays down (503)
  let r = await push('A')
  assert.deepEqual([r.status, r.json.outcome, calls.length], [502, 'unknown', 0])
  assert.deepEqual(claimOf('A'), [{ status: 'uncertain', external_id: '1234' }])
  assert.match((await shown('lead-A'))['lead-A'].text, /^Result unknown, check your CRM\. HubSpot no longer shows contact 1234/)
  // HubSpot can be asked again and has no contact with that email either: now it is gone, and only a new push creates
  lookup = notThere; answer = reply(JSON.stringify({ id: '5678' }), 201)
  r = await push('A')
  assert.deepEqual([r.status, r.json.result, r.json.external_id, calls.length], [200, 'created', '5678', 1])
})

test('#365 a failed push is recorded with the CRM\'s reason and stays retryable; no key or token is in any recorded text', async () => {
  reset(); as('C')
  answer = () => new Response(JSON.stringify({ success: false, error: 'Name must be given.' }), { status: 400 })
  const r = await push('C')
  assert.deepEqual([r.status, r.json.outcome, r.json.error], [502, 'failed', 'Pipedrive 400: Name must be given.'])
  assert.deepEqual((({ state, result, text }) => [state, result, text])((await shown('lead-C'))['lead-C']), ['none', 'failed', 'Not pushed: Pipedrive 400: Name must be given.'])
  const stored = JSON.stringify(db.prepare('SELECT * FROM crm_push_claims').all()) + JSON.stringify(db.prepare('SELECT * FROM connector_audit').all()) + JSON.stringify(r.json)
  assert.ok(!stored.includes('synthetic-key'), 'the API token is in the request URL only')
})

test('#365 the per-lead results are read for the signed-in workspace only, and reading them sends nothing', async () => {
  reset(); as('A'); answer = reply(JSON.stringify({ id: '1234' }), 201)
  await push('A')
  const outboundCalls = providerCalls()
  assert.deepEqual(Object.keys(await shown('lead-A,lead-B,lead-C,nope')), ['lead-A'])
  as('B')
  assert.deepEqual(await shown('lead-A,lead-B'), {}, "B sees nothing of A's push, even asking for A's lead id")
  assert.equal((await post({ action: 'push', lead_id: 'lead-A' })).status, 404)
  assert.equal(providerCalls(), outboundCalls)
  setUser(null as never)
  assert.equal((await crm.GET(new NextRequest('http://localhost/api/crm?leads=lead-A')))!.status, 401)
})

test('#365 HubSpot: a private app can confirm its account without the account-details scope; an unreadable account cannot push', async () => {
  reset(); as('A')
  try {
    accounts.set('synthetic-unverified', 0)
    saveCrmConfig(db, 'A', { provider: 'hubspot', key: 'synthetic-unverified' })
    const failed = await push('A')
    assert.equal(failed.status, 502)
    assert.match(String(failed.json.error), /could not verify the connected CRM account/)
    assert.deepEqual([calls.length, reads.length, noteCalls.length], [0, 0, 0])
    accounts.set('synthetic-private-app', 0)
    saveCrmConfig(db, 'A', { provider: 'hubspot', key: 'synthetic-private-app' })
    answer = () => Response.json({ id: '4321' }, { status: 201 })
    assert.equal((await push('A')).json.result, 'created')
    assert.equal(calls.length, 1)
  } finally { saveCrmConfig(db, 'A', { provider: 'hubspot', key: 'synthetic-key-A' }) }
})

for (const [tenant, provider] of [['A', 'hubspot'], ['C', 'pipedrive']] as const) {
  const baseKey = `synthetic-key-${tenant}`
  const id = '4321'
  const connect = (key: string) => saveCrmConfig(db, tenant, { provider, key })
  const updateSource = db.prepare('UPDATE leads SET source_url = ? WHERE id = ?')
  const leadId = `lead-${tenant}`
  const newSource = 'https://sqlite.org/releaselog/3_50_1.html'
  const oldSource = 'https://sqlite.org/releaselog/3_50_0.html'
  const prepare = () => {
    reset(); as(tenant); connect(baseKey)
    updateSource.run(oldSource, leadId)
    answer = () => Response.json(provider === 'hubspot' ? { id } : { success: true, data: { id: Number(id) } }, { status: 201 })
  }
  const restore = () => { connect(baseKey); updateSource.run('https://news.example/a', leadId) }
  const reload = async () => (await shown(leadId))[leadId]
  const notePosts = () => noteCalls.filter(call => call === 'POST /v1/notes' || call === 'POST /crm/v3/objects/notes').length

  test(`#365 ${provider}: a different account cannot use the saved ID; the same account works with a rotated key`, async () => {
    prepare()
    try {
      assert.equal((await push(tenant)).json.external_id, id)
      updateSource.run(newSource, leadId)
      accounts.set('synthetic-other-account', 97)
      connect('synthetic-other-account')
      const traffic = calls.length + reads.length + noteCalls.length
      const refused = await push(tenant)
      assert.equal(refused.status, 409)
      assert.match(String(refused.json.error), /different CRM account/)
      assert.equal(calls.length + reads.length + noteCalls.length, traffic, 'a reused ID must not be read or written in another account')
      connect('synthetic-rotated-key')
      assert.equal((await push(tenant)).json.result, 'updated')
      assert.equal(calls.length, 1, 'same account, original contact create only')
      assert.equal(notePosts(), 1)
      assert.match(notes.get(96)?.[0].body ?? '', /3_50_1\.html/)
    } finally { restore() }
  })

  test(`#365 ${provider}: a legacy link needs the original account and a matching contact`, async () => {
    prepare()
    const confirm = (external_id = id) => post({ action: 'push', lead_id: leadId, confirm_link: { provider, external_id, account_id: '96' } })
    try {
      assert.equal((await push(tenant)).json.external_id, id)
      db.prepare('UPDATE crm_push_claims SET account_id = NULL WHERE tenant_id = ?').run(tenant)
      updateSource.run(newSource, leadId)
      const callsBefore = [calls.length, reads.length, noteCalls.length]
      accounts.set('synthetic-other-account', 97)
      connect('synthetic-other-account')
      // Both accounts would return the same ID and email. That is not proof of the original account.
      const prompt = await push(tenant)
      assert.deepEqual([prompt.status, prompt.json.outcome, prompt.json.external_id, prompt.json.provider], [409, 'confirm_link', id, provider])
      assert.equal((await confirm()).json.outcome, 'link_mismatch')
      assert.deepEqual([calls.length, reads.length, noteCalls.length], callsBefore, 'an unconfirmed account does not reach the contact or its notes')
      connect(baseKey)
      assert.equal((await confirm('9876')).status, 409)
      assert.deepEqual([calls.length, reads.length, noteCalls.length], callsBefore, 'an old confirmation cannot apply to a different record')
      read = async u => new Response((await truthfulRead(u).text()).replaceAll('pat@synthetic.example', 'wrong@else.example'))
      const refused = await confirm()
      assert.equal(refused.status, 502)
      assert.match(String(refused.json.error), /could not re-confirm/)
      assert.equal(noteCalls.length, callsBefore[2], 'the note label cannot authorize a write to an unrelated contact')
      read = truthfulRead
      assert.equal((await confirm()).json.result, 'updated')
      assert.equal(notePosts(), 1)
      assert.match(notes.get(96)?.[0].body ?? '', /3_50_1\.html/)
    } finally { restore() }
  })

  test(`#365 ${provider}: an interrupted legacy confirmation cannot clear or recreate the saved contact`, async () => {
    prepare()
    try {
      const claimedAt = Math.floor(Date.now() / 1000) - STALE_CLAIM_SECONDS - 2
      const first = claimPush(db, tenant, provider, leadId, claimedAt)
      assert.ok('attemptId' in first)
      assert.ok(finishClaim(db, tenant, provider, leadId, first.attemptId, 'ok', id, claimedAt, { result: 'created' }))
      assert.ok(reclaimPush(db, tenant, provider, leadId, claimedAt + 1, '96', id), 'the request stopped before its first checkpoint')

      accounts.set('synthetic-other-account', 97)
      connect('synthetic-other-account')
      assert.equal((await post({ action: 'resolve', lead_id: leadId, created: false })).status, 409)
      const standing = await reload()
      assert.deepEqual([standing.state, standing.external_id], ['done', id])
      assert.equal((await push(tenant)).json.outcome, 'confirm_link')
      assert.deepEqual([calls.length, reads.length, noteCalls.length], [0, 0, 0])

      connect(baseKey)
      assert.equal((await push(tenant)).json.outcome, 'confirm_link', 'retry must request the original account again')
      const refreshed = await post({ action: 'push', lead_id: leadId, confirm_link: { provider, external_id: id, account_id: '96' } })
      assert.deepEqual([refreshed.status, refreshed.json.result, refreshed.json.external_id], [200, 'updated', id])
      assert.equal(calls.length, 0, 'confirmation did not recreate the contact')
      assert.equal(notePosts(), 1)
    } finally { restore() }
  })

  test(`#365 ${provider}: a confirmed contact refusal does not bind the lead to the old account`, async () => {
    prepare()
    try {
      const accept = answer
      answer = reply(JSON.stringify({ message: 'The request was rejected', success: false }), 400)
      assert.equal((await push(tenant)).json.outcome, 'failed')
      assert.equal(notePosts(), 0)
      accounts.set('synthetic-other-account', 97)
      connect('synthetic-other-account')
      answer = accept
      assert.equal((await push(tenant)).json.result, 'created')
      assert.equal(notePosts(), 1)
      connect(baseKey)
      assert.equal((await push(tenant)).status, 409, 'the confirmed replacement account now owns the claim')
      assert.equal(calls.length, 2)
    } finally { restore() }
  })

  test(`#365 ${provider}: a lost note response survives reload and an empty lookup without a resend`, async () => {
    prepare()
    try {
      dropNoteResponse = true
      const first = await push(tenant)
      assert.deepEqual([first.status, first.json.result, first.json.external_id], [200, 'created', id])
      assert.match(String(first.json.message), /evidence note could not be confirmed/)
      const refreshed = await reload()
      assert.deepEqual([refreshed.state, refreshed.result, refreshed.external_id], ['done', 'created', id])
      assert.match(refreshed.text, /evidence note could not be confirmed\. Push again/)
      db.prepare("UPDATE crm_push_claims SET status = 'pending', claimed_at = ? WHERE tenant_id = ?").run(Math.floor(Date.now() / 1000) - 301, tenant)
      const status = await post({ action: 'status', lead_id: leadId })
      assert.equal(status.json.text, refreshed.text, 'an abandoned attempt still has the same confirmed contact and warning')
      assert.equal((await post({ action: 'resolve', lead_id: leadId, created: false })).status, 409, 'an unresolved note is not an unresolved contact')
      assert.equal((await push(tenant)).status, 502, 'an empty lookup has not settled the original create')
      assert.equal(notePosts(), 1)
      assert.equal(calls.length, 1)
      const deliver = delayedNote
      assert.ok(deliver)
      deliver()
      updateSource.run(newSource, leadId)
      assert.equal((await push(tenant)).json.result, 'updated')
      assert.equal((await reload()).text, `Updated in ${provider === 'hubspot' ? 'HubSpot' : 'Pipedrive'} (record ${id})`)
      assert.equal(notePosts(), 1)
      assert.equal(calls.length, 1)
      assert.match(notes.get(96)?.[0].body ?? '', /3_50_1\.html/)
      console.log(`${provider}: one contact and one note POST after a lost response, empty lookup, and late settlement; reloaded warning clears after refresh`)
    } finally { restore() }
  })
}

test('#365 Pipedrive: a definite note refusal allows another note attempt without recreating the person', async () => {
  reset(); as('C')
  answer = () => Response.json({ success: true, data: { id: 4321 } }, { status: 201 })
  refuseNote = true
  const first = await push('C')
  assert.deepEqual([first.status, first.json.result, first.json.external_id], [200, 'created', '4321'])
  assert.match((await shown('lead-C'))['lead-C'].text, /evidence note could not be confirmed/)
  assert.equal(notes.get(96)?.length, 0)
  refuseNote = false
  const retry = await push('C')
  assert.deepEqual([retry.status, retry.json.result, retry.json.external_id], [200, 'updated', '4321'])
  assert.equal(calls.length, 1, 'only the first push created a person')
  assert.equal(noteCalls.filter(call => call === 'POST /v1/notes').length, 2)
  assert.equal(notes.get(96)?.length, 1, 'only the accepted note exists')
  assert.doesNotMatch((await shown('lead-C'))['lead-C'].text, /note could not be confirmed/)
})
