// #2257: a request naming several countries is one search that asks each of them in its own locale, with an equal share of the
// first round, and adds searches written in each market's own language when the gateway answers one wording question.
// Fixtures: the public benchmark request (bench/prompts.json latam-nearshoring-new-plant), the subscription's recorded
// translation of it (fixtures/market-translation-2257), the first round planBuyers wrote for that request from a plan in the
// request's own words (no recorded planner answer exists), the exclusion and German requests the foundation's own test uses
// (search-market-tasks-2257.test.ts), and public postings in Mexico City as their board returned them (1201-alertmedia-greenhouse.json).
import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_LOCAL_QUERIES, MAX_LOCAL_QUERY_CHARS, MAX_TRANSLATION_CHARS, excludedCountries, marketWordingQuestion, namedCountries, planMarketQueries, readMarketWording } from '../lib/search/market-sources.ts'
import { searchMarketTasks } from '../lib/scan/search-market.ts'
import { researchBrief } from '../lib/scan/brief-parts.ts'

const request = (JSON.parse(readFileSync(new URL('../../bench/prompts.json', import.meta.url), 'utf8')) as { cases: { id: string; query: string }[] })
  .cases.find(entry => entry.id === 'latam-nearshoring-new-plant')!.query
const [spanish, portuguese] = JSON.parse(readFileSync(new URL('./fixtures/market-translation-2257/benchmark-reading.json', import.meta.url), 'utf8')) as [string, string]
// Each market's own search: its recorded translation with the other market's clause taken out.
const mexicoOnly = spanish.replace(' o Brasil', ''), brazilOnly = portuguese.replace('no México ou ', '')
const firstRound = [
  'manufacturing companies Mexico Operations director (email OR "staff directory" OR contact)',
  'manufacturing companies opening a country office in Brazil',
  'manufacturing companies Mexico',
  'manufacturing companies Mexico (opening OR moving OR hiring OR anniversary OR event) (2026 OR 2025)',
  'manufacturing companies Mexico site:google.com/maps',
  'manufacturing companies Mexico site:linkedin.com/in (Operations director)',
  'manufacturing companies Mexico (hiring OR careers OR vacancies)',
  'manufacturing companies Mexico (news OR opening OR expansion)',
  'manufacturing companies Mexico (team OR staff OR leadership) contact',
]
const tasks = searchMarketTasks(request)!
const asked = marketWordingQuestion(tasks, ['manufacturing companies'])!.asked
const recorded = { markets: [{ country: 'MX', translated: spanish, queries: [mexicoOnly] }, { country: 'BR', translated: portuguese, queries: [brazilOnly] }] }

test('#2257: a search names a market by its English or local name, wherever it stands, and a US state is not a country', () => {
  assert.deepEqual(namedCountries('manufacturing companies Mexico (hiring OR careers OR vacancies)', ['MX', 'BR']), ['MX'], 'a place inside the search, not only at its end')
  assert.deepEqual(namedCountries(mexicoOnly, ['MX', 'BR']), ['MX'])
  assert.deepEqual(namedCountries(brazilOnly, ['MX', 'BR']), ['BR'])
  assert.deepEqual(namedCountries(spanish, ['MX', 'BR']), ['MX', 'BR'])
  assert.deepEqual(namedCountries('Firmen in Österreich', ['DE', 'AT']), ['AT'])
  assert.deepEqual(namedCountries('manufacturing companies Albuquerque, New Mexico', ['MX', 'BR']), [])
})

test('#2257: the countries a request excludes, typed in the request or added on review, are read as the market tasks read them', () => {
  assert.deepEqual(excludedCountries('Companies in France and Germany excluding Canada', ['FR', 'DE']), ['CA'])
  const reviewed = researchBrief('Companies in France and Germany', { signals: [], exclude: ['Canada'] })
  assert.deepEqual(searchMarketTasks(reviewed)!.map(task => task.country), ['FR', 'DE'])
  assert.deepEqual(excludedCountries(reviewed, ['FR', 'DE']), ['CA'])
  assert.deepEqual(excludedCountries(request, ['MX', 'BR']), [])
})

test('#2257: one wording question carries the request verbatim and asks every market in its own language', () => {
  const question = marketWordingQuestion(tasks, ['manufacturing companies'])!
  assert.deepEqual(question.asked, [{ country: 'MX', name: 'Mexico', language: 'Spanish' }, { country: 'BR', name: 'Brazil', language: 'Portuguese' }])
  assert.ok(question.prompt.includes(`REQUEST: ${JSON.stringify(request)}`))
  assert.match(question.prompt, /keeping every exclusion, negation, condition/)
  const exclusion = 'Companies in France and Germany excluding Canada'
  const excluding = marketWordingQuestion(searchMarketTasks(exclusion)!, ['companies'])!
  assert.ok(excluding.prompt.includes(`REQUEST: ${JSON.stringify(exclusion)}`), 'the exclusion reaches the question in the seller\'s words')
  assert.deepEqual(excluding.asked.map(market => market.country), ['FR', 'DE'])
  const german = 'Firmen in Deutschland und Österreich'
  assert.ok(marketWordingQuestion(searchMarketTasks(german)!, ['Firmen'])!.prompt.includes(`REQUEST: ${JSON.stringify(german)}`))
})

