import test from 'node:test'
import assert from 'node:assert/strict'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'

process.env.DAZL_BUYER_RESEARCH_AGENT = '1'
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.DAZL_GATEWAY_OUTAGE_WAIT_MS = '0' // this test counts every request to the gateway; waiting for a restart has its own (test/gateway-restart-2124.test.ts)
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
process.env.DAZL_SEARCH_PLAN_QUERIES = '3'
process.env.DAZL_SEARCH_QUERIES = '3'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }

// A launch check returned no company URLs. Its two categories both contained
// hiring clauses, and two searches also required a second role and an email.
async function run(buyerTypes: string[], hitQuery: string, event = 'Anytown software businesses "hiring SDRs"', pageText = '', query = 'Software companies hiring SDRs in Anytown',
  plan: { country?: string; location?: string; earlier?: string[]; local?: string[]; kind?: string; reviewed?: {signals:string[]; exclude:string[]};
    rows?: {title:string; url:string; snippet:string}[] } = {}) {
  const searches: string[] = [], prompts: string[] = [], stats: unknown[] = []
  let complete: Record<string, unknown> = {}
  const original = globalThis.fetch, info = console.info
  console.info = (line: unknown) => {
    const value = JSON.parse(String(line))
    if (value.type === 'buyer_search_sources') stats.push(value)
    if (value.type === 'buyer_discovery_complete') complete = value
  }
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(contract)
    if (u.hostname === 'search.fixture.test' && init?.method !== 'POST') return new Response('')
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') {
      searches.push(...body.queries)
      return Response.json(Object.fromEntries(body.queries.map((q:string) => [q, q === hitQuery ? plan.rows ?? [
        { title: 'Fixture listings', url: 'https://index.fixture.test/companies', snippet: 'Named local businesses' },
        { title: 'Unsafe link', url: 'javascript:alert(0)', snippet: 'Never a source' },
      ] : []])))
    }
    assert.equal(u.hostname, 'hermes.fixture.test')
    if (body.response_kind === 'buyer_venues') return Response.json({ text: '{"venues":[]}' })
    if (body.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({
      seller_category: 'training provider', buyer_kind: plan.kind, buyer_types: buyerTypes, buyer_contacts: ['VP of Sales', 'Chief Revenue Officer'],
      location: plan.location ?? 'Anytown', search_queries: [...(plan.earlier ?? []), event, 'Anytown sales training providers'], local_queries: plan.local,
    }) })
    assert.equal(body.response_kind, 'buyer_candidates')
    prompts.push(body.prompt)
    return Response.json({ text: '{"candidates":[]}' })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery(
      { query, offer: 'Sales training', reviewed: plan.reviewed, market: plan.country ? { country: plan.country } : undefined },
      { apiKey: 'fixture', readPage: async url => pageText ? { url, title: 'Fixture listings', text: pageText, page_age: null } : null },
    ))
    assert.equal(result.stop, 'end_turn', result.note ?? '')
    assert.deepEqual(result.leads, [], 'a list of employers is only a source for classification')
    return { searches, prompts, stats, complete }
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

test('#2249 #2257 two vacancy titles survive a single local batch even without English event keywords', async () => {
  const brief = 'E-commerce brands in Berlin hiring a head of marketing or head of growth. Skip: agencies hiring a designer'
  const local = 'Berliner Online-Shops suchen Head of Marketing'
  const event = 'Berlin e-commerce "Head of Growth" Germany'
  const { searches, prompts } = await run(['E-commerce brands hiring a head of marketing'], event, event, '', brief, {
    country: 'DE', location: 'Berlin', local: ['Berliner Agenturen suchen Designer', 'Berliner Online-Shops', local],
    earlier: ['Berlin retail expansion', 'Berlin stores -"Head of Growth"', 'Berlin designer', 'Berlin retail careers "Head of Marketing"'],
  })
  assert.equal(searches.length, 3)
  assert.equal(searches[0], local)
  assert.ok(searches.includes(event))
  assert.ok(searches.some(q => q.includes('staff directory')))
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].includes(brief), 'ranking leaves the brief and exclusions intact for verification')
})

