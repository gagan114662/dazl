import assert from 'node:assert/strict'
import test from 'node:test'
import { bothEngines } from './helpers/engines.ts'
import { runWithScanSpend, scanCapConfig } from '../lib/scan/spend-cap.ts'
import { withChatgptTest } from '../lib/llm/chatgpt-test.ts'
import { localLanguageName, searchLocale } from '../lib/search/search-locale.ts'

// Kraków, 2026-12-15: every search went to the engines in English with no country, and the planner wrote only English
// searches, so a search for plumbers in Kraków found only US firms. A search for a place now asks the engines in that
// country's language and country, and the planner adds searches written in the local language, asked first.
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

test('a country maps to its own search locale, and only listed countries do', () => {
  assert.equal(searchLocale('PL'), 'pl-PL')
  assert.equal(searchLocale('pt'), 'pt-PT')
  assert.equal(searchLocale('GB'), 'en-GB')
  assert.equal(searchLocale('XX'), null)
  assert.equal(searchLocale(null), null)
  assert.equal(searchLocale('pl-PL&x'), null)
  assert.equal(localLanguageName('PL'), 'Polish')
  assert.equal(localLanguageName('US'), null, 'an English-speaking country gets no second language')
})

const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true, codex_test: true }

// #2249: eight saved results described profiles or rankings without a buying event.
// Exercise real planning and dispatch with empty fixture responses and a single batch.
for (const variant of ['default', 'event', 'literal', 'bare', 'category', 'recent-category', 'quoted-category', 'fallback'] as const) for (const country of ['PL', 'CA'] as const) {
  const limited = variant !== 'default'
  bothEngines(`search locale and local-language searches: ${country}${limited ? ' #2249 capped ' + variant + ' search' : ''}`, async ({ db }) => {
    const user = 'f'.repeat(32), old = process.env.DAZL_CHATGPT_TEST_USERS
    process.env.DAZL_CHATGPT_TEST_USERS = user
    const job = 'locale-' + country, place = country === 'PL' ? 'Kraków, Poland' : 'Halifax, Canada'
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [job, user, 'Seller', 'trades', place])
    const plan = { seller_category: 'plumber', buyer_types: ['property managers'], buyer_contacts: ['Property manager'], location: place, search_queries: ['property managers ' + place], buyer_kind: 'organisations', request_queries: [], local_queries: ['zarządca nieruchomości Kraków'] }
    const signal = variant === 'bare' ? (country === 'CA' ? 'events' : 'event') : variant === 'literal' ? (country === 'CA' ? 'recent events' : 'recent event') : 'expansion'
    const event = 'property managers ' + signal + ' ' + place
    const limits = ['DAZL_SEARCH_PLAN_QUERIES', 'DAZL_SEARCH_QUERIES']
    const previous = limits.map(key => process.env[key])
    if (limited) {
      if (variant.endsWith('category')) {
        plan.buyer_types = ['event venues']
        plan.search_queries = [variant === 'quoted-category' ? '"event venues" ' + place : (variant === 'category' ? 'best' : 'new') + ' event venues ' + place]
      }
      plan.buyer_types.push('facility managers', 'building operators')
      if (variant === 'event' || variant === 'literal' || variant === 'bare') plan.search_queries.push(event)
      for (const key of limits) process.env[key] = '3'
    }
    const searches: Array<{ queries: string[]; locale?: unknown }> = [], prompts: string[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/health') return Response.json(contract)
      if (url.hostname === 'search.fixture.test') {
        if (init?.method !== 'POST') return new Response('ok')
        const body = JSON.parse(String(init.body)); searches.push(body)
        return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, []])))
      }
      const body = JSON.parse(String(init?.body))
      if (body.response_kind === 'buyer_company_plan') prompts.push(body.prompt)
      const answer = body.response_kind === 'buyer_company_plan' ? plan : body.response_kind === 'buyer_venues' ? { venues: [] } : body.response_kind === 'buyer_candidates' ? { candidates: [] } : {}
      return Response.json({ model: 'chatgpt-codex', usage: { input_tokens: 0, output_tokens: 0 }, response: JSON.stringify(answer) })
    }
    try {
      await withChatgptTest(user, () => runWithScanSpend({ db, jobId: job, tenantId: user, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: 1 }, () => runHermesDiscovery({ query: 'plumber ' + place, market: { country, language: 'en' } }, { readPage: async () => null, apiKey: 'HERMES_FIXTURE', maxUsd: 1 }))).catch(() => null)
    } finally {
      for (const [i, key] of limits.entries()) {
        const value = previous[i]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      globalThis.fetch = realFetch
      if (old === undefined) delete process.env.DAZL_CHATGPT_TEST_USERS; else process.env.DAZL_CHATGPT_TEST_USERS = old
    }
    assert.ok(searches.length > 0, 'the search service was asked')
    const asked = searches.flatMap(s => s.queries)
    if (limited) {
      if (variant === 'event' || variant === 'literal' || variant === 'bare') assert.ok(asked.includes(event), 'the planned event must survive the query limit')
      else assert.ok(asked.some(q => q.includes('opening OR moving')), 'keep a dated query when no event was proposed')
      assert.ok(asked.some(q => q.includes('staff directory')), 'keep a contact query')
      assert.equal(asked.length, 3)
      assert.equal(new Set(asked).size, 3)
    }
    if (country === 'PL') {
      assert.ok(searches.every(s => s.locale === 'pl-PL'), 'every batch is asked in Polish, for Poland')
      assert.match(prompts[0] ?? '', /LOCAL LANGUAGE: "Polish"/, 'the planner is told the local language')
      assert.equal(asked[0], 'zarządca nieruchomości Kraków', 'the local-language searches are asked first')
    } else {
      assert.ok(searches.every(s => s.locale === 'en-CA'), 'an English-speaking country still gets its own country')
      assert.doesNotMatch(prompts[0] ?? '', /LOCAL LANGUAGE: "/, 'no local language is named for an English-speaking country')
      assert.ok(!asked.includes('zarządca nieruchomości Kraków'), 'local searches are ignored without a local language')
    }
  })
}