test('#2257: the recorded wording answer is read; a search naming another market or an excluded country is dropped', () => {
  assert.deepEqual(readMarketWording(recorded, asked, []), new Map([
    ['MX', { translated: spanish, queries: [mexicoOnly] }],
    ['BR', { translated: portuguese, queries: [brazilOnly] }],
  ]))
  const copied = { markets: [{ country: 'MX', translated: spanish, queries: [spanish, mexicoOnly, spanish.replace('México o ', '')] }, { country: 'BR', translated: null, queries: [request, brazilOnly] }] }
  assert.deepEqual(readMarketWording(copied, asked, []), new Map([
    ['MX', { translated: spanish, queries: [mexicoOnly] }],
    ['BR', { translated: null, queries: [brazilOnly] }],
  ]), 'the translation, the request and a search for the other market are not that market\'s searches')
  // The search shape the planner's own lanes write for a place (expandBuyerQueries), here for the country the request excludes.
  const excluding = marketWordingQuestion(searchMarketTasks('Companies in France and Germany excluding Canada')!, ['companies'])!.asked
  const strayed = { markets: [{ country: 'FR', translated: null, queries: [] }, { country: 'DE', translated: null, queries: ['companies Canada (hiring OR careers OR vacancies)'] }] }
  assert.deepEqual(readMarketWording(strayed, excluding, ['CA'])!.get('DE')!.queries, [], 'an excluded country is never searched')
})

test('#2257: a search in a market\'s own language that names an excluded country or another market there is dropped, in a script without spaces too', () => {
  const korea = 'Manufacturers in Japan and South Korea excluding China'
  const markets = marketWordingQuestion(searchMarketTasks(korea)!, ['manufacturers'])!.asked
  // "Manufacturers hiring" written for each market in its own language, once naming that market, once China, once the other market.
  const answer = { markets: [
    { country: 'JP', translated: null, queries: ['日本 製造業 採用', '中国 製造業 採用', '韓国の製造業 採用'] },
    { country: 'KR', translated: null, queries: ['한국 제조업체 채용', '중국 제조업체 채용', '일본에서 제조업체 채용'] },
  ] }
  assert.deepEqual(readMarketWording(answer, markets, excludedCountries(korea, ['JP', 'KR'])), new Map([
    ['JP', { translated: null, queries: ['日本 製造業 採用'] }],
    ['KR', { translated: null, queries: ['한국 제조업체 채용'] }],
  ]))
})

test('#2257: a wording answer that breaks its contract is refused whole', () => {
  const [mx, br] = recorded.markets
  const broken: Record<string, unknown> = {
    'a market missing': { markets: [mx] },
    'a market added': { markets: [mx, br, { country: 'AR', translated: spanish, queries: [] }] },
    'markets reordered': { markets: [br, mx] },
    'a country code changed': { markets: [{ ...mx, country: 'mx' }, br] },
    'an empty translation': { markets: [{ ...mx, translated: ' ' }, br] },
    'a translation too long': { markets: [{ ...mx, translated: spanish.padEnd(MAX_TRANSLATION_CHARS + 1, '.') }, br] },
    'too many searches': { markets: [{ ...mx, queries: Array.from({ length: MAX_LOCAL_QUERIES + 1 }, (_, i) => `${mexicoOnly} ${2026 - i}`) }, br] },
    'a search too long': { markets: [{ ...mx, queries: [mexicoOnly.padEnd(MAX_LOCAL_QUERY_CHARS + 1, '.')] }, br] },
    'searches that are not a list': { markets: [{ ...mx, queries: mexicoOnly }, br] },
    'no markets': {},
    'a list': [mx, br],
  }
  for (const [why, answer] of Object.entries(broken)) assert.equal(readMarketWording(answer, asked, []), null, why)
})

test('#2257: without an answer, each market gets an equal share of the first round, named in its own place and asked in its own locale', () => {
  const plan = planMarketQueries(firstRound, tasks, null, 'unavailable', [])
  // The planner wrote one place into every search of its one buyer type: three of Mexico's searches are asked about Brazil instead.
  assert.deepEqual(plan.queries, [
    'manufacturing companies Mexico Operations director (email OR "staff directory" OR contact)',
    'manufacturing companies opening a country office in Brazil',
    'manufacturing companies Mexico',
    'manufacturing companies Brazil (team OR staff OR leadership) contact',
    'manufacturing companies Mexico (opening OR moving OR hiring OR anniversary OR event) (2026 OR 2025)',
    'manufacturing companies Brazil (news OR opening OR expansion)',
    'manufacturing companies Mexico site:google.com/maps',
    'manufacturing companies Brazil (hiring OR careers OR vacancies)',
    'manufacturing companies Mexico site:linkedin.com/in (Operations director)',
  ])
  assert.deepEqual([...plan.locales.values()], ['es-MX', 'pt-BR', 'es-MX', 'pt-BR', 'es-MX', 'pt-BR', 'es-MX', 'pt-BR', 'es-MX'])
  assert.deepEqual(plan.markets, [
    { country: 'MX', locale: 'es-MX', original: request, translated: null, wording: 'unavailable', queries: 5, local_queries: 0, answered: 0, rows: 0 },
    { country: 'BR', locale: 'pt-BR', original: request, translated: null, wording: 'unavailable', queries: 4, local_queries: 0, answered: 0, rows: 0 },
  ])
})