test('#2249 a reviewed vacancy replaces a generic query without adding searches or promoting exclusions', async () => {
  const brief = 'Studios in Anytown. Signs to look for: Hiring an office manager, not hiring a receptionist. Skip: agencies hiring a designer'
  const event = 'Anytown studios "office manager"'
  const earlier = ['Anytown studios receptionist', 'Anytown studios designer', 'Anytown studios "office manager" contact']
  const plan = process.env.DAZL_SEARCH_PLAN_QUERIES, queries = process.env.DAZL_SEARCH_QUERIES
  try {
    process.env.DAZL_SEARCH_PLAN_QUERIES = '40'
    process.env.DAZL_SEARCH_QUERIES = '90'
    const { searches } = await run(['Studios'], event, event, '', brief, { earlier })
    assert.ok(searches.slice(0, 3).includes(event))
    assert.ok(!earlier.some(q => searches.includes(q)))
    assert.equal(searches.length, 13, 'three planned queries plus the eleven searches of its one kind of buyer, one of which the plan asked already')
  } finally {
    process.env.DAZL_SEARCH_PLAN_QUERIES = plan
    process.env.DAZL_SEARCH_QUERIES = queries
  }
})

test('#2249 prefer the other local vacancy when the English careers query covers just one title', async () => {
  const brief = 'E-commerce brands in Berlin hiring a head of marketing or head of growth'
  const local = 'E-Commerce-Marken Berlin suchen Head of Growth'
  const event = 'Berlin e-commerce brands hiring Head of Marketing careers Germany'
  const { searches } = await run(['E-commerce brands'], event, event, '', brief, {
    country: 'DE', location: 'Berlin', local: ['E-Commerce-Unternehmen Berlin neue Leitung Marketing', 'Berliner Online-Shops suchen Head of Marketing', local],
    earlier: ['Berlin retail "Head of Marketing"'],
  })
  assert.equal(searches.length, 3)
  assert.equal(searches[0], local)
  assert.ok(searches.includes(event), 'preserve the careers query over a bare title for the same role')
})

test('#2249 a page header cannot displace the original search context or turn it into proof', async () => {
  const { prompts } = await run(['Studios'], 'Studios Anytown', undefined, 'Accept cookies to continue')
  assert.equal(prompts.length, 1)
  const entries = JSON.parse(prompts[0].split('EVIDENCE: ')[1])
  assert.equal(entries[0].snippet, 'Accept cookies to continue')
  assert.equal(entries[0].search_snippet, 'Named local businesses')
  assert.match(prompts[0], /search_snippet is an indexed clue only/)
})

