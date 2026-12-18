import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NextRequest } from 'next/server'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { PATCH } from '../../app/api/outreach/[id]/route.ts'
import { GET } from '../../app/api/outreach/route.ts'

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
