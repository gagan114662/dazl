import test from 'node:test'
import assert from 'node:assert/strict'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'

process.env.DAZL_BUYER_RESEARCH_AGENT = '1'
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
process.env.DAZL_SEARCH_PLAN_QUERIES = '3'
process.env.DAZL_SEARCH_QUERIES = '3'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }

// A launch check returned no company URLs. Its two categories both contained
// hiring clauses, and two searches also required a second role and an email.
async function run(buyerTypes: string[], hitQuery: string, event = 'Anytown software businesses "hiring SDRs"', pageText = '', query = 'Software companies hiring SDRs in Anytown') {
  const searches: string[] = [], prompts: string[] = [], stats: unknown[] = []
  const original = globalThis.fetch, info = console.info
  console.info = (line: unknown) => {
    const value = JSON.parse(String(line))
    if (value.type === 'buyer_search_sources') stats.push(value)
  }
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(contract)
    if (u.hostname === 'search.fixture.test' && init?.method !== 'POST') return new Response('')
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') {
      searches.push(...body.queries)
      return Response.json(Object.fromEntries(body.queries.map((q:string) => [q, q === hitQuery ? [
        { title: 'Fixture listings', url: 'https://index.fixture.test/companies', snippet: 'Named local businesses' },
        { title: 'Unsafe link', url: 'javascript:alert(0)', snippet: 'Never a source' },
      ] : []])))
    }
    assert.equal(u.hostname, 'hermes.fixture.test')
    if (body.response_kind === 'buyer_venues') return Response.json({ text: '{"venues":[]}' })
    if (body.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({
      seller_category: 'training provider', buyer_types: buyerTypes, buyer_contacts: ['VP of Sales', 'Chief Revenue Officer'],
      location: 'Anytown', search_queries: [event, 'Anytown sales training providers'],
    }) })
    assert.equal(body.response_kind, 'buyer_candidates')
    prompts.push(body.prompt)
    return Response.json({ text: '{"candidates":[]}' })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery(
      { query, offer: 'Sales training' },
      { apiKey: 'fixture', readPage: async url => pageText ? { url, title: 'Fixture listings', text: pageText, page_age: null } : null },
    ))
    assert.equal(result.stop, 'end_turn', result.note ?? '')
    assert.deepEqual(result.leads, [], 'a list of employers is only a source for classification')
    return { searches, prompts, stats }
  } finally { globalThis.fetch = original; console.info = info }
}

test('#2249 keep an employer lookup independent of the vacancy and purchasing role within a single search batch', async () => {
  const types = ['B2B software companies hiring sales development representatives', 'B2B software companies hiring account executives']
  const hitQuery = 'B2B software companies Anytown'
  const { searches, prompts, stats } = await run(types, hitQuery)
  assert.equal(searches.length, 3)
  assert.ok(searches.includes(hitQuery), 'one standalone company search')
  assert.ok(searches.some(query => query.includes('VP of Sales') && !query.includes('hiring')))
  assert.ok(searches.includes('Anytown software businesses "hiring SDRs"'), 'keep the planned event')
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].includes('Software companies hiring SDRs in Anytown'), 'the evidence judge still receives the original request')
  assert.deepEqual(stats, [{ type: 'buyer_search_sources', queries: 3, groups: 3, nonempty: 1, rows: 2, source_urls: 1 }])
})

test('#2249 protect hiring as a category word and report empty results without queries or source details', async () => {
  const { searches, prompts, stats } = await run(['hiring platforms', 'recruiting agencies'], '')
  assert.ok(searches.includes('hiring platforms Anytown'))
  assert.equal(prompts.length, 0)
  assert.deepEqual(stats, [{ type: 'buyer_search_sources', queries: 3, groups: 3, nonempty: 0, rows: 0, source_urls: 0 }])
})

test('#2249 planner job titles on careers pages do not require the word hiring', async () => {
  const query = 'Anytown software business careers sales development representative'
  const { searches, prompts } = await run(['software businesses'], query, query)
  assert.ok(searches.includes(query), 'keep a source-native job search in the first batch')
  assert.equal(prompts.length, 1)
})

test('#2249 a page header cannot displace the original search context or turn it into proof', async () => {
  const { prompts } = await run(['Studios'], 'Studios Anytown', undefined, 'Accept cookies to continue')
  assert.equal(prompts.length, 1)
  const entries = JSON.parse(prompts[0].split('EVIDENCE: ')[1])
  assert.equal(entries[0].snippet, 'Accept cookies to continue')
  assert.equal(entries[0].search_snippet, 'Named local businesses')
  assert.match(prompts[0], /search_snippet is an indexed clue only/)
})

test('#2249 profile searches for an open position cannot displace the employer and its event', async () => {
  const event = 'Anytown employers "hiring an office manager"'
  const { searches, prompts } = await run(['Studios','Agencies','Retailers'], event, event, '',
    'Companies in Anytown hiring an office manager')
  assert.equal(searches.length, 3)
  assert.ok(searches.includes(event))
  assert.equal(prompts.length, 1)
})

test('#2249 one repeated brief cannot discard the other discovery queries or change the audience', async () => {
  const original = 'Software companies hiring SDRs in Anytown'
  const hit = 'Software companies Anytown'
  const { searches, prompts } = await run(['Software companies'], hit, original.toUpperCase().replace(' ', '   '), '', original)
  assert.ok(searches.includes(hit))
  assert.ok(searches.every(q => q.replace(/\s+/g, ' ').toLowerCase() !== original.toLowerCase()))
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].includes(original))
})
