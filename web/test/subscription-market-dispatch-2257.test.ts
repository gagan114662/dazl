// #2257: a subscription search for a request naming several countries stays one search: one plan, one spending limit and one
// first round of the same size, each market asked in its own locale with an equal share of it, and one wording question, metered
// for the model ceiling, adding each market's own-language searches. Every way that question can fail leaves the search truthful:
// an unknown charge or a refusal stops it before any web search, its own budget ends it there, and anything else falls back
// to the planner's searches in each market's locale. Fixtures: the public benchmark request (bench/prompts.json
// latam-nearshoring-new-plant), the subscription's recorded translation of it (fixtures/market-translation-2257), a plan in the
// request's own words (no recorded planner answer exists), the exclusion and German requests of search-market-tasks-2257.test.ts,
// public postings in Mexico City as their board returned them (fixtures/1201-alertmedia-greenhouse.json), and the open company
// data's recorded answer of company-base-1910.test.ts (fixtures/company-list-1910.json), its companies placed in one country or two.
import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { costing } from './helpers/search-budget-world.ts'
import { runWithScanSpend, runWithoutAccountSpend, scanCapConfig, scanSpendCalls } from '../lib/scan/spend-cap.ts'
import { resolveSearchMarket } from '../lib/scan/search-market.ts'
import type { Db } from '../lib/db/client.ts'

process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
process.env.DAZL_GATEWAY_OUTAGE_WAIT_MS = '0'
process.env.HERMES_COMPLETION_BACKOFF_MS = '1'
// The first round's size for every test here: the planner's searches for the benchmark request fill it.
const ROUND = 8
process.env.DAZL_SEARCH_QUERIES = String(ROUND)
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

const benchmark = (JSON.parse(readFileSync(new URL('../../bench/prompts.json', import.meta.url), 'utf8')) as { cases: { id: string; query: string; offer: string }[] })
  .cases.find(entry => entry.id === 'latam-nearshoring-new-plant')!
const [spanish, portuguese] = JSON.parse(readFileSync(new URL('./fixtures/market-translation-2257/benchmark-reading.json', import.meta.url), 'utf8')) as [string, string]
const mexicoOnly = spanish.replace(' o Brasil', ''), brazilOnly = portuguese.replace('no México ou ', '')
const recorded = { markets: [{ country: 'MX', translated: spanish, queries: [mexicoOnly] }, { country: 'BR', translated: portuguese, queries: [brazilOnly] }] }
const nearshoring = { seller_category: 'plant setup and site operations services', buyer_kind: 'organisations', buyer_types: ['manufacturing companies'], buyer_contacts: ['Operations director'],
  location: 'Mexico or Brazil', search_queries: ['manufacturing companies announcing a new plant in Mexico', 'manufacturing companies opening a country office in Brazil'], request_queries: [], local_queries: [] }
const companies = (location: string, search: string[]) => ({ seller_category: 'business services', buyer_kind: 'organisations', buyer_types: ['companies'], buyer_contacts: ['Managing director'], location, search_queries: search, request_queries: [], local_queries: [] })
const CONTRACT = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }
const tenant = 'f'.repeat(32)

