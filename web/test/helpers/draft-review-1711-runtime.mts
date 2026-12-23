import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NextRequest } from 'next/server'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { PATCH, POST } from '../../app/api/outreach/[id]/route.ts'
import { GET, POST as createDraftRoute } from '../../app/api/outreach/route.ts'
import { saveMemory } from '../../lib/memory.ts'

const tenant = 'account-a'
const id = '1'.repeat(24)
const patch = (body: object) => PATCH(new NextRequest('https://dazl.test/api/outreach/' + id, {
  method: 'PATCH', headers: { host: 'dazl.test', origin: 'https://dazl.test', 'content-type': 'application/json' },
  body: JSON.stringify(body),
}), { params: Promise.resolve({ id }) })
const undo = (words_rev: unknown = 4) => patch({ action: 'undo_approval', words_rev })
function fixture() {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  setScanDb(db)
  setUser({ id: tenant, business_name: 'Seller' })
  db.prepare(`INSERT INTO outreach_messages
    (id,tenant_id,lead_id,to_email,subject,body,status,approved_hash,words_rev)
    VALUES (?,?, 'lead', 'buyer@example.test', 'Subject', 'A complete saved message with a purpose.', 'approved', 'old', 4)`).run(id,tenant)
  return db
}
test('undo only a standalone approved revision, without changing its text or sending', async t => {
  const db = fixture()
  t.after(() => db.close())
  const list = await GET()
  const item = (await list.json()).messages[0]
  assert.equal(item.approval_revision, 4)
  const answer = await undo(item.approval_revision)
  assert.equal(answer.status, 200)
  assert.deepEqual(await answer.json(), { ok: true, status: 'draft' })
  assert.deepEqual(db.prepare('SELECT status, approved_hash, subject, body, words_rev, sent_at, attempts FROM outreach_messages').get(),
    { status: 'draft', approved_hash: null, subject: 'Subject', body: 'A complete saved message with a purpose.', words_rev: 5, sent_at: null, attempts: 0 })
  assert.equal((await undo()).status, 409)
  db.prepare("UPDATE outreach_messages SET status = 'approved', approved_hash = 'new'").run()
  assert.equal((await undo()).status, 409, 'a stale click cannot undo a later approval')
})

test('another workspace, a viewer, a stale edit, an already claimed, sending, uncertain or final message cannot be undone', async t => {
  const db = fixture()
  t.after(() => db.close())
  setUser({ id: 'account-b', business_name: 'Other' })
  assert.equal((await undo()).status, 409)
  setUser({ id: tenant, business_name: 'Viewer', role: 'viewer' })
  assert.equal((await undo()).status, 403)
  setUser({ id: tenant, business_name: 'Owner' })
  assert.equal((await undo('4')).status, 400)
  db.prepare("UPDATE outreach_messages SET subject = 'New subject', words_rev = 5").run()
  assert.equal((await undo()).status, 409)
  db.prepare('UPDATE outreach_messages SET claimed_at = 100').run()
  assert.equal((await (await GET()).json()).messages[0].approval_revision, null, 'a claim hides the undo action')
  assert.equal((await undo(5)).status, 409)
  for (const status of ['sending', 'uncertain', 'sent']) {
    db.prepare('UPDATE outreach_messages SET status = ?, claimed_at = NULL').run(status)
    assert.equal((await undo(5)).status, 409)
    assert.deepEqual(db.prepare('SELECT status, subject, words_rev FROM outreach_messages').get(), { status, subject: 'New subject', words_rev: 5 })
  }
})

test('undo never detaches a sequence or an automatic first touch', async t => {
  const db = fixture()
  t.after(() => db.close())
  db.prepare("INSERT INTO sequences(id,tenant_id,lead_id,message_id,to_email,status) VALUES ('seq',?,'lead',?,'buyer@example.test','approved')").run(tenant,id)
  assert.equal((await undo()).status, 409)
  assert.equal((await (await GET()).json()).messages[0].approval_revision, null)
  db.prepare('DELETE FROM sequences').run()
  db.prepare("INSERT INTO autopilot_work(message_id,tenant_id,lead_id,reason,authority) VALUES (?,?,'lead','held','opaque')").run(id,tenant)
  assert.equal((await undo()).status, 409)
  assert.equal((await (await GET()).json()).messages[0].approval_revision, null)
  assert.equal(db.prepare('SELECT status FROM outreach_messages').pluck().get(), 'approved')
})

