// #1711 (verifier, 2026-12-19): "Specific draft links can lose an old email when 200 more recent messages fill the
// account list." Driven through the real GET /api/outreach handler on a disposable SQLite store.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NextRequest } from 'next/server'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { GET } from '../../app/api/outreach/route.ts'

const old = '1'.repeat(24), oldLead = '2'.repeat(24), job = '3'.repeat(24), theirs = '4'.repeat(24), theirJob = '5'.repeat(24)
type Row = { id: string; lead_id: string; status: string }
const list = async (query = ''): Promise<Row[]> => {
  const r = await GET(new NextRequest('https://dazl.test/api/outreach' + query, { headers: { host: 'dazl.test' } }))
  assert.equal(r.status, 200)
  return (await r.json()).messages
}
function fixture() {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  setScanDb(db)
  setUser({ id: 'account-a', business_name: 'Seller' })
  const scan = db.prepare("INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location) VALUES (?, ?, 'running', 'Seller', 'Software', 'Anywhere')")
  scan.run(job, 'account-a'); scan.run(theirJob, 'account-b')
  const lead = db.prepare("INSERT INTO leads (id, scan_job_id, company, signal, source_url) VALUES (?, ?, 'Company', 'A dated public signal', 'https://company.example/news')")
  lead.run(oldLead, job); lead.run('6'.repeat(24), theirJob)
  const ins = db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, created_at) VALUES (?, ?, ?, ?, 'Subject', 'A complete saved message with a purpose.', ?, ?)")
  ins.run(old, 'account-a', oldLead, 'buyer@company.example', 'draft', 1000)
  ins.run(theirs, 'account-b', '6'.repeat(24), 'other@company.example', 'draft', 1000)
  for (let i = 0; i < 205; i++) ins.run(String(i).padStart(24, 'a'), 'account-a', String(i).padStart(24, 'b'), `s${i}@company.example`, 'sent', 2000 + i)
  return db
}

test('#1711 the plain list is still the newest 200, and a link naming one old email, its lead or its search still reaches it', async t => {
  const db = fixture()
  t.after(() => db.close())
  const plain = await list()
  assert.equal(plain.length, 200)
  assert.ok(!plain.some(m => m.id === old), 'the fixture really pushes the old draft out of the newest 200')
  for (const query of [`?message_id=${old}`, `?lead_id=${oldLead}`, `?job_id=${job}`, `?job_id=${job}&message_id=${old}`]) {
    const rows = await list(query)
    assert.equal(rows.filter(m => m.id === old).length, 1, query + ' carries the old draft exactly once')
    assert.equal(rows.length, 201, query + ' keeps the newest 200 beside it')
    assert.equal(rows.at(-1)?.id, old, 'still newest first')
  }
  const recent = (await list())[0]
  assert.equal((await list(`?message_id=${recent.id}`)).length, 200, 'an email already in the list is not repeated')
})

test('#1711 a link never reaches another workspace\'s email, lead or search, and a malformed id asks for nothing', async t => {
  const db = fixture()
  t.after(() => db.close())
  for (const query of [`?message_id=${theirs}`, `?lead_id=${'6'.repeat(24)}`, `?job_id=${theirJob}`, '?message_id=%27%20OR%201=1', '?lead_id=nope', '?job_id=doesnotexist123']) {
    const rows = await list(query)
    assert.equal(rows.length, 200, query)
    assert.ok(!rows.some(m => m.id === theirs || m.id === old), query)
  }
  setUser({ id: 'account-b', business_name: 'Other' })
  for (const query of [`?message_id=${old}`, `?lead_id=${oldLead}`, `?job_id=${job}`]) {
    assert.deepEqual((await list(query)).map(m => m.id), [theirs], query + ' shows the other workspace only its own email')
  }
  // a search that belongs to this workspace cannot pull in an email whose lead sits in someone else's search
  db.prepare('UPDATE outreach_messages SET lead_id = ? WHERE id = ?').run(oldLead, theirs)
  assert.deepEqual((await list(`?job_id=${job}`)).map(m => m.id), [theirs])
  assert.deepEqual((await list(`?job_id=${theirJob}`)).map(m => m.id), [theirs])
})
