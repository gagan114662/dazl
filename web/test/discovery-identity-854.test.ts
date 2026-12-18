import test from 'node:test'
import assert from 'node:assert/strict'
import { answerVenuesAside } from './helpers/venues-aside.ts'

answerVenuesAside()
process.env.DAZL_BUYER_FIT_CHECK = '0'
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT = '1'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }
const reply = (value: unknown) => Response.json({ text: JSON.stringify(value) })

for (const mode of ['distinct', 'watch', 'unbound', 'ambiguous'] as const) test('#854 discovery preserves company identity and its own evidence, ' + mode, async () => {
  const title = 'Cloudhill Offices'
  const regions = mode === 'ambiguous' ? ['news', 'east', 'west'] : ['east', 'west']
  const docs = regions.map((region, i) => {
    const domain = region + '.fixture.test'
    const date = new Date(Date.now() - (i + 2) * 86400_000).toISOString().slice(0, 10)
    const snippet = title + ' opened a new Oakville office on ' + date + '.'
    return { title, domain, date, url: 'https://' + domain + '/team', snippet }
  })
  const saved = new Set<string>()
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(contract)
    const b = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(b.queries.map((q: string) => [q, docs])))
    assert.equal(u.hostname, 'hermes.fixture.test')
    if (b.response_kind === 'buyer_company_plan') return reply({ seller_category: 'bread supplier', buyer_types: ['offices'], buyer_contacts: [], location: 'Oakville', search_queries: ['office teams Oakville'] })
    if (b.response_kind === 'buyer_candidates') return reply({ candidates: docs.map(d => ({
      company: d.title, signal: d.snippet, evidence_url: d.url, buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer',
    })) })
    if (b.response_kind === 'buyer_same_places') return reply({ groups: [[1, 2]] })
    const buyer = JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0])
    const doc = docs.find(d => d.url === buyer.evidence_url)!
    if (mode === 'ambiguous' && doc !== docs[0]) await new Promise(resolve => setTimeout(resolve, 25))
    return reply({ action: 'finish', record: {
      domain: (mode === 'unbound' && doc === docs[1]) || (mode === 'ambiguous' && doc === docs[0]) ? null : doc.domain, person: null, title: null, signal: doc.snippet,
      signal_date: doc.date, evidence_url: doc.url, evidence_quote: doc.snippet, competitive_relation: 'end_buyer', status: 'not_publicly_found',
    } })
  }
  try {
    const watch = mode === 'watch' ? { exclude: [title], excludeAccounts: [{ company: title, company_domain: docs[0].domain }] } : {}
    const run = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering', ...watch }, {
      apiKey: 'fixture', readPage: async url => {
        const d = docs.find(row => row.url === url)
        return d ? { url, title: d.title, text: d.snippet, page_age: null } : null
      },
      onLeadWithdrawn: lead => { saved.delete(lead.evidence_url) },
      onLeadVerified: lead => { saved.add(lead.evidence_url) },
    }))
    assert.equal(run.stop, 'end_turn', run.note ?? '')
    assert.equal(run.leads.length, mode === 'distinct' || mode === 'ambiguous' ? 2 : 1)
    if (mode === 'unbound') return
    const expected = mode === 'watch' || mode === 'ambiguous' ? docs.slice(1) : docs
    assert.deepEqual([...saved].sort(), expected.map(d => d.url).sort())
    for (const d of expected) {
      const lead = run.leads.find(l => l.domain === d.domain)
      assert.equal(lead?.evidence_url, d.url)
      assert.equal(lead?.date, d.date)
      assert.equal(lead?.evidence_quote, d.snippet)
    }
  } finally { globalThis.fetch = real }
})