test('subject and body placeholders fail without replacing a saved draft or its approval', async t => {
  const db = fixture()
  t.after(() => db.close())
  for (const [subject,body] of [['Intro to {company}', 'A complete message for a particular buyer.'], ['Hello', 'Here is a note for {{ first_name }} to review.']]) {
    const answer = await patch({ subject, body })
    assert.equal(answer.status, 422)
    assert.equal((await answer.json()).error, 'placeholder')
  }
  assert.deepEqual(db.prepare('SELECT status, subject, words_rev FROM outreach_messages').get(), { status: 'approved', subject: 'Subject', words_rev: 4 })
})


test('a research-only saved draft carries the current proof hold through the actual draft list', async t => {
  const db = fixture()
  t.after(() => db.close())
  db.prepare("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status) VALUES ('job',?,'Seller','industry','city','running')").run(tenant)
  db.prepare(`INSERT INTO leads(id, scan_job_id, company, source_kind, signal, source_url, fit, timing_note)
    VALUES ('lead', 'job', 'Buyer', 'discover', 'A current reason needs checking', 'https://buyer.example/news', 4, 'The page prints no date.')`).run()
  db.prepare("UPDATE outreach_messages SET status='draft', approved_hash = NULL").run()
  const message = (await (await GET()).json()).messages[0]
  assert.equal(message.currentness_held, true)
  assert.equal(message.approval_revision, null)
})

const approval = (action: string, words_rev?: unknown) => POST(new NextRequest('https://dazl.test/api/outreach/' + id, {
  method: 'POST', headers: { host: 'dazl.test', origin: 'https://dazl.test', 'content-type': 'application/json' },
  body: JSON.stringify({ action, words_rev }),
}), { params: Promise.resolve({ id }) })

test('#1711 an older editor cannot replace a later save or silently withdraw a new approval', async t => {
  const db = fixture()
  t.after(() => db.close())
  const saved = () => db.prepare('SELECT subject,words_rev,approved_hash,status FROM outreach_messages WHERE id=?').get(id)
  const before = saved()
  const words = { subject: 'Revised', body: 'A complete revision from the other tab.' }
  for (const revision of [{ words_rev: 3, reviewed_status: 'approved' }, { words_rev: 4, reviewed_status: 'draft' }, {}, { words_rev: '4' }]) {
    const response = await patch({ ...words, ...revision })
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error, 'draft_changed')
    assert.deepEqual(saved(), before)
  }
  const version = (await (await GET()).json()).messages[0].draft_revision
  assert.equal(version, 4)
  assert.equal((await patch({ ...words, words_rev: version, reviewed_status: 'approved' })).status, 200)
  assert.deepEqual(saved(), { subject: 'Revised', words_rev: 5, approved_hash: null, status: 'draft' })
  const again = await patch({ ...words, subject: 'Overwrite', words_rev: version, reviewed_status: 'draft' })
  assert.equal(again.status, 409)
  assert.deepEqual(saved(), { subject: 'Revised', words_rev: 5, approved_hash: null, status: 'draft' })
})

test('#1711 stale approval cannot approve unseen words and a legacy placeholder cannot be approved directly', async t => {
  const db = fixture()
  t.after(() => db.close())
  db.prepare("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status) VALUES ('job',?,'Seller','industry','city','running')").run(tenant)
  db.prepare("INSERT INTO leads(id,scan_job_id,company,contact,signal,source_url,evidence_excerpt,confidence,human_confirmed_at) VALUES('lead','job','Buyer','buyer@example.test','Office opening','https://example.test/news','Buyer opened a new office.',90,1800000000)").run()
  db.prepare("INSERT INTO outreach_settings(tenant_id, sender_name, postal_address) VALUES(?,'Seller','1 Main Street, Toronto')").run(tenant)
  db.prepare("UPDATE outreach_messages SET status='draft', approved_hash=NULL").run()
  const version = (await (await GET()).json()).messages[0].draft_revision
  db.prepare("UPDATE outreach_messages SET subject='Later words', words_rev=5").run()
  for (const action of ['approve_copy', 'approve']) {
    for (const old of [version, 4, undefined, null, '5', -1]) {
      const response = await approval(action, old)
      assert.equal(response.status, 409, action)
      assert.equal((await response.json()).error, 'draft_changed')
    }
  }
  assert.deepEqual(db.prepare('SELECT status,approved_hash,subject FROM outreach_messages').get(),
    { status:'draft', approved_hash:null, subject:'Later words' })
  db.prepare("UPDATE outreach_messages SET subject='Hello {first_name}', words_rev=6").run()
  assert.equal((await (await approval('approve_copy',6)).json()).error, 'placeholder')
  db.prepare("UPDATE outreach_messages SET subject='Hello there', words_rev=7").run()
  const approved = await approval('approve_copy', 7)
  assert.equal(approved.status, 200, JSON.stringify(await approved.json()))
  assert.deepEqual(db.prepare('SELECT status,sent_at FROM outreach_messages').get(), { status:'approved', sent_at:null })
})