test('#2249 a deep vacancy and its employer survive a busy directory within the source byte limit', async () => {
  const row = 'Atelier Beispiel sucht Head of Growth (m/w/d) für unser Büro in Berlin. 2026-12-01. Kontakt: Alex Beispiel, alex@atelier.example.'
  const navigation = 'Navigation '.repeat(113) + 'Seite ' + 'Übersicht der Stellenangebote. '.repeat(40)
  const listings = 'Office Manager, unrelated listing. '.repeat(100)
  const text = navigation + listings + row + ' Weitere Stellenangebote. '.repeat(80)
  const event = 'Berlin studios "Head of Growth" Germany'
  const previous = process.env.DAZL_SEARCH_PAGE_CHARS
  try {
    process.env.DAZL_SEARCH_PAGE_CHARS = '2500'
    const { prompts, complete } = await run(['Studios'], event, event, text,
      'Studios in Berlin hiring a Head of Growth. Skip: firms hiring an office manager', { location: 'Berlin', country: 'DE' })
    const [entry] = JSON.parse(prompts[0].split('EVIDENCE: ')[1])
    assert.ok(entry.snippet.includes(row), 'the company and title must remain together in the fetched text')
    for (const part of entry.snippet.split('\n[separate source excerpt]\n')) assert.ok(text.includes(part), 'each passage remains literal')
    assert.ok(entry.snippet.startsWith(navigation.slice(0, 100)))
    assert.ok(Buffer.byteLength(entry.snippet) <= 2500)
    assert.equal(entry.search_snippet, 'Named local businesses')
    for (const key of ['readable_pages', 'clipped_pages', 'role_pages', 'role_excerpts']) assert.equal(complete[key], 1, key)
    for (const key of ['proposed', 'off_list', 'unreadable']) assert.equal(complete[key], 0, key)
    assert.doesNotMatch(JSON.stringify(complete), /Atelier|Berlin|Alex|@|Head of Growth/i)
  } finally {
    if (previous === undefined) delete process.env.DAZL_SEARCH_PAGE_CHARS
    else process.env.DAZL_SEARCH_PAGE_CHARS = previous
  }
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

async function incompletePlan(query: string, repair: Record<string, unknown>, offer = 'Sales training') {
  const original = globalThis.fetch
  const plans: string[] = [], searches: string[] = [], classifications: string[] = []
  let venues = 0
  const skip = ['agences de prospection', 'consultants indépendants']
  const criteria = '\nREVIEWED SIGNAL: public announcement within 90 days'
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(contract)
    if (u.hostname === 'search.fixture.test' && !init?.body) return new Response('')
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') {
      searches.push(...body.queries)
      return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, [
        { title: 'Industry news', url: 'https://index.fixture.test/news', snippet: 'A listing without company proof.' },
      ]])))
    }
    assert.equal(u.hostname, 'hermes.fixture.test')
    if (body.response_kind === 'buyer_venues') { venues++; return Response.json({ text: '{"venues":[]}' }) }
    if (body.response_kind === 'buyer_company_plan') {
      plans.push(body.prompt)
      const first = { seller_category: offer, buyer_types: [], buyer_contacts: [], search_queries: [query] }
      return Response.json({ text: JSON.stringify(plans.length === 1 ? first : repair) })
    }
    assert.equal(body.response_kind, 'buyer_candidates')
    classifications.push(body.prompt)
    return Response.json({ text: '{"candidates":[]}' })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery(
      { query, offer, skip, criteria }, { apiKey: 'fixture', readPage: async () => null },
    ))
    assert.equal(venues, 1)
    assert.deepEqual(result.leads, [])
    return { result, plans, searches, classifications, criteria, skip }
  } finally { globalThis.fetch = original }
}

test('#2249 an incomplete plan for people acting for businesses gets one correction with the original audience and exclusions', async () => {
  for (const query of [
    'New heads of sales at small software companies who started in the last 90 days',
    'Founders posting that they are hiring their first marketer',
    'People engaging with public posts about call coaching',
    'Personnes qui commentent des publications sur la vente, sauf les agences et les consultants',
  ]) {
    const activity = 'annonce publique "prise de poste"'
    const { result, plans, searches, classifications, criteria, skip } = await incompletePlan(query, {
      seller_category: 'Sales training', buyer_types: ['Software companies'], buyer_contacts: [], search_queries: [query, activity],
    })
    assert.equal(result.stop, 'end_turn', result.note ?? '')
    assert.equal(plans.length, 2)
    assert.equal(result.requests, 4, 'one venue, two plan calls and one classification')
    assert.ok(plans[1].includes(query) && plans[1].includes(criteria) && plans[1].includes('Sales training'))
    assert.ok(searches.includes(activity), 'the recovered activity is searched within the original limit')
    assert.ok(searches.length <= 3 && !searches.includes(query))
    assert.equal(classifications.length, 1)
    assert.ok(classifications[0].includes(query))
    for (const exclusion of skip) assert.ok(plans[1].includes(exclusion) && classifications[0].includes(exclusion))
  }
})