interface Asked { kind: string; prompt: string }
interface Options {
  plan: unknown
  contract?: Record<string, unknown>
  // The wording answer, or a Response the gateway gives instead.
  wording?: unknown
  tokens?: (kind: string) => { input_tokens: number; output_tokens: number } | null
  search?: (body: { queries: string[]; locale?: string }) => Response | null
  // The companies the open company data lists for the request's places, which resolve to Mexico or Brazil.
  list?: Record<string, unknown>[]
}
const TREE = 'services_and_business(manufacturer)'
const FINISH = { action: 'finish', queries: null, url: null, domain: null, record: null }
function gateway(o: Options) {
  const asked: Asked[] = [], posts: { queries: string[]; locale?: string }[] = []
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === '/health') return Response.json({ ...CONTRACT, market_wording: 'v1', ...(o.list ? { company_kinds: 'v1' } : {}), ...o.contract })
    if (url.hostname.includes('nominatim')) return Response.json([{ boundingbox: ['-10', '10', '-60', '-40'], address: { country_code: /Bra[sz]il/.test(url.searchParams.get('q') ?? '') ? 'br' : 'mx' }, geojson: null }])
    if (url.hostname === 'search.fixture.test' && url.pathname === '/companies/categories') return o.list ? Response.json({ release: '2026-12-16.0', tree: TREE }) : new Response('', { status: 404 })
    if (url.hostname === 'search.fixture.test' && url.pathname === '/companies') return Response.json({ id: 'ab'.repeat(12), release: '2026-12-16.0', total: o.list!.length, kept: o.list!.length, with_website: o.list!.length, with_email: 0, rows: o.list })
    if (url.hostname === 'search.fixture.test') {
      // The search host's own read of the listed websites' team pages: none is served here, so it is not counted as a web search.
      if (url.pathname.endsWith('/pages')) return new Response('', { status: 404 })
      if (init?.method !== 'POST') return new Response('ok')
      const body = JSON.parse(String(init.body)) as { queries: string[]; locale?: string }
      posts.push(body)
      return o.search?.(body) ?? Response.json(Object.fromEntries(body.queries.map(q => [q, []])))
    }
    assert.equal(url.hostname, 'hermes.fixture.test', 'no other service is called')
    const { response_kind: kind, prompt } = JSON.parse(String(init?.body)) as { response_kind: string; prompt: string }
    asked.push({ kind, prompt })
    if (kind === 'buyer_market_wording' && o.wording instanceof Response) return o.wording
    const answer = kind === 'buyer_company_plan' ? o.plan : kind === 'buyer_venues' ? { venues: [] } : kind === 'buyer_market_wording' ? o.wording : kind === 'buyer_candidates' ? { candidates: [] }
      : kind === 'buyer_company_kinds' ? { buyer_categories: ['manufacturer'], seller_categories: [], independent_only: false, places: ['Mexico', 'Brazil'] } : kind === 'buyer_research_turn' ? FINISH : {}
    const tokens = o.tokens ? o.tokens(kind) : costing(0.003)
    return Response.json({ model: CONTRACT.model, ...(tokens ? { usage: tokens } : {}), response: JSON.stringify(answer) })
  }) as typeof globalThis.fetch
  return { fetch, asked, posts, kinds: () => asked.map(a => a.kind), wordingPrompts: () => asked.filter(a => a.kind === 'buyer_market_wording').map(a => a.prompt) }
}
type Gateway = ReturnType<typeof gateway>
type Input = Parameters<typeof runHermesDiscovery>[0]
async function search(g: Gateway, input: Input, ledger?: { db: Db; job: string }, deps: Partial<Parameters<typeof runHermesDiscovery>[1]> = {}) {
  const real = globalThis.fetch
  globalThis.fetch = g.fetch
  try {
    const run = () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: async () => null, ...deps })
    if (!ledger) return await runWithoutAccountSpend('test', run)
    await ledger.db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [ledger.job, tenant, 'Seller', 'manufacturing', 'Mexico or Brazil'])
    return await runWithScanSpend({ db: ledger.db, jobId: ledger.job, tenantId: tenant, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: 1 }, run)
  } finally { globalThis.fetch = real }
}
const sent = (g: Gateway) => g.posts.flatMap(post => post.queries)
const MEXICO = /Mexico|México/, BRAZIL = /Brazil|Brasil/

