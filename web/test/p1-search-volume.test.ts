// How wide one search goes is a set of numbers, not code: a page that lists many organisations may name many of them,
// and every limit can be raised by an operator. Nothing here depends on a kind of business or a place.
process.env.DAZL_BUYER_FIT_CHECK='0'
import test from 'node:test'
import assert from 'node:assert/strict'
import {answerVenuesAside} from './helpers/venues-aside.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

answerVenuesAside()
process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT='1'
const {runHermesDiscovery}=await import('../lib/search/hermes-search.ts')
const {runWithoutAccountSpend}=await import('../lib/scan/spend-cap.ts')
const {searchLimits}=await import('../lib/search/search-limits.ts')
const {expandBuyerQueries}=await import('../lib/search/free-buyer-lanes.ts')
const contract={completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true}

test('a page that lists many organisations sends each of them on to research, not the first six', async () => {
  const real = globalThis.fetch
  const list = 'https://members.fixture.test/directory'
  const names = Array.from({ length: 20 }, (_, i) => `Member Firm ${String.fromCharCode(65 + i)}${i} Holdings`)
  let found = 0, asked = ''
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input)); if (u.pathname === '/health') return Response.json(contract)
    const b = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(b.queries.map((q: string) => [q, [{ url: list, title: 'Member directory', snippet: 'Our members.' }]])))
    if (b.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({ seller_category: 'supplier', buyer_types: ['member firms'], buyer_contacts: ['Manager'], location: 'Anytown', search_queries: ['member firms Anytown'] }) })
    if (b.response_kind === 'buyer_candidates') { asked = b.prompt; return Response.json({ text: JSON.stringify({ candidates: names.map(company => ({ company, evidence_url: list, signal: company + ' is listed as a member with an office in Anytown.', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer', entity: 'single_organisation' })) }) }) }
    return Response.json({ text: JSON.stringify({ action: 'finish', record: { status: 'not_found' } }) })
  }
  try {
    await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'supplier Anytown', offer: 'Supplies for member firms' }, {
      apiKey: 'fixture', readPage: async url => url === list ? { url, title: 'Member directory', text: 'Our members. ' + names.join('. ') + '.', page_age: null } : null,
      onDiscoveryProgress: p => { found = Math.max(found, (p as { found?: number }).found ?? 0) },
    }))
    assert.equal(found, 20, 'every listed organisation is found and queued for research')
    assert.match(asked, /a page that lists many organisations[^.]*gives one candidate for each listed organisation that fits/)
    assert.doesNotMatch(asked, /at most six candidates/)
  } finally { globalThis.fetch = real }
})

test('every limit is a number an operator can raise; a malformed value keeps the default', () => {
  const d = searchLimits({})
  assert.ok(d.planQueries >= 40 && d.queries >= 90 && d.perGroup >= 30 && d.confirmed >= 150 && d.accepted >= 400, JSON.stringify(d))
  assert.equal(d.parallel, 3, 'research stays at three at once until a faster pace is shown not to be dropped by the free search sources')
  const raised = searchLimits({ DAZL_SEARCH_CONFIRMED_STOP: '500', DAZL_SEARCH_RESEARCH_PARALLEL: '6', DAZL_SEARCH_QUERIES: '200' })
  assert.deepEqual([raised.confirmed, raised.parallel, raised.queries], [500, 6, 200])
  for (const bad of ['', '0', '-3', '1e9', 'many', '99999999', ' 7x']) assert.equal(searchLimits({ DAZL_SEARCH_RESEARCH_PARALLEL: bad }).parallel, 3, JSON.stringify(bad))
})

test('every kind of buyer in the plan gets its own searches, up to the limit', () => {
  const types = Array.from({ length: 10 }, (_, i) => `kind ${i}`)
  const all = expandBuyerQueries([], types, 'Anytown', ['Manager'], 90)
  // #2608: each kind's first five lanes (free-buyer-lanes.test.ts) come before any kind's evidence lanes, which fill up to the limit
  for (const t of types) assert.equal(all.slice(0, 50).filter(q => q.startsWith(t + ' Anytown')).length, 5, t)
  assert.equal(all.length, 90)
  assert.equal(expandBuyerQueries([], types, 'Anytown', ['Manager'], 12).length, 12)
})

// #2607: research on the operator's own plans was held to two at once, below the setting; a list of 192 companies on staging then
// gave about one proven lead a minute. Every route takes the operator's setting, a lower one included.
test('personal research runs at the operator\'s setting, like every other account', async () => {
  const { withChatgptTestIn } = await import('../lib/llm/chatgpt-test.ts')
  const before = process.env.DAZL_CHATGPT_TEST_USERS
  const config = { DAZL_SEARCH_RESEARCH_PARALLEL: '5' }
  process.env.DAZL_CHATGPT_TEST_USERS = 'operator'
  try {
    const read = (user: string, n: number) => withChatgptTestIn(
      { get: async () => ({ n }) } as never, user, async () => {
        await Promise.resolve()
        return [searchLimits(config).parallel, searchLimits({ DAZL_SEARCH_RESEARCH_PARALLEL: '1' }).parallel]
      })
    assert.deepEqual(await Promise.all([read('operator',1),read('customer',1),read('operator',2)]),
      [[5,1],[5,1],[5,1]])
    assert.equal(searchLimits(config).parallel, 5)
  } finally {
    if (before === undefined) delete process.env.DAZL_CHATGPT_TEST_USERS
    else process.env.DAZL_CHATGPT_TEST_USERS = before
  }
})