test('#2249 an unresolved correction or missing seller offer never becomes a generic company search', async () => {
  const query = 'People who posted a request for recommendations'
  for (const offer of ['Training', '']) {
    const { result, plans, searches } = await incompletePlan(query, { seller_category: offer, buyer_types: ['Studios'], search_queries: [query] }, offer)
    assert.equal(result.failure?.message, 'buyer_intent_unresolved')
    assert.equal(plans.length, offer ? 2 : 1)
    assert.equal(result.requests, plans.length + 1)
    assert.deepEqual(searches, [])
  }
})

test('#2249 a planning refusal, lost venue charge, denied access or cancellation cannot trigger a corrective call', async () => {
  const original = globalThis.fetch
  try {
    for (const cause of ['refusal', 'uncertain', 'denied', 'cancelled', 'market']) {
      const controller = new AbortController(), calls: string[] = []
      globalThis.fetch = async (input, init) => {
        if (new URL(String(input)).pathname === '/health') return Response.json(contract)
        const body = JSON.parse(String(init?.body))
        calls.push(body.response_kind)
        if (body.response_kind === 'buyer_venues') {
          await new Promise<void>(resolve => setImmediate(resolve))
          if (cause === 'uncertain') throw new TypeError('lost response')
          if (cause === 'denied') return new Response(null, { status: 403 })
          if (cause === 'cancelled') controller.abort()
          return Response.json({ text: '{"venues":[]}' })
        }
        return Response.json({ text: JSON.stringify(cause === 'refusal' ? { refusal: 'declined' }
          : { buyer_types: [], search_queries: [], location: cause === 'market' ? 'France' : '' }) })
      }
      const result = await runWithoutAccountSpend('test', () => runHermesDiscovery(
        { query: 'Teams announcing new partnerships', offer: 'Reporting software', market: { country: 'CA' } },
        { apiKey: 'fixture', signal: controller.signal },
      ))
      assert.equal(result.stop, 'error', cause)
      assert.deepEqual(calls.sort(), ['buyer_company_plan', 'buyer_venues'], cause)
      if (cause === 'uncertain') assert.equal(result.failure?.message, 'accounting_uncertain')
      if (cause === 'market') assert.equal(result.failure?.message, 'buyer_market_mismatch')
    }
  } finally { globalThis.fetch = original }
})

for (const cause of ['plan-envelope', 'venue-envelope', 'venue-refusal', 'correction-refused', 'excluded-market'] as const) {
  test(`#2249 #2257 an incomplete plan must stop at ${cause}`, async () => {
    const original = globalThis.fetch
    let plans = 0, venues = 0, searches = 0
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/health') return Response.json(contract)
      if (url.hostname === 'search.fixture.test') {
        searches++
        return Response.json({})
      }
      const { response_kind } = JSON.parse(String(init?.body))
      if (response_kind === 'buyer_venues') {
        venues++
        return Response.json({ stop_reason: cause === 'venue-envelope' ? 'refusal' : 'end_turn',
          response: JSON.stringify(cause === 'venue-refusal' ? { refusal: 'declined' } : { venues: [] }) })
      }
      assert.equal(response_kind, 'buyer_company_plan')
      if (++plans === 1) return Response.json({ stop_reason: cause === 'plan-envelope' ? 'refusal' : 'end_turn',
        response: JSON.stringify({ seller_category: 'Sales training', buyer_types: [], search_queries: [] }) })
      if (cause === 'correction-refused') return Response.json({ error: 'invalid_completion' }, { status: 400 })
      return Response.json({ response: JSON.stringify({ seller_category: 'Sales training', buyer_types: ['Éditeurs'],
        location: 'Berlin, Allemagne', search_queries: ['annonce publique "prise de poste"'] }) })
    }
    try {
      const result = await runWithoutAccountSpend('test', () => runHermesDiscovery(
        { query: 'Éditeurs au Canada, sauf en Allemagne', market: { country: 'CA' }, offer: 'Sales training' },
        { apiKey: 'fixture', readPage: async () => null },
      ))
      assert.equal(venues, 1)
      assert.equal(plans, cause === 'correction-refused' || cause === 'excluded-market' ? 2 : 1)
      assert.equal(searches, 0)
      assert.equal(result.stop, 'error')
      if (cause === 'excluded-market') assert.equal(result.failure?.message, 'buyer_market_mismatch')
    } finally { globalThis.fetch = original }
  })
}