bothEngines('#2257: the benchmark request asks one metered wording question and searches each market in its own locale, its own words first', async ({ db }) => {
  const g = gateway({ plan: nearshoring, wording: recorded })
  const r = await search(g, { query: benchmark.query, offer: benchmark.offer }, { db, job: 'nearshoring' })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.deepEqual(g.wordingPrompts().length, 1, 'one question for both markets')
  assert.ok(g.wordingPrompts()[0].includes(`REQUEST: ${JSON.stringify(benchmark.query)}`), 'the request reaches it word for word')
  assert.equal(sent(g).length, ROUND, 'the same first round as a search of one market')
  assert.equal(r.searches, ROUND)
  for (const post of g.posts) {
    assert.ok(post.locale === 'es-MX' || post.locale === 'pt-BR', `asked in a market's locale: ${post.locale}`)
    const [own, other] = post.locale === 'es-MX' ? [MEXICO, BRAZIL] : [BRAZIL, MEXICO]
    for (const query of post.queries) assert.ok(own.test(query) && !other.test(query), `no batch mixes the markets: ${post.locale} ${query}`)
  }
  assert.deepEqual(new Set(g.posts.slice(0, 2).map(post => post.locale)), new Set(['es-MX', 'pt-BR']), 'both markets are asked in the first two batches')
  assert.equal(g.posts.find(post => post.locale === 'es-MX')!.queries[0], mexicoOnly)
  assert.equal(g.posts.find(post => post.locale === 'pt-BR')!.queries[0], brazilOnly)
  assert.deepEqual(r.markets, [
    { country: 'MX', locale: 'es-MX', original: benchmark.query, translated: spanish, wording: 'translated', queries: 4, local_queries: 1, answered: 2, rows: 0 },
    { country: 'BR', locale: 'pt-BR', original: benchmark.query, translated: portuguese, wording: 'translated', queries: 4, local_queries: 1, answered: 2, rows: 0 },
  ])
  assert.equal(r.markets_unsearched, undefined)
  const rows = await scanSpendCalls(db, 'nearshoring', tenant)
  assert.deepEqual(g.kinds().sort(), ['buyer_company_plan', 'buyer_market_wording', 'buyer_venues'])
  assert.equal(rows.length, g.asked.length, 'one ledger row for each question, the wording question included')
  assert.ok(rows.every(row => row.status === 'settled' && row.actual_usd === 0))
  assert.equal(r.usd.toFixed(3), '0.009')
})

bothEngines('#2257, #2726: the model ceiling still refuses the wording question after subscription answers settled at zero', async ({ db }) => {
  // The plan's answer uses the budget up, so nothing is left to set aside for the wording question.
  const g = gateway({ plan: nearshoring, wording: recorded, tokens: kind => kind === 'buyer_company_plan' ? costing(0.95) : costing(0.003) })
  const r = await search(g, { query: benchmark.query, offer: benchmark.offer }, { db, job: 'refused' })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.equal(r.failure, undefined)
  assert.deepEqual(g.kinds().sort(), ['buyer_company_plan', 'buyer_venues'], 'the wording question was never sent')
  assert.deepEqual(g.posts, [], 'no web search after the limit')
  assert.deepEqual(r.cut_short, ['spend_limit'])
  assert.deepEqual(r.markets?.map(m => [m.country, m.wording, m.answered]), [['MX', 'spend_limit', 0], ['BR', 'spend_limit', 0]])
  assert.equal(r.markets_unsearched, true)
  const rows = await scanSpendCalls(db, 'refused', tenant)
  assert.deepEqual(rows.filter(row => row.status === 'refused').map(row => [row.reason, row.actual_usd]), [['scan_spend_cap', null]])
  assert.deepEqual(rows.filter(row => row.status === 'settled').map(row => row.actual_usd), [0, 0])
  assert.equal(r.usage.usd.toFixed(3), '0.953')
})

bothEngines('#2257: an unknown charge for the wording answer stops the search before any web search or other question', async ({ db }) => {
  const g = gateway({ plan: nearshoring, wording: recorded, tokens: kind => kind === 'buyer_market_wording' ? null : costing(0.003) })
  const r = await search(g, { query: benchmark.query, offer: benchmark.offer }, { db, job: 'uncertain' })
  assert.equal(r.stop, 'error')
  assert.equal(r.failure?.message, 'accounting_uncertain')
  assert.equal(g.kinds().at(-1), 'buyer_market_wording', 'nothing was asked after it')
  assert.equal(g.kinds().length, 3)
  assert.deepEqual(g.posts, [])
  const rows = await scanSpendCalls(db, 'uncertain', tenant)
  assert.equal(rows.length, 3)
  assert.equal(rows.filter(row => row.status === 'kept' && row.actual_usd === null).length, 1, 'its reservation is kept, unknown')
})

