// Refs #754. A search that leaves out a company the person rejected names it in plain words and offers an undo.
// The fate strings in the first test are the ones the staging live check on #754 recorded (2026-11-12), with invented
// firms. The second test runs the real search runner. The network fence remains active.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import type { DiscoverResult } from '../lib/discover/agent.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { REJECT_REASONS, rejectLead, releaseLead } from '../lib/scan/feedback.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { rejectedLeftOut, rejectionIdsIn, rejectionWords } from '../lib/scan/rejected-left-out.ts'
import type { Db } from '../lib/db/client.ts'
import { ACTIVE_CHUNK, readRejectedLeftOut } from '../lib/scan/rejected-left-out-read.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const recorded = [{ candidates: [
  { company: 'Ridge Studio', fate: 'dropped:previously_rejected:wrong_industry:82d75171dd02ca21f6cf8476' },
  { company: 'Ridge Studio Inc', fate: 'dropped:previously_rejected:wrong_industry:82d75171dd02ca21f6cf8476' },
  { company: 'Harbor Works', fate: 'dropped:previously_rejected:existing_relationship:eb165f9b131503f8aa44b8dc' },
  { company: 'Since Restored', fate: 'dropped:previously_rejected:not_useful:e8d7fb2446c63935721c589c' },
  { company: 'Lead Gone', fate: 'dropped:previously_rejected:competitor:ae785210998cd29781d899d2' },
  { company: 'Old Page', fate: 'dropped:stale' },
  { company: 'Kept', fate: 'verified' },
] }]
const active = [
  { id: '82d75171dd02ca21f6cf8476', lead_id: 'a'.repeat(24) },
  { id: 'eb165f9b131503f8aa44b8dc', lead_id: 'b'.repeat(24) },
  { id: 'ae785210998cd29781d899d2', lead_id: null },
]

test('#754: each company a search left out because it was rejected is listed once, in plain words, with the lead that undoes it', () => {
  const list = rejectedLeftOut(recorded, active)
  assert.deepEqual(list, [
    { company: 'Ridge Studio', why: 'wrong industry', lead_id: 'a'.repeat(24), found: 2 },
    { company: 'Harbor Works', why: 'already a customer', lead_id: 'b'.repeat(24), found: 1 },
    { company: 'Lead Gone', why: 'competitor', lead_id: null, found: 1 },
  ])
  // The ids the store is asked about are only the ones this search recorded, each once.
  assert.deepEqual(rejectionIdsIn(recorded), ['82d75171dd02ca21f6cf8476', 'eb165f9b131503f8aa44b8dc', 'e8d7fb2446c63935721c589c', 'ae785210998cd29781d899d2'])
  assert.deepEqual(rejectionIdsIn(null), [])
  assert.doesNotMatch(JSON.stringify(list), /previously_rejected|wrong_industry|existing_relationship|82d75171/)
  assert.deepEqual(rejectedLeftOut(null, active), [])
  assert.deepEqual(rejectedLeftOut([{ candidates: 'damaged' }, null, 7], active), [])
})

test('#754: every reason a person can choose has plain words, and an unknown one shows none', () => {
  for (const reason of REJECT_REASONS) {
    const words = rejectionWords(reason)
    assert.ok(words && !words.includes('_'), reason)
  }
  assert.equal(rejectionWords('constructor'), null)
  assert.equal(rejectionWords('later_reason'), null)
})

const tenant = 'seller', other = 'other-seller'
const customer = 'Ridge Studio', quote = customer + ' is hiring SDRs in Toronto'
const found: CheckedLead = {
  company: customer, domain: 'ridge-studio.example', person: null, title: null, confidence: 'high', email: null, email_source_url: null,
  linkedin_url: null, person_source_url: null, signal: quote, signal_date: '2026-11-19', why: quote, evidence_url: 'https://jobs.example/opening',
  evidence_quote: quote, proof: 'confirmed', proof_read_by: 'dazl', signal_seen: true, quote_on_page: true,
  claim_lacks: [], page_age: null, date: '2026-11-19', date_source: 'page', date_on_page: true,
}

function setup(t: TestContext) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const master = randomBytes(32)
  saveKey(db, tenant, 'anthropic', 'sk-ant-fixture', master)
  const prior = createQueryJob(db, tenant, { query: 'Growing studios' })
  assert.ok(claimKeyedJob(db, prior))
  db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,name,contact,signal,source_url,event_date,confidence) VALUES('prior',?,?,?,'','',?,?,?,80)")
    .run(prior, customer, found.domain, quote, found.evidence_url, found.date)
  db.prepare("UPDATE scan_jobs SET status='done' WHERE id=?").run(prior)
  const search = async (leads: CheckedLead[]) => {
    const id = createQueryJob(db, tenant, { query: 'Toronto marketing agencies hiring SDRs', seller: 'Sales training' })
    const job = claimKeyedJob(db, id)
    assert.ok(job)
    let pass = 0
    const result: DiscoverResult = {
      leads, seen: leads.map(l => ({ url: l.evidence_url, page_age: null, title: l.company, text: 'On November 19, 2026 ' + l.evidence_quote })),
      usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 },
      stop: 'end_turn', model: 'claude-opus-5-5', note: null,
    }
    assert.equal(await runJob(db, job, {
      master, discover: true, enrichImpl: null,
      discoverImpl: async () => pass++ === 0 ? result : { ...result, leads: [], seen: [] },
      fetchImpl: async input => String(input) === 'https://api.anthropic.com/v1/messages'
        ? Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
        : new Response(null, { status: 403 }),
    }), 'done')
    return id
  }
  return { db, search }
}