test('#2257 a native-language vacancy survives a crowded page and exclusions stay out of retrieval', async () => {
  const brief = 'E-Commerce-Marken in Berlin, die eine Leitung für Marketing oder eine Leitung für Wachstum suchen. Skip: Firmen, die eine Leitung für Logistik suchen'
  const local = 'Berlin Jobs "Leitung Wachstum"'
  const event = 'Berlin "Leitung für Marketing" Germany'
  const row = 'Beispiel GmbH sucht eine Leitung für Wachstum in Berlin.'
  const text = 'Andere Anzeigen. '.repeat(330) + row + ' Andere Anzeigen.'.repeat(330)
  const { searches, prompts, complete } = await run(['E-Commerce'], event, event, text, brief, {
    country: 'DE', location: 'Berlin', local: ['Berlin Jobs Leitung für Logistik', local], earlier: ['Berlin companies hiring'],
  })
  assert.equal(searches.length, 3)
  assert.equal(searches[0], local)
  assert.ok(searches.includes(event))
  assert.equal(complete.role_pages, 1)
  assert.equal(complete.role_excerpts, 1)
  const [entry] = JSON.parse(prompts[0].split('EVIDENCE: ')[1])
  assert.ok(entry.snippet.includes(row))
  assert.ok(prompts[0].includes(brief))
})

test('#2257 use positive quoted phrases only for retrieval, without translating or dropping accents', async () => {
  const { vacancyHints } = await import('../lib/search/vacancy-hints.ts')
  for (const [query, term] of [
    ['Les entreprises qui recrutent une responsable qualité', 'responsable qualité'],
    ['Contratamos una directora de operaciones', 'directora de operaciones'],
    ['Studios. Signs to look for: Wir suchen eine Leitung für Finanzen', 'Leitung für Finanzen'],
  ]) {
    const hints = vacancyHints(query)
    assert.equal(hints.match('Careers "' + term + '"'), term)
    assert.equal(hints.match('Careers -"' + term + '"'), undefined)
    assert.equal(hints.match('Careers "' + term + 'x"'), undefined)
  }
  for (const clause of [
    'die keine Leitung für Wachstum suchen', 'No contratamos una directora de operaciones',
    'Nous ne recrutons pas de responsable qualité', 'Wir suchen keine Leitung für Marketing',
  ]) assert.deepEqual(vacancyHints(clause).patterns, [])
})

test('a current role lookup keeps employer appointment evidence ahead of redundant profile queries', async () => {
  const brief = 'New operations directors at Anytown studios who started during the past quarter'
  const event = 'Anytown studios "operations director" (appointed OR promoted OR joined) -vacancies'
  const earlier = [
    'site:linkedin.com/in "operations director" Anytown joined',
    'Anytown "operations director" -"recently appointed"',
    'Anytown studios appointed a new finance manager',
    'Anytown operations director directory',
  ]
  const { searches, prompts } = await run(['studios'], event, event, '', brief, { earlier })
  assert.equal(searches.length, 3)
  assert.ok(searches[0].includes('site:linkedin.com/in'))
  assert.ok(searches.includes(event))
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].includes(brief))
})

test('a transition mentioned only as an exclusion cannot promote a new leadership search', async () => {
  const event = 'Anytown studios "operations director" (appointed OR joined)'
  const earlier = ['Anytown studio owners directory', 'Anytown operations directors about our team']
  const { searches } = await run(['studios'], event, event, '',
    'Operations directors at Anytown studios. Skip: directors who recently started', {earlier})
  assert.ok(!searches.includes(event))
  assert.equal(searches.length,3)
})

test('a translated appointment search preserves the original words and exclusions', async () => {
  const {appointmentQuery} = await import('../lib/search/people-first.ts')
  const planned = 'Studios "Operations Director" nommé -stagiaire'
  assert.equal(appointmentQuery('Operations directors who joined recently', [
    'site:linkedin.com/in director operations joined',
    'Studios "Operations Director" -"nommé"',
    'Studios "Operations Director" renommée',
    planned,
  ]), planned)
})

