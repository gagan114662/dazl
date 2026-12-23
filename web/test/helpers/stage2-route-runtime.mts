import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateScan, createJob } from '../../lib/scan/store.ts'
import { withCompanyList } from '../../lib/scan/company-list-store.ts'
import { enrichKey, tenantKey } from '../../lib/search/stage2.ts'
import { GET, POST } from '../../app/api/scan/companies/enrich/route.ts'

// Drives 'GET /api/scan/companies/enrich' and 'POST /api/scan/companies/enrich' as two accounts.
const calls: { url: string; method: string; body: { key: string; tenant: string; request: string; companies: { id: string }[] } | null }[] = []
let workerDown = false
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input), method = init?.method ?? 'GET'
  calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null })
  if (url.startsWith('http://worker')) {
    if (workerDown) throw new Error('ECONNREFUSED')
    return method === 'POST' ? Response.json({ state: 'running' }, { status: 202 }) : Response.json({ state: 'running' })
  }
  return Response.json({ rows: [{ id: 'c1', name: 'Harbour Dental', website: 'https://harbourdental.example.com/', own_site: true }] })
}) as typeof fetch

const db = new Database(':memory:')
migrateScan(db); setScanDb(db)
const job = createJob(db, 'A', { business_name: 'Acme', industry: 'test', location: 'test' })
const list = { id: 'a'.repeat(24), release: '2026-12-16', total: 1, kept: 1, with_website: 1, with_email: 0, places: ['Halifax'], kinds: ['dentist'] }
db.prepare("UPDATE scan_jobs SET status='done', query=?, live_progress=? WHERE id=?").run('dentists in Halifax', withCompanyList(null, { list }), job)

const get = (id = job) => GET(new NextRequest(`http://localhost/api/scan/companies/enrich?job_id=${id}`))
const post = (id = job) => POST(new NextRequest('http://localhost/api/scan/companies/enrich', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' }, body: JSON.stringify({ job_id: id }) }))
const as = (id: string) => setUser({ id, business_name: id })
const on = () => Object.assign(process.env, { DAZL_STAGE2: '1', DAZL_STAGE2_URL: 'http://worker', DAZL_STAGE2_TOKEN: 't'.repeat(32), DAZL_STAGE2_TEST_USERS: 'A,B' })

test('off by default: nothing leaves the app', async () => {
  as('A')
  assert.equal((await (await get()).json()).state, 'off')
  assert.equal((await post()).status, 404)
  assert.equal(calls.length, 0)
})

test('another account\'s search answers like a missing one and reaches no worker', async () => {
  on(); as('B')
  assert.equal((await get()).status, 404)
  assert.equal((await post()).status, 404)
  assert.equal(calls.length, 0)
})

test('the owner of the search sends only their best companies, under their own key', async () => {
  on(); as('A')
  const r = await post()
  assert.equal(r.status, 202)
  const sent = calls.find(c => c.url === 'http://worker/enrich')!
  assert.ok(sent.body)
  assert.equal(sent.body.tenant, tenantKey('A'))
  assert.equal(sent.body.key, enrichKey('A', job))
  assert.equal(sent.body.request, 'dentists in Halifax')
  assert.deepEqual(sent.body.companies.map(c => c.id), ['c1'])
  assert.equal((await (await get()).json()).state, 'running')
})

test('a worker that is down is said so; the search and its list are untouched', async () => {
  on(); as('A'); workerDown = true
  const before = db.prepare('SELECT status, live_progress FROM scan_jobs WHERE id=?').get(job)
  assert.equal((await (await post()).json()).state, 'unavailable')
  const r = await get()
  assert.equal(r.status, 200)
  assert.equal((await r.json()).state, 'unavailable')
  assert.deepEqual(db.prepare('SELECT status, live_progress FROM scan_jobs WHERE id=?').get(job), before)
})