bothEngines('#2257: a gateway without the wording question is not asked it and holds nothing for it; each market is still searched in its own locale', async ({ db }) => {
  const g = gateway({ plan: nearshoring, contract: { market_wording: undefined } })
  const r = await search(g, { query: benchmark.query, offer: benchmark.offer }, { db, job: 'unoffered' })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.deepEqual(g.kinds().sort(), ['buyer_company_plan', 'buyer_venues'])
  assert.equal((await scanSpendCalls(db, 'unoffered', tenant)).length, 2)
  assert.deepEqual([...new Set(g.posts.map(post => post.locale))].sort(), ['es-MX', 'pt-BR'])
  assert.ok(sent(g).every(query => !query.includes(spanish.split(' ')[0])), 'no own-language search without an answer')
  assert.deepEqual(r.markets?.map(m => [m.country, m.wording, m.translated, m.queries, m.answered > 0]), [['MX', 'unavailable', null, 4, true], ['BR', 'unavailable', null, 4, true]])
  assert.equal(r.markets_unsearched, undefined)
})

bothEngines('#2257: a readable wording answer that breaks its contract is counted against the model ceiling but not used', async ({ db }) => {
  const g = gateway({ plan: nearshoring, wording: { markets: [...recorded.markets].reverse() } })
  const r = await search(g, { query: benchmark.query, offer: benchmark.offer }, { db, job: 'invalid' })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.ok(!sent(g).includes(mexicoOnly) && !sent(g).includes(brazilOnly), 'none of its searches is used')
  assert.equal(sent(g).length, ROUND)
  assert.deepEqual(r.markets?.map(m => [m.country, m.wording, m.translated, m.queries]), [['MX', 'invalid', null, 4], ['BR', 'invalid', null, 4]])
  const rows = await scanSpendCalls(db, 'invalid', tenant)
  assert.equal(rows.length, 3)
  assert.ok(rows.every(row => row.status === 'settled' && row.actual_usd === 0))
  assert.equal(r.usage.usd.toFixed(3), '0.009')
})

for (const [name, input] of [
  ['typed in the request', { query: 'Companies in France and Germany excluding Canada' }],
  ['added on review', { query: 'Companies in France and Germany', reviewed: { signals: [], exclude: ['Canada'] } }],
] as [string, Input][]) {
  test(`#2257: an excluded country ${name} is never searched and reaches the wording question in the seller's words`, async () => {
    // A wording answer with no markets in it: refused, so only the planner's searches are sent. The planner's first search is for
    // the excluded country, in the shape its own lanes write a place (expandBuyerQueries). The first round keeps the first planner
    // event search beside its category searches, so only the exclusion keeps this one out.
    const g = gateway({ plan: companies('France and Germany', ['companies Canada (hiring OR careers OR vacancies)', 'companies in France', 'companies in Germany']), wording: {} })
    const r = await search(g, input)
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    const prompt = g.wordingPrompts()[0]
    assert.match(prompt, /Canada/, 'the exclusion is in the request the question carries')
    assert.match(prompt, /MARKETS: \[\{"country":"FR".*\},\{"country":"DE".*\}\]$/)
    assert.deepEqual([...new Set(g.posts.map(post => post.locale))].sort(), ['de-DE', 'fr-FR'])
    assert.ok(sent(g).every(query => !/Canada|Kanada/.test(query)), 'no search names the excluded country')
    assert.deepEqual(r.markets?.map(m => [m.country, m.wording, m.queries]), [['FR', 'invalid', 4], ['DE', 'invalid', 4]])
  })
}