test('#2257: each market\'s own-language search leads its share, within the same number of searches', () => {
  const plan = planMarketQueries(firstRound, tasks, readMarketWording(recorded, asked, []), 'answered', [])
  assert.equal(plan.queries.length, firstRound.length)
  assert.deepEqual(plan.queries.slice(0, 4), [mexicoOnly, brazilOnly, firstRound[0], firstRound[1]])
  assert.equal(plan.locales.get(mexicoOnly), 'es-MX')
  assert.equal(plan.locales.get(brazilOnly), 'pt-BR')
  assert.deepEqual(plan.markets.map(m => [m.country, m.translated, m.wording, m.queries, m.local_queries]), [
    ['MX', spanish, 'translated', 5, 1],
    ['BR', portuguese, 'translated', 4, 1],
  ])
})

test('#2257: a search the planner wrote for an excluded country is not sent', () => {
  const exclusion = 'Companies in France and Germany excluding Canada'
  const plan = planMarketQueries(['companies France', 'companies Germany', 'companies Canada (hiring OR careers OR vacancies)'], searchMarketTasks(exclusion)!, null, 'failed', ['CA'])
  assert.deepEqual(plan.queries, ['companies France', 'companies Germany'])
  assert.deepEqual(plan.markets.map(m => [m.country, m.locale, m.wording]), [['FR', 'fr-FR', 'failed'], ['DE', 'de-DE', 'failed']])
})

test('#2257: a request in English and the same request in German ask the same markets and plan the same shares', () => {
  const english = searchMarketTasks('Companies in Germany and Austria')!, german = searchMarketTasks('Firmen in Deutschland und Österreich')!
  assert.deepEqual(marketWordingQuestion(german, ['companies'])!.asked, marketWordingQuestion(english, ['companies'])!.asked)
  // The first round planBuyers wrote for both requests from the same plan: every search named Germany.
  const round = [
    'companies Germany Managing director (email OR "staff directory" OR contact)',
    'companies Germany (opening OR moving OR hiring OR anniversary OR event) (2026 OR 2025)',
    'companies Germany',
    'companies Germany site:google.com/maps',
    'companies Germany site:linkedin.com/in (Managing director)',
    'companies Germany (hiring OR careers OR vacancies)',
    'companies Germany (news OR opening OR expansion)',
    'companies Germany (team OR staff OR leadership) contact',
  ]
  const a = planMarketQueries(round, english, null, 'unavailable', []), b = planMarketQueries(round, german, null, 'unavailable', [])
  assert.deepEqual(a.queries, [
    'companies Germany Managing director (email OR "staff directory" OR contact)',
    'companies Austria (team OR staff OR leadership) contact',
    'companies Germany (opening OR moving OR hiring OR anniversary OR event) (2026 OR 2025)',
    'companies Austria (news OR opening OR expansion)',
    'companies Germany',
    'companies Austria (hiring OR careers OR vacancies)',
    'companies Germany site:google.com/maps',
    'companies Austria site:linkedin.com/in (Managing director)',
  ])
  assert.deepEqual(b.queries, a.queries)
  assert.deepEqual([...b.locales], [...a.locales])
  assert.deepEqual(b.markets.map(m => ({ ...m, original: null })), a.markets.map(m => ({ ...m, original: null })))
  assert.deepEqual(b.markets.map(m => [m.country, m.locale, m.original, m.queries]), [['DE', 'de-DE', 'Firmen in Deutschland und Österreich', 4], ['AT', 'de-AT', 'Firmen in Deutschland und Österreich', 4]])
})

test('#2257: answered batches and their results are counted for the market they were asked for', () => {
  const board = JSON.parse(readFileSync(new URL('./fixtures/1201-alertmedia-greenhouse.json', import.meta.url), 'utf8')) as { list: { jobs: { absolute_url: string; title: string; location: { name: string } }[] } }
  const rows = board.list.jobs.filter(job => job.location.name === 'Mexico City, Mexico').map(job => ({ url: job.absolute_url, title: job.title, snippet: job.location.name }))
  const plan = planMarketQueries(firstRound, tasks, readMarketWording(recorded, asked, []), 'answered', [])
  plan.received({ [mexicoOnly]: rows, [firstRound[0]]: [] })
  plan.received({ [brazilOnly]: [] })
  plan.received({ 'a search this plan never sent': rows })
  assert.deepEqual(plan.markets.map(m => [m.country, m.answered, m.rows]), [['MX', 1, rows.length], ['BR', 1, 0]])
  assert.equal(rows.length, 4)
})
