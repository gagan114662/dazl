import test from 'node:test'
process.env.DAZL_BUYER_RESEARCH_AGENT='0'
import assert from 'node:assert/strict'
import {answerVenuesAside} from './helpers/venues-aside.ts'
answerVenuesAside()

process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const gatewayContract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1' }
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')

// Prod 2026-12-15, "Plumbing companies in Kraków, Poland": a US plumbing list was read as a page of buyers and dozens of US firms
// waited for research. The page puts every one of them in another country and never in Kraków, so none goes further.
const usList = { title: 'Plumbing Contractors Directory', url: 'https://list.fixture.test/plumbers', snippet: 'A & D Total Plumbing, Springfield, IL. A Better Plumber, LLC - Denver, CO. A-1 Haney Plumbing, Inc. (Houston, TX). AAA Sewer Service, Tampa, FL.' }
const krakow = { title: 'Hydraulik Kraków - Instal-Bud', url: 'https://instal-bud.fixture.test/', snippet: 'Instal-Bud, ul. Długa 5, 31-147 Kraków. Hydraulik Kraków, naprawy i instalacje.' }
// A page that names no place at all is not ruled out here: the later checks decide it.
const noPlace = { title: 'Wodmar Instalacje', url: 'https://wodmar.fixture.test/', snippet: 'Wodmar Instalacje: hydraulik, naprawy i instalacje wodne.' }

// Same country, another city or province: a region search and a metro's suburbs are never cut at this step (review, PR #2225).
const toronto = { title: 'Acme Plumbing Toronto', url: 'https://acme.fixture.test/', snippet: 'Acme Plumbing, Toronto, Ontario, Canada. Emergency plumbing and repairs.' }
const dartmouth = { title: 'Harbour Plumbing', url: 'https://harbour.fixture.test/', snippet: 'Harbour Plumbing, 12 Portland St, Dartmouth, NS B2Y 1H1. Plumbing repairs.' }
const sameCountry = [
  { company: 'Acme Plumbing', evidence_url: toronto.url, signal: 'Plumber in Toronto', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
  { company: 'Harbour Plumbing', evidence_url: dartmouth.url, signal: 'Plumber in Dartmouth', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
]

async function run(location: string, extra: { pages: typeof usList[]; candidates: object[] } = { pages: [], candidates: [] }) {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(gatewayContract)
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, [usList, krakow, noPlace, ...extra.pages]])))
    calls++
    return Response.json({ response: JSON.stringify(calls === 1
      ? { seller_category: 'web design', buyer_types: ['plumbing companies'], buyer_contacts: ['Owner'], location, search_queries: ['plumbing companies ' + location] }
      : { candidates: [
        { company: 'A Better Plumber, LLC', evidence_url: usList.url, signal: 'Plumbing contractor', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
        { company: 'A-1 Haney Plumbing, Inc.', evidence_url: usList.url, signal: 'Plumbing contractor', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
        { company: 'Instal-Bud', evidence_url: krakow.url, signal: 'Plumber in Kraków', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
        { company: 'Wodmar Instalacje', evidence_url: noPlace.url, signal: 'Plumber offering repairs', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
        ...extra.candidates,
      ] }) })
  }
  try {
    return await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'Plumbing companies in ' + location, offer: 'Web design' }, { readPage: async () => null, apiKey: 'fixture' }))
  } finally { globalThis.fetch = realFetch }
}

test('a candidate whose page puts it in another country never reaches research', async () => {
  const result = await run('Kraków, Poland')
  const names = result.leads.map(l => l.company).sort()
  assert.deepEqual(names, ['Instal-Bud', 'Wodmar Instalacje'])
})

test('a wide area is left to the wide-area rule, so the same US page is kept for a search that covers the United States', async () => {
  const result = await run('United States, United Kingdom, Canada and Europe')
  const names = result.leads.map(l => l.company)
  assert.ok(names.includes('A Better Plumber, LLC'), names.join(', '))
})

test('another city or province in the same country is kept: a region search and a metro suburb', async () => {
  for (const location of ['Ontario, Canada', 'Halifax, Nova Scotia, Canada']) {
    const result = await run(location, { pages: [toronto, dartmouth], candidates: sameCountry })
    const names = result.leads.map(l => l.company)
    assert.ok(!names.includes('A Better Plumber, LLC'), `${location}: ${names.join(', ')}`)
    for (const kept of ['Acme Plumbing', 'Harbour Plumbing']) assert.ok(names.includes(kept), `${location}: ${kept} missing from ${names.join(', ')}`)
  }
})