test('#1711 a stale send click cannot claim a newer approval, and #2256 rejected leads lose Send now', async t => {
  const db = fixture()
  t.after(() => db.close())
  db.prepare("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status) VALUES ('job',?,'Seller','industry','city','running')").run(tenant)
  db.prepare("INSERT INTO leads(id,scan_job_id,company,contact,signal,source_url,evidence_excerpt,confidence,human_confirmed_at) VALUES('lead','job','Buyer','buyer@example.test','Office opening','https://example.test/news','Buyer opened a new office.',90,1800000000)").run()
  db.prepare("INSERT INTO outreach_settings(tenant_id, sender_name, postal_address) VALUES(?,'Seller','1 Main Street, Toronto')").run(tenant)
  // No account is connected. The stale click must stop before even claiming a send.
  const stale = await approval('send', 3)
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).error, 'draft_changed')
  assert.deepEqual(db.prepare('SELECT status,attempts,claimed_at,sent_at FROM outreach_messages').get(),
    { status:'approved', attempts:0, claimed_at:null, sent_at:null })
  db.prepare("INSERT INTO gmail_accounts (tenant_id,email,refresh_ct) VALUES (?, 'sender@example.test', 'unused')").run(tenant)
  db.prepare("UPDATE leads SET quarantined_at=1800000000 WHERE id='lead'").run()
  const row = (await (await GET()).json()).messages[0]
  assert.equal(row.send_hold, 'lead_quarantined')
  assert.equal(row.copy_out, undefined)
  assert.equal(row.whatsapp, undefined)
})

test('#1711 selected skip requires the same revision and draft status', async t => {
  const db = fixture()
  t.after(() => db.close())
  assert.equal((await approval('skip', 4)).status, 409)
  assert.equal((await undo(4)).status, 200)
  assert.equal((await approval('skip', 4)).status, 409)
  assert.equal((await approval('skip', 5)).status, 200)
  assert.deepEqual(db.prepare('SELECT status, attempts, sent_at FROM outreach_messages').get(),
    { status: 'skipped', attempts: 0, sent_at: null })
})

// #1711 live check, 2026-12-23: with no company name saved, the draft introduced the seller as "At <personal name>, we
// offer ...". The account's personal name is never the company name: the route refuses and links to Business instead.
test('#1711 no company name: the draft asks for one with the Business link and never introduces the seller by personal name', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  setScanDb(db)
  setUser({ id: tenant, business_name: '' })
  db.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, 'owner@example.test', 'Pat Example', '', 'x', 'x')").run(tenant)
  saveMemory(db, tenant, { positioning: 'Software that finds leads with linked public evidence.' })
  const job = 'c'.repeat(24), lead = 'd'.repeat(24)
  db.prepare("INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location) VALUES (?, ?, 'running', 'Search', 'Software', 'Anywhere')").run(job, tenant)
  db.prepare("INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, human_confirmed_at) VALUES (?, ?, 'Buyer Company', 'buyer@company.example', 'A dated public signal', 'https://company.example/news', 'A dated public signal', 1800000000)").run(lead, job)
  const create = () => createDraftRoute(new NextRequest('https://dazl.test/api/outreach', {
    method: 'POST', headers: { host: 'dazl.test', origin: 'https://dazl.test', 'content-type': 'application/json' },
    body: JSON.stringify({ lead_id: lead }),
  }))
  const refused = await create()
  const answer = await refused.json()
  assert.equal(refused.status, 422, JSON.stringify(answer))
  assert.equal(answer.code, 'seller_context_required')
  assert.equal(answer.fix_href, '/app/business')
  assert.match(answer.error, /company name in Business/)
  assert.doesNotMatch(answer.error, /your name or/)
  assert.equal(db.prepare('SELECT COUNT(*) FROM outreach_messages').pluck().get(), 0, 'nothing is drafted')

  db.prepare("UPDATE users SET business_name = 'Seller Company' WHERE id = ?").run(tenant)
  const created = await create()
  assert.equal(created.status, 201)
  const body = db.prepare('SELECT body FROM outreach_messages WHERE id = ?').pluck().get((await created.json()).id) as string
  assert.match(body, /At Seller Company, /)
  assert.doesNotMatch(body, /Pat Example/)
})