test('#754: a later search names the rejected company it left out, only to its own account, until the rejection is undone', async t => {
  const { db, search } = setup(t)
  const store = sqliteDb(db)
  assert.equal((await rejectLead(store, tenant, 'prior', { reason: 'wrong_industry' })).status, 'rejected')
  const alias = { ...found, company: 'Ridge Agency', evidence_url: 'https://other.example/job' }
  const job = await search([found, alias])
  assert.equal(db.prepare('SELECT count(*) FROM leads WHERE scan_job_id=?').pluck().get(job), 0)

  assert.deepEqual(await readRejectedLeftOut(store, tenant, job), { left_out: [{ company: customer, why: 'wrong industry', lead_id: 'prior', found: 2 }], partial: false })
  // Another account asking for this search learns nothing, exactly as for a search that does not exist.
  assert.equal(await readRejectedLeftOut(store, other, job), null)
  assert.equal(await readRejectedLeftOut(store, tenant, 'f'.repeat(24)), null)
  // Another account's own rejection of the same company never appears in this account's list.
  const theirs = createQueryJob(db, other, { query: 'Growing studios' })
  db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(theirs)
  db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,name,contact,signal,source_url,confidence) VALUES('theirs',?,?,?,'','',?,?,80)").run(theirs, customer, found.domain, quote, found.evidence_url)
  assert.equal((await rejectLead(store, other, 'theirs', { reason: 'competitor' })).status, 'rejected')
  assert.deepEqual((await readRejectedLeftOut(store, tenant, job))?.left_out.map(l => l.lead_id), ['prior'])
  assert.deepEqual(await readRejectedLeftOut(store, other, theirs), { left_out: [], partial: false })

  // Undo is the lead card's own release. The list is then empty and a new search returns the company.
  assert.equal((await releaseLead(store, tenant, 'prior')).status, 'released')
  assert.deepEqual(await readRejectedLeftOut(store, tenant, job), { left_out: [], partial: false })
  const next = await search([found])
  assert.equal(db.prepare('SELECT count(*) FROM leads WHERE scan_job_id=?').pluck().get(next), 1)
  assert.deepEqual(await readRejectedLeftOut(store, tenant, next), { left_out: [], partial: false })
})

test('#754: a rejection whose lead was deleted, or is not this account\'s lead, is named without an undo that cannot work', async t => {
  const { db, search } = setup(t)
  const store = sqliteDb(db)
  assert.equal((await rejectLead(store, tenant, 'prior', { reason: 'competitor' })).status, 'rejected')
  const job = await search([found])
  assert.deepEqual((await readRejectedLeftOut(store, tenant, job))?.left_out, [{ company: customer, why: 'competitor', lead_id: 'prior', found: 1 }])
  // The feedback row keeps the id of a lead that belongs to another account: it is not offered as this account's undo.
  const theirs = createQueryJob(db, other, { query: 'Growing studios' })
  db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(theirs)
  db.prepare("INSERT INTO leads (id,scan_job_id,company,name,contact,signal,source_url,confidence) VALUES('theirs',?,?,'','',?,?,80)").run(theirs, customer, quote, found.evidence_url)
  db.prepare("UPDATE lead_feedback SET lead_id='theirs' WHERE tenant_id=?").run(tenant)
  assert.deepEqual((await readRejectedLeftOut(store, tenant, job))?.left_out, [{ company: customer, why: 'competitor', lead_id: null, found: 1 }])
  // The lead was deleted. lead_feedback.lead_id is not a foreign key, so the row still names it.
  db.prepare("UPDATE lead_feedback SET lead_id='prior' WHERE tenant_id=?").run(tenant)
  db.prepare("DELETE FROM leads WHERE id='prior'").run()
  assert.equal(db.prepare("SELECT lead_id FROM lead_feedback WHERE tenant_id=?").pluck().get(tenant), 'prior')
  assert.deepEqual((await readRejectedLeftOut(store, tenant, job))?.left_out, [{ company: customer, why: 'competitor', lead_id: null, found: 1 }])
})

test('#754: the store is asked only about the rejections this search recorded, in bounded batches, always for the one account', async () => {
  const ids = Array.from({ length: ACTIVE_CHUNK * 2 + 5 }, (_, i) => i.toString(16).padStart(24, '0'))
  const report = { candidates: ids.map((id, i) => ({ company: 'Firm ' + i, fate: 'dropped:previously_rejected:not_useful:' + id })) }
  const asked: { sql: string; params: unknown[] }[] = []
  const fake = {
    get: async () => ({ id: 'job' }),
    all: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('scan_run_report')) return [{ attempt: 1, report: JSON.stringify(report) }]
      if (sql.includes('FROM leads')) throw new Error('no lead ids to look up')
      asked.push({ sql, params })
      return params.slice(1).map(id => ({ id, lead_id: null }))
    },
  } as unknown as Db
  const list = await readRejectedLeftOut(fake, tenant, 'a'.repeat(24))
  assert.equal(list?.left_out.length, ids.length)
  assert.equal(asked.length, 3)
  for (const q of asked) {
    assert.match(q.sql, /tenant_id = \? AND verdict = 'reject' AND reset_at IS NULL AND id IN \(/)
    assert.equal(q.params[0], tenant)
    assert.ok(q.params.length - 1 <= ACTIVE_CHUNK)
  }
  assert.deepEqual(asked.flatMap(q => q.params.slice(1)), ids)
})