// The request names a city in each country, as a seller near one plant would type it. The planner's own searches name those
// cities; the category searches built from the plan name the first place of its location (wide-area.ts searchPlace).
const cities = (search: string[]) => ({ ...nearshoring, buyer_types: ['manufacturers'], location: 'Mexico City, Mexico and São Paulo, Brazil', search_queries: search })
const CITY_REQUEST = 'Manufacturers in Mexico City, Mexico and São Paulo, Brazil'

test('#2257: a request naming a city in each country asks each city in its own country\'s locale and renames no city', async () => {
  const g = gateway({ plan: cities(['manufacturers opening a new plant in Mexico City', 'manufacturers opening a new plant in São Paulo']), contract: { market_wording: undefined } })
  const r = await search(g, { query: CITY_REQUEST })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  for (const post of g.posts) for (const query of post.queries) {
    if (/Mexico City/.test(query)) assert.equal(post.locale, 'es-MX', query)
    else if (/São Paulo/.test(query)) assert.equal(post.locale, 'pt-BR', query)
    else assert.equal(post.locale, undefined, `a search naming neither city is asked for no market: ${query}`)
    assert.ok(!/Brazil City|Mexico Paulo|São Mexico/.test(query), `no city is renamed into the other country: ${query}`)
  }
  assert.ok(r.markets!.every(m => m.queries > 0), JSON.stringify(r.markets))
  assert.equal(r.markets_unsearched, undefined)
})

test('#2257: a named country whose city the planner never searched gets no search of another city, and the search says so', async () => {
  const g = gateway({ plan: cities(['manufacturers in Mexico City']), contract: { market_wording: undefined } })
  const r = await search(g, { query: CITY_REQUEST })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.ok(sent(g).length > 0 && sent(g).every(query => /Mexico City/.test(query) && !BRAZIL.test(query)), JSON.stringify(sent(g)))
  assert.deepEqual([...new Set(g.posts.map(post => post.locale))], ['es-MX'])
  assert.deepEqual(r.markets?.map(m => [m.country, m.queries, m.answered]), [['MX', sent(g).length, g.posts.length], ['BR', 0, 0]])
  assert.equal(r.markets_unsearched, true)
})

test('#2257: a request in German is dispatched exactly as the same request in English', async () => {
  const plan = companies('Germany and Austria', ['companies in Germany', 'companies in Austria'])
  const english = gateway({ plan, contract: { market_wording: undefined } }), german = gateway({ plan, contract: { market_wording: undefined } })
  const a = await search(english, { query: 'Companies in Germany and Austria' }), b = await search(german, { query: 'Firmen in Deutschland und Österreich' })
  assert.deepEqual(german.posts, english.posts)
  assert.deepEqual([...new Set(english.posts.map(post => post.locale))].sort(), ['de-AT', 'de-DE'])
  assert.deepEqual(b.markets?.map(m => ({ ...m, original: null })), a.markets?.map(m => ({ ...m, original: null })))
  assert.deepEqual(b.markets?.map(m => [m.country, m.original, m.queries]), [['DE', 'Firmen in Deutschland und Österreich', 4], ['AT', 'Firmen in Deutschland und Österreich', 4]])
})

test('#2257: when one market\'s searches all fail, the other market\'s results are still read and the search says a market went unsearched', async () => {
  const board = JSON.parse(readFileSync(new URL('./fixtures/1201-alertmedia-greenhouse.json', import.meta.url), 'utf8')) as { list: { jobs: { absolute_url: string; title: string; location: { name: string } }[] } }
  const postings = board.list.jobs.filter(job => job.location.name === 'Mexico City, Mexico').map(job => ({ url: job.absolute_url, title: job.title, snippet: job.location.name }))
  const g = gateway({ plan: nearshoring, wording: recorded, search: body => body.locale === 'pt-BR' ? new Response('bad gateway', { status: 502 })
    : body.queries.includes(mexicoOnly) ? Response.json(Object.fromEntries(body.queries.map(q => [q, q === mexicoOnly ? postings : []]))) : null })
  const r = await search(g, { query: benchmark.query, offer: benchmark.offer })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.deepEqual(r.markets?.map(m => [m.country, m.answered, m.rows]), [['MX', 2, postings.length], ['BR', 0, 0]])
  assert.equal(r.markets_unsearched, true)
  const read = g.asked.filter(a => a.kind === 'buyer_candidates').map(a => a.prompt).join('\n')
  for (const posting of postings) assert.ok(read.includes(posting.url), 'every result the answered market found is looked at')
  assert.equal(postings.length, 4)
})

