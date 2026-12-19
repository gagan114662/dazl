// #856: a company the workspace supplied as its own customer (or a won deal) is never drafted, approved or sent to,
// whichever of the workspace's searches found it. The customer list travels with the lookalike search it was supplied
// to (lib/scan/lookalike-block.ts), and that search already keeps those companies out of its own results; before this,
// any OTHER search of the same workspace could save the customer as a lead and outreach would write to it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { accountKeys, keyHash, knownAccount, lookalikeOf, toBlock, type Example } from '../lib/scan/lookalike-discovery.ts'
import { approve, approveBlockReason, draftBlockReason, leadHeld, leadHoldCode, sendBlockReason, sendMessage } from '../lib/outreach/service.ts'

type Account = { name: string; domain?: string }
const run = (xs: Account[]) => [...new Set(xs.flatMap(accountKeys).map(keyHash))].sort().join('')
// The block a lookalike search's stored profile carries, with the keys built by the import's own functions.
// `o` names the customers supplied without a website. A profile stored before that field existed has none ('legacy').
const lookalikeIcp = (customers: Account[], competitors: Account[] = [], legacy = false) => JSON.stringify({
  summary: 'Companies resembling our supplied customers', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [],
  lookalike: { exclusionsOnly: true, v: 1, f: [], p: 5, q: 5, h: { p: 0.8, b: 0.5, n: 4 },
    k: { c: run(customers), x: run(competitors), n: '', ...(legacy ? {} : { o: run(customers.filter(c => !c.domain)) }) } },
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

// Review of #2378 (1): a shared name is not the same company when both have a website and the websites differ.
test('#856 a lead that only shares a name with a customer whose website is known and different is not held', () => {
  const { db, add, job, finish } = workspace()
  job('W', lookalikeIcp([{ name: 'Summit Partners', domain: 'summit-partners.example' }, { name: 'Harbor Freight Lines' }]))
  const other = job('W', PLAIN)
  add('S', other, 'Summit Partners', 'summitpartners-realty.example')   // same name, another company's site
  add('D', other, 'Summit Group', 'careers.summit-partners.example')    // the customer's own site under another name
  add('N', other, 'Harbor Freight Lines', 'hfl.example')                // the customer was supplied without a site: the name decides
  add('B', other, 'Summit Partners', 'placeholder.example')             // no site and no address known for the lead: the name decides
  db.prepare("UPDATE leads SET company_domain = NULL, contact = NULL WHERE id = 'B'").run()
  finish()
  assert.equal(leadHeld(db, 'W', 'S'), false)
  assert.notEqual(draftBlockReason(db, 'W', 'S'), 'lead_existing_customer')
  for (const id of ['D', 'N', 'B']) assert.equal(leadHoldCode(db, 'W', id), 'lead_existing_customer', id)
})

test('#856 a customer list stored before websites were recorded apart still holds on the name', () => {
  const { db, add, job, finish } = workspace()
  job('W', lookalikeIcp([{ name: 'Summit Partners', domain: 'summit-partners.example' }], [], true))
  add('S', job('W', PLAIN), 'Summit Partners', 'summitpartners-realty.example')
  finish()
  assert.equal(leadHoldCode(db, 'W', 'S'), 'lead_existing_customer')
})

test('#856 a new customer list records which customers came without a website, and the search rule is unchanged', () => {
  const all: Example[] = [
    { name: 'Summit Partners', domain: 'summit-partners.example', kind: 'customer' },
    { name: 'Harbor Freight Lines', kind: 'won' },
    { name: 'Rivalsoft', kind: 'competitor' },
  ]
  const block = toBlock({ state: 'ready', why: '', model: { discriminators: [], positives: 5, negatives: 5 }, heldOut: { precision: 0.8, baseRate: 0.5, lift: 1.6, picked: 4, n: 4 } } as never, all)
  assert.ok(block)
  assert.equal(block.k.o, run([{ name: 'Harbor Freight Lines' }]))
  assert.equal(block.k.c, run([{ name: 'Summit Partners', domain: 'summit-partners.example' }, { name: 'Harbor Freight Lines' }]))
  // the search that carries the list still keeps a same-named company out of its own results, as before
  assert.equal(knownAccount(block, { company: 'Summit Partners', company_domain: 'summitpartners-realty.example' }), 'customer')
  assert.equal(knownAccount(block, { company: 'Rivalsoft' }), 'competitor')
  assert.equal(knownAccount(block, { company: 'Northwind', company_domain: 'northwind.example' }), null)
})

// Review of #2378 (3): a profile whose other parts are damaged still names its customers.
test('#856 a damaged search profile whose customer keys are intact still holds its customers', () => {
  const { db, add, job, finish } = workspace()
  const damaged = JSON.stringify({ lookalike: { v: 1, f: 'gone', k: { c: run([{ name: 'Acme Dental Inc', domain: 'acme.example' }]) } } })
  assert.equal(lookalikeOf({ icp: damaged }), 'unreadable')
  job('W', damaged)
  const other = job('W', PLAIN)
  add('X', other, 'Acme Dental', 'jobs.acme.example')
  add('Y', other, 'Northwind', 'northwind.example')
  finish()
  assert.equal(leadHoldCode(db, 'W', 'X'), 'lead_existing_customer')
  assert.equal(leadHeld(db, 'W', 'Y'), false)
})

// Review of #2378 (2): the customer lists are read once for a run of checks, and again after the run has yielded.
test('#856 the customer lists are read once per run of checks, and fresh on the next one', async () => {
  const { db, add, job, draft, finish } = workspace()
  job('W', lookalikeIcp([{ name: 'Acme Dental Inc', domain: 'acme.example' }]))
  const other = job('W', PLAIN)
  add('X', other, 'Acme Dental', 'acme.example')
  add('Y', other, 'Northwind', 'northwind.example')
  add('Z', other, 'Globex', 'globex.example')
  draft.run('draftY', 'W', 'Y', 'ceo@northwind.example', 'Local fixture', 'Fixture message kept local only.')
  let reads = 0
  const prepare = db.prepare.bind(db)
  db.prepare = ((sql: string) => { if (sql.includes('"lookalike"')) reads++; return prepare(sql) }) as typeof db.prepare
  await null
  for (const id of ['X', 'Y', 'Z']) { leadHeld(db, 'W', id); leadHoldCode(db, 'W', id); draftBlockReason(db, 'W', id) }
  approveBlockReason(db, 'W', 'draftY', { skipAccount: true })
  sendBlockReason(db, 'W', 'draftY', { skipAccount: true })
  assert.equal(leadHeld(db, 'V', 'X'), false)   // another workspace reads its own lists
  assert.equal(reads, 2)
  // a list supplied meanwhile is seen by the next run of checks
  await null
  assert.equal(leadHeld(db, 'W', 'Z'), false)
  await null
  job('W', lookalikeIcp([{ name: 'Globex', domain: 'globex.example' }]))
  finish()
  await null
  assert.equal(leadHeld(db, 'W', 'Z'), true)
  assert.equal(reads, 4)
})
