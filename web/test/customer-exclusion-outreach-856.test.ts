// #856: a company the workspace supplied as its own customer (or a won deal) is never drafted, approved or sent to,
// whichever of the workspace's searches found it. The customer list travels with the lookalike search it was supplied
// to (lib/scan/lookalike-block.ts), and that search already keeps those companies out of its own results; before this,
// any OTHER search of the same workspace could save the customer as a lead and outreach would write to it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { accountKeys, keyHash, lookalikeOf } from '../lib/scan/lookalike-discovery.ts'
import { approve, approveBlockReason, draftBlockReason, leadHeld, leadHoldCode, sendBlockReason, sendMessage } from '../lib/outreach/service.ts'

type Account = { name: string; domain?: string }
const run = (xs: Account[]) => [...new Set(xs.flatMap(accountKeys).map(keyHash))].sort().join('')
// The block a lookalike search's stored profile carries, with the keys built by the import's own functions.
const lookalikeIcp = (customers: Account[], competitors: Account[] = []) => JSON.stringify({
  summary: 'Companies resembling our supplied customers', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [],
  lookalike: { exclusionsOnly: true, v: 1, f: [], p: 5, q: 5, h: { p: 0.8, b: 0.5, n: 4 }, k: { c: run(customers), x: run(competitors), n: '' } },
})
const PLAIN = JSON.stringify({ summary: 'B2B software founders', who: ['founder'], industries: [], sizes: [], where: [], signals: [], exclude: [] })

function workspace() {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  db.exec("INSERT INTO users (id,email,password_hash,salt) VALUES ('W','owner@example.test','x','y'), ('V','other@example.test','x','y')")
  const lead = db.prepare('INSERT INTO leads (id,scan_job_id,company,company_domain,contact,signal,source_url,evidence_excerpt,confidence,score,fit,intent,human_confirmed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,unixepoch())')
  const add = (id: string, job: string, company: string, domain: string) =>
    lead.run(id, job, company, domain, `ceo@${domain}`, 'hiring', `https://news.example/${id}`, 'hiring', 90, 80, 5, 4)
  const job = (tenant: string, icp: string) => {
    const id = createQueryJob(db, tenant, { query: 'software founders hiring sales', icp })
    db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(id)   // leads are only added to a running job
    return id
  }
  const draft = db.prepare('INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body) VALUES (?,?,?,?,?,?)')
  const finish = () => db.prepare("UPDATE scan_jobs SET status = 'done' WHERE status = 'running'").run()
  return { db, add, job, draft, finish }
}

test('#856 a supplied customer found by another search of the workspace cannot be drafted, approved or sent', async () => {
  const { db, add, job, draft, finish } = workspace()
  const supplied = lookalikeIcp([{ name: 'Acme Dental Inc', domain: 'acme.example' }, { name: 'Harbor Freight Lines' }], [{ name: 'Rivalsoft', domain: 'rivalsoft.example' }])
  assert.notEqual(lookalikeOf({ icp: supplied }), 'unreadable')
  assert.notEqual(lookalikeOf({ icp: supplied }), null)
  job('W', supplied)                       // the lookalike search the customer list was supplied to
  const other = job('W', PLAIN)            // an ordinary search of the same workspace
  add('X', other, 'Acme Dental', 'jobs.acme.example')     // the customer, on a subdomain of its site
  add('N', other, 'Harbor Freight Lines LLC', 'hfl.example')   // a customer supplied by name only
  add('Y', other, 'Northwind', 'northwind.example')       // not supplied
  add('C', other, 'Rivalsoft', 'rivalsoft.example')       // supplied as a competitor, not a customer: not this hold
  finish()

  for (const id of ['X', 'N']) {
    assert.equal(draftBlockReason(db, 'W', id), 'lead_existing_customer', id)
    assert.equal(leadHeld(db, 'W', id), true, id)
    assert.equal(leadHoldCode(db, 'W', id), 'lead_existing_customer', id)
  }
  for (const id of ['Y', 'C']) {
    assert.notEqual(draftBlockReason(db, 'W', id), 'lead_existing_customer', id)
    assert.equal(leadHeld(db, 'W', id), false, id)
  }

  // A draft written before the customer list was supplied is refused at approval and at send, and nothing is claimed.
  draft.run('draftX', 'W', 'X', 'ceo@jobs.acme.example', 'Local fixture', 'Fixture message kept local only.')
  draft.run('draftY', 'W', 'Y', 'ceo@northwind.example', 'Local fixture', 'Fixture message kept local only.')
  assert.equal(approveBlockReason(db, 'W', 'draftX', { skipAccount: true }), 'lead_existing_customer')
  assert.throws(() => approve(db, 'W', 'draftX'), { code: 'lead_existing_customer' })
  assert.equal(db.prepare("SELECT status FROM outreach_messages WHERE id='draftX'").pluck().get(), 'draft')
  assert.equal(approveBlockReason(db, 'W', 'draftY', { skipAccount: true }), null)
  db.prepare("UPDATE outreach_messages SET status='approved' WHERE id='draftX'").run()
  assert.equal(sendBlockReason(db, 'W', 'draftX', { skipAccount: true }), 'lead_existing_customer')
  await assert.rejects(sendMessage(db, 'W', 'draftX'), { code: 'lead_existing_customer' })
  assert.deepEqual(db.prepare("SELECT status, attempts, claimed_at FROM outreach_messages WHERE id='draftX'").get(),
    { status: 'approved', attempts: 0, claimed_at: null })
})

test('#856 one workspace\'s customer list never holds another workspace\'s lead', () => {
  const { db, add, job, finish } = workspace()
  job('W', lookalikeIcp([{ name: 'Acme Dental Inc', domain: 'acme.example' }]))
  add('X', job('V', PLAIN), 'Acme Dental', 'acme.example')
  finish()
  assert.equal(leadHeld(db, 'V', 'X'), false)
  assert.notEqual(draftBlockReason(db, 'V', 'X'), 'lead_existing_customer')
  // and W cannot reach V's lead at all
  assert.equal(leadHeld(db, 'W', 'X'), false)
  assert.equal(draftBlockReason(db, 'W', 'X'), 'not_found')
})

test('#856 a workspace that supplied no customers is held exactly as before', () => {
  const { db, add, job, draft, finish } = workspace()
  const j = job('W', PLAIN)
  add('Y', j, 'Northwind', 'northwind.example')
  add('U', j, 'Acme Dental', 'acme.example')
  db.prepare("UPDATE leads SET fit = 0, intent = NULL WHERE id = 'U'").run()
  finish()
  assert.equal(leadHeld(db, 'W', 'Y'), false)
  assert.equal(leadHeld(db, 'W', 'U'), true)
  assert.equal(leadHoldCode(db, 'W', 'U'), 'lead_ungraded')
  draft.run('draftY', 'W', 'Y', 'ceo@northwind.example', 'Local fixture', 'Fixture message kept local only.')
  assert.equal(approveBlockReason(db, 'W', 'draftY', { skipAccount: true }), null)
  // a profile that is not JSON, or carries a damaged customer block, names no customer and holds nothing here
  db.prepare("UPDATE scan_jobs SET icp = 'not json' WHERE id = ?").run(j)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, icp, status) VALUES ('bad', 'W', '-', '-', '-', 'q', ?, 'pending')").run(JSON.stringify({ lookalike: { v: 1 } }))
  assert.equal(leadHeld(db, 'W', 'Y'), false)
})