test('#2257: a request naming two countries and excluding one of them is searched in the remaining country\'s locale', async () => {
  // The exclusion request of search-market-tasks-2257.test.ts, its market resolved as the scan runner resolves it.
  const query = 'Companies in France and Germany excluding France'
  const g = gateway({ plan: companies('Germany', ['companies in Germany', 'companies Germany (hiring OR careers OR vacancies)']), contract: { market_wording: undefined } })
  const r = await search(g, { query, market: resolveSearchMarket(query) })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.ok(g.posts.length > 0)
  assert.deepEqual([...new Set(g.posts.map(post => post.locale))], ['de-DE'])
  assert.equal(r.markets_unsearched, undefined)
})

// The recorded company rows, placed in the given countries in turn.
const listedIn = (...countries: string[]) => (JSON.parse(readFileSync(new URL('./fixtures/company-list-1910.json', import.meta.url), 'utf8')) as { rows: Record<string, unknown>[] }).rows
  .map((row, i) => ({ ...row, country: countries[i % countries.length] }))
const LIST_REQUEST = 'Manufacturers in Mexico and Brazil'
const manufacturers = companies('Mexico and Brazil', ['manufacturers Mexico', 'manufacturers Brazil'])

test('#2257: a company list with companies in only one named country does not stand in for the web: the other country is searched in its locale', async () => {
  const g = gateway({ plan: manufacturers, contract: { market_wording: undefined }, list: listedIn('MX') })
  const r = await search(g, { query: LIST_REQUEST }, undefined, { onCompanies: () => {} })
  assert.ok(g.kinds().includes('buyer_company_kinds'), 'the list was looked up')
  assert.ok(g.posts.some(post => post.locale === 'pt-BR'), JSON.stringify(g.posts))
  assert.ok(r.markets!.find(m => m.country === 'BR')!.answered > 0, JSON.stringify(r.markets))
  assert.equal(r.markets_unsearched, undefined)
})

test('#2257: a company list with companies in every named country stands in for the web', async () => {
  const g = gateway({ plan: manufacturers, contract: { market_wording: undefined }, list: listedIn('MX', 'BR') })
  const r = await search(g, { query: LIST_REQUEST }, undefined, { onCompanies: () => {} })
  assert.deepEqual(g.posts, [], 'no web search for companies')
  assert.equal(r.markets_unsearched, undefined)
})

// People's requests, as a seller of moving services for households would type them: the plan searches request posts only.
const households = (requests: string[]) => ({ seller_category: 'moving services', buyer_kind: 'individuals', buyer_types: [], buyer_contacts: [], location: 'Mexico or Brazil', search_queries: [], request_queries: requests, local_queries: [] })
const PEOPLE_REQUEST = 'Families moving house in Mexico or Brazil'

test('#2257: a people-only request naming two countries says a country went unsearched when no answered request search names it', async () => {
  const g = gateway({ plan: households(['family looking for movers to Mexico']) })
  const r = await search(g, { query: PEOPLE_REQUEST })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.ok(sent(g).length > 0, 'the request posts were searched')
  assert.equal(r.markets_unsearched, true)
})

test('#2257: a people-only request whose answered request searches name every named country is not partial for them', async () => {
  const g = gateway({ plan: households(['family looking for movers to Mexico', 'family looking for movers to Brazil']) })
  const r = await search(g, { query: PEOPLE_REQUEST })
  assert.equal(r.stop, 'end_turn', r.note ?? '')
  assert.ok(sent(g).some(query => MEXICO.test(query)) && sent(g).some(query => BRAZIL.test(query)), JSON.stringify(sent(g)))
  assert.equal(r.markets_unsearched, undefined)
})