// Review, PR #2225: a directory that lists an unlocated company beside firms in another country cuts only the firms the page
// itself places elsewhere. Wodmar's own line names no place, so it goes on to research; the Denver firm on the same page does not.
test('on a mixed directory only the company the page places in another country is cut', async () => {
  const mixed = { title: 'Plumbers directory', url: 'https://mixed.fixture.test/plumbers', snippet: 'Kowalski Hydraulika: plumbing repairs. Rocky Pipes LLC - Denver, CO. Mountain Drain Co. (Boulder, CO).' }
  const result = await run('Kraków, Poland', { pages: [mixed], candidates: [
    { company: 'Kowalski Hydraulika', evidence_url: mixed.url, signal: 'Plumbing repairs', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
    { company: 'Rocky Pipes LLC', evidence_url: mixed.url, signal: 'Plumbing contractor', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
  ] })
  const names = result.leads.map(l => l.company)
  assert.ok(names.includes('Kowalski Hydraulika'), names.join(', '))
  assert.ok(!names.includes('Rocky Pipes LLC'), names.join(', '))
})

// Review, PR #2225: a list joined by ";", "|" or "•" in one sentence is read entry by entry, and only from the company's own name on.
test('a list joined by separators in one sentence binds each place to its own entry', async () => {
  for (const sep of ['; ', ' | ', ' • ']) {
    const joined = { title: 'Plumbers', url: 'https://joined.fixture.test/list', snippet: `Kowalski Hydraulika: plumbing repairs${sep}Rocky Pipes LLC - Denver, CO.` }
    const before = { title: 'Plumbers', url: 'https://before.fixture.test/list', snippet: 'Rocky Pipes LLC - Denver, CO, and Nowak Instalacje: repairs.' }
    const result = await run('Kraków, Poland', { pages: [joined, before], candidates: [
      { company: 'Kowalski Hydraulika', evidence_url: joined.url, signal: 'Plumbing repairs', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
      { company: 'Nowak Instalacje', evidence_url: before.url, signal: 'Plumbing repairs', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
      { company: 'Rocky Pipes LLC', evidence_url: joined.url, signal: 'Plumbing contractor', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
    ] })
    const names = result.leads.map(l => l.company)
    for (const kept of ['Kowalski Hydraulika', 'Nowak Instalacje']) assert.ok(names.includes(kept), `${JSON.stringify(sep)}: ${kept} missing from ${names.join(', ')}`)
    assert.ok(!names.includes('Rocky Pipes LLC'), `${JSON.stringify(sep)}: ${names.join(', ')}`)
  }
})

// Prod 2026-12-15, Kraków: one-country listings (HomeAdvisor, the UK company register) whose title and snippet name no place
// at all. The site that carries the listing places the company; a listing that names the place searched is kept.
const fit = (company: string, evidence_url: string) => ({ company, evidence_url, signal: 'Plumbing contractor', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' })
const homeAdvisor = { title: 'Roesly Plumbing & Contracting | HomeAdvisor', url: 'https://www.homeadvisor.com/rated.RoeslyPlumbing.147779274.html', snippet: 'Roesly Plumbing & Contracting. Plumbing repairs and drain cleaning. Read verified reviews.' }
const ukRegister = { title: 'A.M. NORRIS LIMITED overview', url: 'https://find-and-update.company-information.service.gov.uk/company/01238729', snippet: 'A.M. NORRIS LIMITED. Company status Active. Nature of business: plumbing, heat and air-conditioning installation.' }
const homeStars = { title: 'Bluenose Plumbing reviews | HomeStars', url: 'https://homestars.com/companies/1-bluenose-plumbing', snippet: 'Bluenose Plumbing. Plumbing repairs and renovations. 4.9 stars.' }
const bbbCanada = { title: 'Harbourside Drains | BBB', url: 'https://www.bbb.org/ca/ns/halifax/profile/plumber/harbourside-drains-1', snippet: 'Harbourside Drains. Plumber. BBB rating A+.' }
const servesKrakow = { title: 'Polonia Pipes | Thumbtack', url: 'https://www.thumbtack.com/pl/polonia-pipes', snippet: 'Polonia Pipes, plumbing contractor in Kraków, Poland. Repairs and installations.' }

test('a profile on a directory or register of another country never reaches research when it names no place', async () => {
  const result = await run('Kraków, Poland', { pages: [homeAdvisor, ukRegister, servesKrakow], candidates: [
    fit('Roesly Plumbing & Contracting', homeAdvisor.url), fit('A.M. NORRIS LIMITED', ukRegister.url), fit('Polonia Pipes', servesKrakow.url),
  ] })
  const names = result.leads.map(l => l.company)
  for (const cut of ['Roesly Plumbing & Contracting', 'A.M. NORRIS LIMITED']) assert.ok(!names.includes(cut), `${cut} kept: ${names.join(', ')}`)
  assert.ok(names.includes('Polonia Pipes'), `a listing that names Kraków is kept: ${names.join(', ')}`)
})

test('a province typed without its country still rules out another country\'s listings and keeps its own', async () => {
  const result = await run('Halifax, Nova Scotia', { pages: [homeAdvisor, homeStars, bbbCanada], candidates: [
    fit('Roesly Plumbing & Contracting', homeAdvisor.url), fit('Bluenose Plumbing', homeStars.url), fit('Harbourside Drains', bbbCanada.url),
  ] })
  const names = result.leads.map(l => l.company)
  assert.ok(!names.includes('Roesly Plumbing & Contracting'), names.join(', '))
  for (const kept of ['Bluenose Plumbing', 'Harbourside Drains']) assert.ok(names.includes(kept), `${kept} missing from ${names.join(', ')}`)
})

// Prod 2026-12-15, "bakeries in Porto, Portugal": US bakeries whose page names only their city went to research. A major city
// written as the company's place (its own title part, or right after its name) places it; a city named as a style or a story
// does not.
test('a company placed in a major city of another country never reaches research; a city used as a style is kept', async () => {
  const pages = [
    { title: 'Tatte Bakery & Cafe | Boston', url: 'https://tatte.fixture.test/', snippet: 'Tatte Bakery & Cafe. Pastries, coffee and brunch.' },
    { title: 'Levain Bakery', url: 'https://levain.fixture.test/', snippet: 'Levain Bakery, New York City. Famous six-ounce cookies.' },
    { title: "Porto's Bakery and Cafe | Los Angeles, Burbank", url: 'https://portos.fixture.test/', snippet: "Porto's Bakery and Cafe. Cuban bakery and cafe." },
    { title: 'Padaria Francesa | Pastries inspired by Paris', url: 'https://francesa.fixture.test/', snippet: 'Padaria Francesa: croissants and pain au chocolat.' },
    { title: 'Joe Slice | NYC-style pizza', url: 'https://joeslice.fixture.test/', snippet: 'Joe Slice serves NYC-style pizza by the slice.' },
    { title: 'Padaria Ribeiro', url: 'https://ribeiro.fixture.test/', snippet: 'Padaria Ribeiro, Porto. Pastelaria tradicional.' },
  ]
  const names = ['Tatte Bakery & Cafe', 'Levain Bakery', "Porto's Bakery and Cafe", 'Padaria Francesa', 'Joe Slice', 'Padaria Ribeiro']
  const result = await run('Porto, Portugal', { pages, candidates: names.map((n, i) => fit(n, pages[i].url)) })
  const kept = result.leads.map(l => l.company)
  for (const cut of names.slice(0, 3)) assert.ok(!kept.includes(cut), `${cut} kept: ${kept.join(', ')}`)
  for (const k of names.slice(3)) assert.ok(kept.includes(k), `${k} missing from ${kept.join(', ')}`)
})

test('a city of the country searched keeps the company', async () => {
  const page = { title: 'Flour Bakery | Boston', url: 'https://flour.fixture.test/', snippet: 'Flour Bakery + Cafe, Boston. Sticky buns.' }
  const result = await run('Cambridge, Massachusetts, United States', { pages: [page], candidates: [fit('Flour Bakery', page.url)] })
  assert.ok(result.leads.some(l => l.company === 'Flour Bakery'), result.leads.map(l => l.company).join(', '))
})
