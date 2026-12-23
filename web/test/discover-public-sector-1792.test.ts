import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import type { DiscoverResult, DiscoveredLead, SeenPage } from '../lib/discover/agent.ts'
import { checkLead, isShown } from '../lib/discover/check.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { claimKeyedJob, runJob, streamDiscoveryLeadProgress } from '../lib/scan/runner.ts'
import { createQueryJob, listLeads } from '../lib/scan/store.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const town = {
  company: 'Town of Oakville',
  domain: 'oakville.ca',
  url: 'https://www.oakville.ca/town-hall/news-notices/2026-news-releases-archive/new-sixteen-mile-library-branch-and-community-centre-to-open-doors-to-the-public-on-march-31/',
  quote: 'The Town of Oakville is putting the finishing touches on its newest community hub at Sixteen Mile Sports Complex featuring a brand-new community centre and permanent Oakville Public Library branch.',
}
const business = {
  company: 'Ministry of Supply',
  domain: 'ministryofsupply.com',
  url: 'https://www.urbandaddy.com/articles/18807/boston/ministry-of-supply-showroom-no-sweat-a-whole-shop-of-high-tech-dress-shirts',
  quote: 'Presenting the Ministry of Supply Showroom, the first brick-and-mortar retail store for the Massachusetts-based futuristic dress-shirt purveyor, opening by appointment this Friday.',
}
const records = [town, business]
const candidates: DiscoveredLead[] = records.map(({ company, domain, url, quote }) => ({
  company, domain, evidence_url: url, evidence_quote: quote, signal: quote, signal_date: null,
  person: null, title: null, person_source_url: null, email: null, email_source_url: null, linkedin_url: null,
  why: 'Opening a location', confidence: 'high',
}))
const pages: SeenPage[] = records.map(({ company, url, quote }) => ({ url, text: quote, title: company, page_age: null }))
const proofFetch: typeof fetch = async input => {
  if (String(input) !== 'https://api.anthropic.com/v1/messages') return new Response(null, { status: 403 })
  return Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
}

function startScan(t: TestContext, query: string, offer: string) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const tenant = 'workspace'
  const master = randomBytes(32)
  saveKey(db, tenant, 'anthropic', 'fixture-key', master)
  const jobId = createQueryJob(db, tenant, { query, offer })
  const job = claimKeyedJob(db, jobId)
  assert.ok(job)
  const results = () => (listLeads(db, tenant, jobId, 20, true) as { company: string; review_reason: string | null }[])
    .map(({ company, review_reason }) => ({ company, review_reason }))
  return { db, master, job, results }
}

test('#1792: streaming keeps supported municipal and commercial buyers when the request targets both', async t => {
  const { db, job, results } = startScan(t, 'Towns and private businesses opening new facilities', 'Facilities software')
  for (const candidate of candidates) {
    const checked = await checkLead(candidate, pages, proofFetch)
    assert.ok(isShown(checked), `The source must support the signal for ${candidate.company}`)
    streamDiscoveryLeadProgress(db, job, checked)
  }
  const stored = results()
  t.diagnostic(`Leads while running: ${JSON.stringify(stored)}`)
  assert.deepEqual(stored.sort((a, b) => a.company.localeCompare(b.company)), [
    { company: business.company, review_reason: null },
    { company: town.company, review_reason: null },
  ])
})

test('#1792: completion keeps a research-approved municipal buyer for an offer aimed at towns and cities', async t => {
  const { db, master, job, results } = startScan(t, 'Organizations opening new facilities', 'Facilities software for towns and cities')
  const response: DiscoverResult = {
    leads: candidates.filter(lead => lead.company === town.company), seen: pages.filter(page => page.url === town.url),
    usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 },
    stop: 'end_turn', model: 'claude-opus-5-5', note: null,
  }
  let first = true
  const status = await runJob(db, job, {
    master, discover: true, fetchImpl: proofFetch, enrichImpl: null,
    discoverImpl: async () => {
      if (!first) return { ...response, leads: [], seen: [] }
      first = false
      return response
    },
  })
  assert.equal(status, 'done')
  const stored = results()
  t.diagnostic(`Leads at completion: ${JSON.stringify(stored)}`)
  assert.deepEqual(stored, [{ company: town.company, review_reason: null }])
})
