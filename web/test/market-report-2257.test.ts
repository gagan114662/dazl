// #2257 and #773: a scan whose request names several countries keeps, in its run report, each market's original request beside
// its translation and what its share of the first round got, and a market that got no answered search makes the result partial
// in plain words on the search's own page. Fixtures: the public benchmark request (bench/prompts.json latam-nearshoring-new-plant)
// and the planner searches of subscription-market-dispatch-2257.test.ts, through the shared search world.
import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')

const benchmark = (JSON.parse(readFileSync(new URL('../../bench/prompts.json', import.meta.url), 'utf8')) as { cases: { id: string; query: string }[] })
  .cases.find(entry => entry.id === 'latam-nearshoring-new-plant')!
const MEXICO = 'manufacturing companies announcing a new plant in Mexico', BRAZIL = 'manufacturing companies opening a country office in Brazil'
const UNSEARCHED = 'not every country named in the request was searched'
// The world's search service answers every query it answers with each of these companies once.
const COMPANIES = 3

type Market = { country: string; locale: string; original: string; translated: string | null; wording: string; queries: number; local_queries: number; answered: number; rows: number }

const nearshoring = { seller_category: 'plant setup and site operations services', buyer_types: ['manufacturing companies'], buyer_contacts: ['Operations director'], location: 'Mexico or Brazil', search_queries: [MEXICO, BRAZIL] }
// unanswered: the locales whose batches the search service refuses with a 502, as it does when its engines are down.
async function marketScan(unanswered: string[] = [], query = benchmark.query, plan: object = nearshoring, env: Record<string, string> = {}) {
  const w = world({ companies: COMPANIES, onModel: call => call.kind === 'buyer_company_plan'
    ? Response.json({ text: JSON.stringify(plan), model: 'claude-sonnet-4-6', usage: { ...costing(0.003), cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) : undefined })
  const real = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.hostname === 'search.fixture.test' && u.pathname === '/search' && unanswered.includes(String((JSON.parse(String(init?.body)) as { locale?: string }).locale)))
      return new Response('', { status: 502 })
    return w.fetch(input as string, init)
  }) as typeof fetch
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SEARCH_RESEARCH_PARALLEL: '1', ...env }, async () => {
      const scan = await scanOf(w, 'acct-ordinary', (db, id) => { db.prepare('UPDATE scan_jobs SET query = ? WHERE id = ?').run(query, id) })
      try {
        const outcome = await runJob(scan.db, scan.job, scan.deps)
        return { outcome, report: scan.report(), discover: scan.report().discover as { cut_short?: string[]; markets?: Market[] }, shown: await scan.shown() }
      } finally { scan.db.close() }
    })
  } finally { globalThis.fetch = real }
}

// The shared world's gateway does not offer the wording question, so each market is searched in its own locale, untranslated.
const asked = (country: string, locale: string) => ({ country, locale, original: benchmark.query, translated: null, wording: 'unavailable', local_queries: 0 })
const request = (markets: Market[] | undefined) => markets?.map(({ country, locale, original, translated, wording, local_queries }) => ({ country, locale, original, translated, wording, local_queries }))

test('#2257: a search of two named countries reports both markets with the original request, and is not partial for them', async () => {
  const s = await marketScan()
  assert.equal(s.outcome, 'done')
  assert.deepEqual(request(s.discover.markets), [asked('MX', 'es-MX'), asked('BR', 'pt-BR')])
  const [mx, br] = s.discover.markets!
  assert.ok(mx.queries > 0 && mx.answered > 0, JSON.stringify(mx))
  assert.equal(br.queries, mx.queries, 'each market gets an equal share of the first round')
  for (const m of [mx, br]) assert.equal(m.rows, m.queries * COMPANIES, `every search of ${m.country} was answered`)
  assert.ok(!s.discover.cut_short?.includes('markets_unsearched'))
  assert.ok(!(s.shown.outcome.partial ?? '').includes(UNSEARCHED))
})

test('#2257: a named country whose searches all went unanswered makes the result partial, said on the search page', async () => {
  const s = await marketScan(['pt-BR'])
  assert.equal(s.outcome, 'done')
  assert.deepEqual(request(s.discover.markets), [asked('MX', 'es-MX'), asked('BR', 'pt-BR')])
  const [mx, br] = s.discover.markets!
  assert.ok(mx.answered > 0 && mx.rows > 0, JSON.stringify(mx))
  assert.ok(br.queries > 0, 'Brazil was asked')
  assert.deepEqual({ answered: br.answered, rows: br.rows }, { answered: 0, rows: 0 })
  assert.ok(s.discover.cut_short?.includes('markets_unsearched'))
  assert.equal(s.shown.outcome.kind, 'leads')
  assert.ok((s.shown.outcome.partial ?? '').includes(UNSEARCHED), s.shown.outcome.partial)
})

test('#2257: a request naming more countries than one search covers is searched, and the search page says not every country was', async () => {
  // The five-country request of search-market-tasks-2257.test.ts, and a plan that keeps its places.
  const query = 'Manufacturers in France, Germany, Spain, Italy and Portugal'
  const s = await marketScan([], query, { ...nearshoring, buyer_types: ['manufacturers'], location: 'France, Germany, Spain, Italy and Portugal', search_queries: ['manufacturers in France', 'manufacturers in Germany'] })
  assert.equal(s.outcome, 'done')
  assert.equal(s.discover.markets, undefined, 'no market plan is made for it')
  assert.ok(s.discover.cut_short?.includes('markets_unsearched'))
  assert.equal(s.shown.outcome.kind, 'leads')
  assert.ok((s.shown.outcome.partial ?? '').includes(UNSEARCHED), s.shown.outcome.partial)
})

test('#2257: with optional run reports off, the search page still says a named country went unsearched, and nothing else is kept', async () => {
  const s = await marketScan(['pt-BR'], benchmark.query, nearshoring, { DAZL_RUN_REPORT: '0' })
  assert.equal(s.outcome, 'done')
  assert.deepEqual(s.report, { attempt: 1, discover: { cut_short: ['markets_unsearched'] } })
  assert.equal(s.shown.outcome.kind, 'leads')
  assert.ok((s.shown.outcome.partial ?? '').includes(UNSEARCHED), s.shown.outcome.partial)
})
