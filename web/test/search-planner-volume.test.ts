import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT, gatewayEnv, withEnv } from './helpers/search-budget-world.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'

gatewayEnv()
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

// Anonymized brief and public proof excerpt from the #2249 founder search.
const query = 'Find founders and CEOs at small agencies, consultancies, and SaaS companies selling to other businesses with outreach handled by their own teams, across the United States, Canada, the United Kingdom, and Europe'
const offer = 'Outbound prospecting software'
const location = 'United States, United Kingdom, Canada and Europe'
const company = 'Example Buyer'
const domain = 'source-company.example'
const url = `https://${domain}/news/company-announcement`
const quote = `${company} makes software for teams that review commercial risk.`
const text = quote
const segment = 'insurtech SaaS teams UK outbound sales'
const event = 'B2B SaaS teams hiring sales leads UK'
const offerEcho = 'Outbound prospecting software Toronto hiring'
const briefEcho = 'companies selling to other businesses with outreach handled by their own teams Toronto'
const reviewedSignal = 'moving outbound prospecting from external providers to an internal team'
const reviewedEcho = `${reviewedSignal} UK`

type Controls = Pick<Parameters<typeof runHermesDiscovery>[0], 'skip' | 'reviewed'>

async function search(brief: string, controls: Controls = {}, planFields: { fallback_plan?: true } = {}) {
  const original = globalThis.fetch
  const searches: string[] = [], published: { company: string; proof: string; url: string; email: string | null; date: string | null }[] = []
  const plan = [brief, offer, event, offerEcho, briefEcho, 'agencies outbound team US', 'consultancies internal sales UK', 'B2B SaaS prospecting Canada',
    'digital studios pipeline Europe', 'software consultancies sales team Canada', 'SaaS commercial team US', segment,
    'INSURTECH SaaS teams UK outbound sales', ...(controls.reviewed?.signals.length ? [reviewedEcho] : [])]
  const reply = (value: unknown) => Response.json({ text: JSON.stringify(value) })
  try {
    globalThis.fetch = async (input, init) => {
      const address = new URL(String(input))
      if (address.pathname === '/health') return Response.json(CONTRACT)
      if (address.hostname === 'search.fixture.test' && init?.method !== 'POST') return new Response('')
      const body = JSON.parse(String(init?.body))
      if (address.hostname === 'search.fixture.test') {
        const queries = body.queries as string[]
        searches.push(...queries)
        return Response.json(Object.fromEntries(queries.map(q => [q, q === segment ? [{ url, title: company, snippet: quote }] : []])))
      }
      assert.equal(address.hostname, 'hermes.fixture.test')
      if (body.response_kind === 'buyer_venues') return reply({ venues: [] })
      if (body.response_kind === 'buyer_company_plan') return reply({ seller_category: 'sales software', buyer_types: ['B2B SaaS startups'], buyer_contacts: ['Founder'], location, search_queries: plan, ...planFields })
      if (body.response_kind === 'buyer_candidates') return reply({ candidates: [{ company, evidence_url: url, signal: quote,
        buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer', entity: 'single_organisation' }] })
      assert.equal(body.response_kind, 'buyer_research_turn')
      return reply({ action: 'finish', record: { canonical_company: company, domain, evidence_url: url, evidence_quote: quote,
        signal: quote, signal_date: null, email: null, located_in: 'London, United Kingdom', area: 'in_named_place', competitive_relation: 'end_buyer', status: 'complete' } })
    }
    const result = await withEnv({ DAZL_SEARCH_PLAN_QUERIES: '18', DAZL_SEARCH_QUERIES: '18', DAZL_BUYER_QUALIFY: '0' }, () =>
      runWithoutAccountSpend('test', () => runHermesDiscovery({ query: brief, offer, ...controls }, {
        apiKey: 'fixture', readPage: async source => source === url ? { url, title: company, text, page_age: null } : null,
        onLeadVerified: lead => { published.push({ company: lead.company, proof: lead.proof, url: lead.evidence_url, email: lead.email ?? null, date: lead.date }) },
      })))
    assert.equal(result.stop, 'end_turn', result.note ?? '')
    return { result, searches, published }
  } finally { globalThis.fetch = original }
}

test('#2249 a distinct planned segment can add a source-backed company to the same search', async () => {
  const { result, searches, published } = await search(query)
  console.info(JSON.stringify({ segmentSearched: searches.includes(segment), searched: new Set(searches).size, published: published.map(({ proof, email, date }) => ({ proof, email, date })) }))
  assert.deepEqual(published, [{ company, proof: 'confirmed', url, email: null, date: null }])
  assert.equal(result.passes, 1)
  assert.equal(searches.filter(q => q.toLowerCase() === segment.toLowerCase()).length, 1)
  for (const echo of [query, offer, offerEcho, briefEcho]) assert.ok(!searches.some(q => q.toLowerCase() === echo.toLowerCase()), echo)
  assert.ok(searches.length <= 18)
})

test('#2249 exclusions in the brief, review or Settings keep the narrower first round', async () => {
  const exclusion = 'recruitment agencies'
  const scenarios: [string, Controls][] = [
    [`${query}. Skip: ${exclusion}`, {}],
    [query, { reviewed: { signals: [], exclude: [exclusion] } }],
    [query, { skip: [exclusion] }],
  ]
  for (const [brief, controls] of scenarios) {
    const { searches } = await search(brief, controls)
    assert.ok(searches.includes(event))
    assert.ok(!searches.some(q => q.toLowerCase() === segment.toLowerCase()), JSON.stringify({ brief, controls }))
  }
})

test('#2249 a planner fallback claim cannot skip screening copied company queries', async () => {
  const { searches } = await search(query, { reviewed: { signals: [reviewedSignal], exclude: [] } }, { fallback_plan: true })
  assert.ok(searches.includes(event))
  assert.ok(searches.includes(segment))
  for (const echo of [offerEcho, briefEcho, reviewedEcho]) assert.ok(!searches.some(q => q.toLowerCase() === echo.toLowerCase()), echo)
})