test('a short local audience with a separate offer gets the exact business lookup and a second planned local source', async () => {
  const query = 'studios in Anytown'
  const listing = 'Anytown studio members'
  const { searches, prompts } = await run(['studios'], query, listing, '', query, {
    kind: 'organisations', location: 'Anytown, Province', earlier: [query],
  })
  assert.equal(searches.length, 3)
  assert.deepEqual(searches.slice(0, 2), [query, listing])
  assert.ok(searches[2].includes('staff directory'))
  assert.equal(prompts.length, 1, 'the directory goes through classification')
  assert.ok(prompts[0].includes(query))
})

test('a local audience needs agreement on the buying organisation and place before reusing the request', async () => {
  const query = 'studios in Anytown'
  for (const [type, location] of [['suppliers', 'Anytown'], ['studios', 'Anytown Heights']]) {
    const { searches } = await run([type], '', undefined, '', query, { kind: 'organisations', location, earlier: [query] })
    assert.ok(!searches.includes(query))
  }
})

test('a local company search reads distinct sites before repeated pages and profiles without spending extra queries', async () => {
  const query = 'studios in Anytown'
  const profile = { title: 'Owner', url: 'https://ca.linkedin.com/in/someone', snippet: 'Owner in Anytown' }
  const same = Array.from({ length: 6 }, (_, i) => ({
    title: 'Studio A', url: 'https://a.example/page-' + i, snippet: 'Anytown, phone +1 202 555 0101',
  }))
  const other = { title: 'Studio B in Anytown', url: 'https://b.example/', snippet: 'Our team' }
  const distant = { title: 'Elsewhere', url: 'https://c.example/', snippet: 'Owner, phone +1 202 555 0102' }
  const rows = [profile, distant, ...same, other]
  const before = process.env.DAZL_SEARCH_QUERIES
  try {
    process.env.DAZL_SEARCH_QUERIES = '90'
    const { searches, prompts } = await run(['design businesses'], 'design businesses Anytown', 'Anytown studios', '', query,
      { kind: 'organisations', rows })
    // the plan's three queries and its one kind's eleven lanes, less the plain lane the plan asked already; the local contact search
    // is added and the list is cut back to that length
    assert.equal(searches.length, 13)
    assert.ok(!searches.includes(query), 'paraphrased categories cannot release the original brief')
    assert.ok(searches.slice(0, 6).some(q => q.includes('design businesses Anytown') && q.includes('phone')))
    const sources = prompts.flatMap(prompt => JSON.parse(prompt.split('EVIDENCE: ')[1]).map((r:{url:string}) => r.url))
    assert.deepEqual(sources.slice(0,2), [same[0].url, other.url])
    assert.deepEqual(sources.sort(), rows.map(r=>r.url).sort(), 'all other evidence stays in the queue')
    for (const location of ['Ontario', 'Canada']) {
      const regional = await run(['design businesses'], '', 'Studios listed in ' + location, '', 'studios in ' + location,
        { kind:'organisations', location })
      assert.ok(regional.searches.every(q => !q.includes('phone')), 'regions keep the wider search')
    }
  } finally { process.env.DAZL_SEARCH_QUERIES = before }
})

test('a first search keeps its country and reviewed filters when the category and town are searched literally', async () => {
  const query = 'studios in Anytown'
  const event = 'Anytown studios expansion Canada'
  const { searches, prompts } = await run(['studios'], query+' Canada', event, '', query, {
    kind: 'organisations', country: 'CA', reviewed: {signals:['expansion'], exclude:['franchises']},
  })
  assert.equal(searches.length, 3)
  assert.equal(searches[0], query+' Canada')
  assert.ok(searches.includes(event))
  assert.ok(searches.every(q => !q.includes('franchises')))
  assert.ok(prompts[0].includes('Skip: franchises'))
})
