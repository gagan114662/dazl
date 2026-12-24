// #2591 row 2: the REAL search-memory route. A workspace sees what dazl remembers for its next search and forgets one item at
// a time; another workspace sees and forgets none of it; with DAZL_HERMES_MEMORY unset the route does not exist.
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
import { sqliteDb } from '../../lib/db/client.ts'
import { createQueryJob } from '../../lib/scan/store.ts'
import { rejectLead } from '../../lib/scan/feedback.ts'
import { writeMemory } from '../../lib/memory.ts'

process.env.DB_PATH ??= path.join(mkdtempSync(path.join(tmpdir(), 'dazl-mem-')), 'app.db')
const { GET, DELETE } = await import('../../app/api/settings/search-memory/route.ts')

globalThis.fetch = (async () => { throw new Error('Unexpected network call') }) as typeof fetch
let n = 0
const req = (method: string, body?: unknown) => new NextRequest('http://localhost/api/settings/search-memory', { method, headers: { 'content-type': 'application/json', host: 'localhost', origin: 'http://localhost', 'x-forwarded-for': `10.4.0.${++n}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
type Remembered = { sells: string; rejected: { id: string; company: string; reason: string }[]; replied: { key: string; company: string; reply: string }[] }

async function setup() {
  const db = new Database(':memory:'); migrateAllSqlite(db); setScanDb(db)
  const job = createQueryJob(db, 'A', { query: 'Dental clinics opening a new location', seller: 'Clinic fit-out contractor' })
  const rejected = randomBytes(12).toString('hex'), replied = randomBytes(12).toString('hex')
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const ins = db.prepare('INSERT INTO leads (id, scan_job_id, company, name, contact, signal, source_url, company_domain, confidence, score) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 70, 70)')
  ins.run(rejected, job, 'Harbour Smiles', '', null, 'Harbour Smiles is opening a new location this spring', 'https://news.example/h', 'harboursmiles.example')
  ins.run(replied, job, 'Northwind Dental', '', null, 'Northwind Dental will open its second clinic', 'https://news.example/n', 'northwind-dental.example')
  const r = await rejectLead(sqliteDb(db), 'A', rejected, { reason: 'wrong_location' })
  assert.equal(r.status, 'rejected')
  db.prepare('INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('g1', 'A', 't1', replied, 'owner@northwind-dental.example', 'Yes, send me times', 'positive', Math.floor(Date.now() / 1000))
  await writeMemory(sqliteDb(db), 'A', { positioning: 'Clinic fit-out contractor' })
  return { db, feedbackId: r.status === 'rejected' ? r.feedback.id : '' }
}
const read = async () => (await (await GET()).json()) as Remembered
const active = (db: Database.Database) => db.prepare('SELECT count(*) FROM lead_feedback WHERE reset_at IS NULL').pluck().get()

test("'GET /api/settings/search-memory' and 'DELETE /api/settings/search-memory' do not exist while DAZL_HERMES_MEMORY is unset", async () => {
  delete process.env.DAZL_HERMES_MEMORY
  const { db, feedbackId } = await setup()
  setUser({ id: 'A', business_name: 'Acme' })
  assert.equal((await GET()).status, 404)
  assert.equal((await DELETE(req('DELETE', { kind: 'rejection', id: feedbackId }))).status, 404)
  assert.equal(active(db), 1, 'nothing was forgotten')
})

test('#2591 a workspace sees what its next search remembers and forgets one item at a time', async () => {
  process.env.DAZL_HERMES_MEMORY = '1'
  const { db, feedbackId } = await setup()
  setUser({ id: 'A', business_name: 'Acme' })
  const seen = await read()
  assert.equal(seen.sells, 'Clinic fit-out contractor')
  assert.deepEqual(seen.rejected.map(r => [r.id, r.company, r.reason]), [[feedbackId, 'Harbour Smiles', 'wrong_location']])
  assert.deepEqual(seen.replied.map(r => [r.company, r.reply]), [['Northwind Dental', 'interested']])

  assert.equal((await DELETE(req('DELETE', { kind: 'rejection' }))).status, 400, 'a forget names the item')
  assert.equal((await DELETE(req('DELETE', { kind: 'person', id: feedbackId }))).status, 400)
  setUser({ id: 'A', business_name: 'Acme', role: 'viewer' })
  assert.equal((await DELETE(req('DELETE', { kind: 'rejection', id: feedbackId }))).status, 403, 'a viewer cannot change what the workspace remembers')
  setUser({ id: 'A', business_name: 'Acme' })

  const one = await DELETE(req('DELETE', { kind: 'rejection', id: feedbackId }))
  assert.equal(one.status, 200); assert.deepEqual(await one.json(), { forgotten: true })
  assert.equal((await DELETE(req('DELETE', { kind: 'rejection', id: feedbackId }))).status, 404, 'an item already forgotten is gone')
  const two = await DELETE(req('DELETE', { kind: 'reply', key: seen.replied[0].key }))
  assert.equal(two.status, 200)
  const after = await read()
  assert.deepEqual([after.rejected, after.replied], [[], []])
  assert.equal(active(db), 0)
})

test("another workspace calling 'GET /api/settings/search-memory' and 'DELETE /api/settings/search-memory' with A's ids sees and forgets nothing", async () => {
  process.env.DAZL_HERMES_MEMORY = '1'
  const { db, feedbackId } = await setup()
  setUser({ id: 'A', business_name: 'Acme' })
  const key = (await read()).replied[0].key
  setUser({ id: 'B', business_name: 'Other' })
  assert.deepEqual(await read(), { sells: '', rejected: [], replied: [] })
  assert.equal((await DELETE(req('DELETE', { kind: 'rejection', id: feedbackId }))).status, 404)
  assert.equal((await DELETE(req('DELETE', { kind: 'reply', key }))).status, 404)
  assert.equal(active(db), 1)
  setUser({ id: 'A', business_name: 'Acme' })
  const mine = await read()
  assert.deepEqual([mine.rejected.length, mine.replied.length], [1, 1], "A's memory is unchanged")
})
