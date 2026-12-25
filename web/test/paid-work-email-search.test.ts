// Owner decision 2026-12-25, end to end: a whole search whose company names its buyer and prints no address. The lookup runs after the
// website pass and the lead is Ready when the search ends; with the vendor off, the same search calls nobody and the lead stays held.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { addEnrichment } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import type { DiscoverResult } from '../lib/discover/agent.ts'
import { discoverStatesForDb } from '../lib/discover/state-db.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { manualDraftBlockReason } from '../lib/outreach/service.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { createQueryJob } from '../lib/scan/store.ts'

const tenant = 'fixture', domain = 'ferndental.example', home = `https://${domain}/`, evidence = `${home}careers`, company = 'Fern Dental'
const quote = 'Fern Dental is hiring a dental receptionist in Austin'
const now = Date.parse('2026-12-25T12:00:00Z')
const found: DiscoverResult = {
  leads: [{ company, domain, evidence_url: evidence, evidence_quote: quote, signal: quote, signal_date: '2026-12-20', person: null, title: null,
    person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: '' }],
  seen: [{ url: evidence, title: company, page_age: null, text: `Posted on December 20, 2026. ${quote}.` }],
  usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 },
  stop: 'end_turn', model: 'claude-opus-5-5', note: null,
}

async function search(t: TestContext, vendors: string, budget: string | null = null, mail = true, answer = true) {
  t.mock.method(Date, 'now', () => now)
  t.mock.method(Resolver.prototype, 'resolveMx', async () => mail ? [{ exchange: 'aspmx.l.google.com', priority: 1 }] : [])
  const set = { SITECRAWL_ENABLED: '1', DAZL_PAID_VENDORS: vendors, PROSPEO_API_KEY: 'test-key' }
  const had = Object.fromEntries(Object.keys(set).map(k => [k, process.env[k]]))
  Object.assign(process.env, set)
  t.after(() => { for (const [k, v] of Object.entries(had)) if (v === undefined) delete process.env[k]; else process.env[k] = v })
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const master = randomBytes(32)
  saveKey(db, tenant, 'anthropic', 'sk-ant-fixture', master)
  const id = createQueryJob(db, tenant, { query: 'Dentists in Austin, TX', seller: 'Dental supplies' })
  if (budget) db.prepare('UPDATE scan_jobs SET run_budget = ? WHERE id = ?').run(budget, id)
  const job = claimKeyedJob(db, id)
  assert.ok(job)
  let asked = 0
  assert.equal(await runJob(db, job, {
    master, discover: true, discoverImpl: async () => found, enrichImpl: null,
    fetchImpl: async (input, init) => {
      if (String(input) === 'https://api.prospeo.io/enrich-person') {
        asked++
        if (!answer) return Response.json({ error: true, error_code: 'NO_MATCH' }, { status: 400 })
        return Response.json({ error: false, free_enrichment: false, person: { email: { status: 'VERIFIED', revealed: true, email: `dana.ruiz@${domain}` } } })
      }
      if (String(input) === 'https://api.anthropic.com/v1/messages' && init?.body && JSON.parse(String(init.body)).model === 'claude-haiku-5-5')
        return Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
      return new Response('fixture has no external reads', { status: 403 })
    },
    crawlGet: async url => {
      if (url !== evidence) return { status: 404, body: '', finalUrl: url }
      const lead = db.prepare('SELECT id FROM leads WHERE scan_job_id = ?').pluck().get(id) as string
      addEnrichment(db, tenant, lead, { connector: 'sitecrawl', kind: 'person', value: 'Dana Ruiz, Practice Manager', source_url: `${home}team`,
        label: 'fixture contact proof', confidence: null, source_date: '2026-12-25', retrieved_at: now / 1000 })
      return { status: 200, body: `<html><body>${quote}</body></html>`, finalUrl: url }
    },
  }), 'done')
  const states = (await discoverStatesForDb(sqliteDb(db), tenant, [id], new Date(now))).get(id)
  const [lead, state] = [...states ?? []][0] ?? []
  const spend = db.prepare("SELECT status, reserve_usd, actual_usd FROM scan_spend_calls WHERE kind = 'prospeo.person'").all()
  return { spend, asked, state, draft: manualDraftBlockReason(db, tenant, lead!) }
}

test('a search with the lookup on ends with the lead Ready and draftable', async t => {
  assert.deepEqual(await search(t, 'prospeo'), { spend: [{ status: 'settled', reserve_usd: 0.05, actual_usd: 0.05 }], asked: 1, state: 'ready_email', draft: null }, 'and the lookup is on the search\'s own spend ledger')
})

test('the same search with the lookup off asks no one and the lead stays held for its contact', async t => {
  const r = await search(t, '')
  assert.deepEqual([r.asked, r.state], [0, 'no_contact'])
  assert.notEqual(r.draft, null)
})

test('a search that switched paid enrichment off, or carries its own money cap, never asks', async t => {
  for (const budget of ['{"credit_enrichment":false}', '{"max_usd":3}']) assert.equal((await search(t, 'prospeo', budget)).asked, 0, budget)
})

test('a found address at a domain that takes no mail is not Ready', async t => {
  const r = await search(t, 'prospeo', null, false)
  assert.deepEqual([r.asked, r.state], [1, 'no_contact'])
})

test('a lookup that finds no one costs nothing and leaves the lead held', async t => {
  const r = await search(t, 'prospeo', null, true, false)
  assert.deepEqual([r.asked, r.state, r.spend], [1, 'no_contact', [{ status: 'settled', reserve_usd: 0.05, actual_usd: 0 }]])
})
