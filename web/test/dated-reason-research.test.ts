// The research agent's last task for a company it keeps: find the most recent public dated item about that organisation, through
// its own read and search tools, within named bounds. The lead is published with its contact first; the reason is added after, and
// only what the code check keeps (lib/search/dated-reason.ts). Model and network are fakes here.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
import { MAX_QUERIES, MAX_REASON_READS, MAX_REASON_SEARCHES, MAX_REASON_TURNS, researchBuyer, type ResearchDeps } from '../lib/search/buyer-research-agent.ts'

const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
const TEAM = 'https://buyer.example/team', NEWS = 'https://buyer.example/news/', ITEM = 'https://buyer.example/news/a-new-floor-opens/', PRESS = 'https://dailyledger.example/business/two-firms-expand'
const proofQuote = 'Buyer Offices operates an Oakville office for forty staff.'
const itemQuote = 'Buyer Offices has opened a new floor for its growing support team.'
const teamPage: SeenPage = { url: TEAM, title: 'Buyer Offices team', page_age: null, text: 'Buyer Offices. Dana Ruiz, Office Manager. dana.ruiz@buyer.example. ' + proofQuote, navigation_links: [NEWS, 'https://buyer.example/contact'] }
const newsPage: SeenPage = { url: NEWS, title: 'News | Buyer Offices', page_age: null, text: 'News A new floor opens for the team Read more', item_links: [{ url: ITEM, text: 'A new floor opens for the team' }] }
const itemPage = (d: string | null): SeenPage => ({ url: ITEM, title: 'A new floor opens | Buyer Offices', page_age: null, text: 'A new floor opens ' + itemQuote + ' Share this post.', published: d, structured: d ? [JSON.stringify({ '@type': 'BlogPosting', headline: 'A new floor opens', datePublished: d + 'T08:00:00Z', mainEntityOfPage: { '@id': ITEM } })] : [] })
const pressPage: SeenPage = { url: PRESS, title: 'Two firms expand - Daily Ledger', page_age: null, text: `Daily Ledger. Rival Towers signed a lease for a second site on ${day(9)}, its owner said. Elsewhere, Buyer Offices was mentioned in passing.` }
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: proofQuote, why: proofQuote, evidence_url: TEAM, proof: 'listed', confidence: 'medium' } as CheckedLead
const record = { company: 'Buyer Offices', domain: 'buyer.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: TEAM, email: 'dana.ruiz@buyer.example', email_source_url: TEAM, evidence_url: TEAM, evidence_quote: proofQuote, signal: proofQuote, why: proofQuote, competitive_relation: 'end_buyer', status: 'complete' }
const found = (over: Record<string, unknown> = {}) => ({ action: 'finish', record: { signal: 'Opened a new floor for its support team.', evidence_quote: itemQuote, evidence_url: ITEM, signal_date: day(12), ...over } })
const NOTHING = { action: 'finish', record: { signal: null, evidence_quote: null, evidence_url: null, signal_date: null } }

function run(reasonSteps: ((prompt: string, turn: number) => unknown) | null, opts: { item?: SeenPage; main?: Record<string, unknown>; deps?: Partial<ResearchDeps>; pages?: Record<string, SeenPage> } = {}) {
  const published: CheckedLead[] = [], prompts: string[] = [], searched: string[][] = [], reads: string[] = [], failed: assert.AssertionError[] = []
  const pages = new Map([[TEAM, teamPage], [NEWS, newsPage], [ITEM, opts.item ?? itemPage(day(12))], [PRESS, pressPage], ...Object.entries(opts.pages ?? {})])
  let main = 0
  const result = researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async q => { searched.push(q); return [{ url: PRESS, title: 'Two firms expand - Daily Ledger', search_title: 'Two firms expand - Daily Ledger', search_snippet: 'Buyer Offices was mentioned', text: null, page_age: null }] },
    read: async u => { reads.push(u); return pages.get(u) ?? null }, mx: async () => true,
    ask: async () => { main++; return main === 1 ? { action: 'read', url: TEAM } : { action: 'finish', record: { ...record, ...opts.main } } },
    // The research swallows a failure of this task so the lead is never lost; an assertion made inside the scripted model must
    // still fail the test, so it is kept and thrown when the research ends.
    ...(reasonSteps ? { reasonAsk: async (prompt: string) => { prompts.push(prompt); try { return reasonSteps(prompt, prompts.length) } catch (e) { if (e instanceof assert.AssertionError) failed.push(e); throw e } } } : {}),
    publish: lead => { published.push(lead) }, ...opts.deps,
  }).then(lead => { if (failed.length) throw failed[0]; return lead })
  return { result, published, prompts, searched, reads, mainTurns: () => main }
}

test('a kept company is published with its contact first, then with the dated item its own website shows; the day is the page\'s, not the model\'s', async () => {
  const r = run((prompt, turn) => {
    if (turn === 1) return { action: 'read', url: NEWS }
    if (turn === 2) { assert.ok(prompt.includes(ITEM), 'the list page\'s item links are given to the agent'); return { action: 'read', url: ITEM } }
    assert.ok(prompt.includes(`"page_date":"${day(12)}"`), 'the day the page declares is shown beside it')
    return found({ signal_date: day(3) })
  })
  const lead = await r.result
  assert.deepEqual(lead.dated_reason, { text: 'Opened a new floor for its support team.', quote: itemQuote, source_url: ITEM, date: day(12), proof: 'page_structured', note: 'the page\'s own typed BlogPosting.datePublished states the day' })
  assert.equal(r.published.length, 2)
  assert.deepEqual([r.published[0].email, r.published[0].dated_reason], ['dana.ruiz@buyer.example', undefined])
  assert.deepEqual([r.published[1].email, r.published[1].person, r.published[1].evidence_url, r.published[1].dated_reason?.date], ['dana.ruiz@buyer.example', 'Dana Ruiz', TEAM, day(12)])
  assert.equal(r.prompts.length, 3)
  const first = r.prompts[0]
  assert.match(first, /announced, posted, published, advertised or was reported doing/)
  assert.match(first, /Only finish with an item that bears on what the SELLER offers/)
  assert.doesNotMatch(first, /when none bears/i, 'an unrelated item is not a reason to contact this buyer about this offer')
  assert.ok(first.includes('"offer":"Office bakery catering"') && first.includes('"company":"Buyer Offices"') && first.includes('"website":"buyer.example"'))
  assert.ok(first.includes(`TODAY: ${day(0)}`) && first.includes('WINDOW_DAYS: 90') && first.includes(`SEARCHES LEFT: ${MAX_REASON_SEARCHES}`) && first.includes(`TURNS LEFT: ${MAX_REASON_TURNS}`))
  assert.ok(first.includes(NEWS) && !first.includes('https://buyer.example/contact'), 'the website\'s publishing pages are offered; its contact pages are not')
  assert.deepEqual(r.searched, [], 'no search is spent when the website has the item')
})

test('a website\'s menu is not offered as items: a link printed on two of its pages is its navigation, a link on one page is that page\'s own', async () => {
  const menu = [{ url: 'https://buyer.example/services/meeting-rooms', text: 'Meeting rooms for hire' }, { url: 'https://buyer.example/services/virtual-office', text: 'Virtual office plans' }]
  const r = run((prompt, turn) => {
    if (turn === 1) { assert.ok(prompt.includes(menu[0].url), 'with one page read, nothing tells its menu from its items'); return { action: 'read', url: NEWS } }
    const lastResult = prompt.split('\nLAST RESULT: ')[1], links = prompt.split('\nOWN WEBSITE LINKS: ')[1].split('\nSOURCES: ')[0]
    assert.ok(lastResult.includes(ITEM) && !lastResult.includes(menu[0].url) && !lastResult.includes(menu[1].url), 'the page just read offers its own items only')
    assert.ok(links.includes(ITEM) && !links.includes(menu[0].url), 'and so does the list of the website\'s links')
    return NOTHING
  }, { pages: { [TEAM]: { ...teamPage, item_links: menu }, [NEWS]: { ...newsPage, item_links: [...menu, ...newsPage.item_links!] } } })
  await r.result
  assert.equal(r.prompts.length, 2)
})

test('the extra work is bounded: at most MAX_REASON_SEARCHES searches of MAX_QUERIES queries, MAX_REASON_READS new pages and MAX_REASON_TURNS turns', async () => {
  const s = run(() => ({ action: 'search', queries: ['"Buyer Offices" news', '"Buyer Offices" hiring', 'a third query'] }))
  const lead = await s.result
  assert.equal(s.searched.length, MAX_REASON_SEARCHES)
  assert.ok(s.searched.every(q => q.length <= MAX_QUERIES))
  assert.ok(s.prompts.length <= MAX_REASON_TURNS)
  assert.match(s.prompts[1], /search_results/)
  assert.match(s.prompts[2], /No searches are left/)
  assert.match(s.prompts.at(-1)!, /FINISH NOW/)
  assert.deepEqual([lead.dated_reason, lead.email, s.published.length], [undefined, 'dana.ruiz@buyer.example', 1])
  let n = 0
  const p = run(() => ({ action: 'read', url: `https://buyer.example/news/page-${++n}` }))
  await p.result
  assert.equal(p.reads.filter(u => u.includes('/news/page-')).length, MAX_REASON_READS)
  assert.ok(p.prompts.length <= MAX_REASON_TURNS)
  assert.equal(MAX_REASON_SEARCHES, 1)
})

test('a refused reason says why, so the next turn can repair it', async () => {
  const r = run((prompt, turn) => {
    if (turn === 1) return { action: 'read', url: ITEM }
    if (turn === 2) return found({ evidence_quote: 'Buyer Offices has opened a rooftop garden for all of its staff.' })
    assert.match(prompt, /Not accepted: the quote is not on the page as written/)
    return found()
  })
  assert.equal((await r.result).dated_reason?.date, day(12))
  assert.equal(r.prompts.length, 3)
})

test('a page that was never read is opened by the check, not taken on trust; an address that cannot be read stores nothing', async () => {
  const r = run(() => found())
  assert.equal((await r.result).dated_reason?.date, day(12))
  assert.ok(r.reads.includes(ITEM))
  const gone = run((_, turn) => turn === 1 ? found({ evidence_url: 'https://buyer.example/news/not-there' }) : NOTHING)
  assert.equal((await gone.result).dated_reason, undefined)
  assert.equal(gone.published.length, 1)
})

test('an item whose day the page does not establish is kept without a date, however sure the model is', async () => {
  const r = run((prompt, turn) => { if (turn === 2) assert.match(prompt, /its day is not established from the page/); return found() }, { item: itemPage(null) })
  const lead = await r.result
  assert.deepEqual(lead.dated_reason, { text: 'Opened a new floor for its support team.', quote: itemQuote, source_url: ITEM, date: null, proof: null, note: null })
  assert.equal(r.prompts.length, 2, 'the same answer twice ends it')
  assert.equal(r.published.length, 2)
})

test('an item older than the window, and an item about another organisation, store nothing', async () => {
  const old = run((prompt, turn) => { if (turn === 2) assert.match(prompt, /days ago; only an item from the last 90 days/); return turn === 1 ? found() : NOTHING }, { item: itemPage(day(200)) })
  assert.equal((await old.result).dated_reason, undefined)
  const other = run((prompt, turn) => {
    if (turn === 1) return { action: 'search', queries: ['"Buyer Offices" news'] }
    if (turn === 2) return { action: 'read', url: PRESS }
    if (turn === 3) return found({ evidence_url: PRESS, evidence_quote: `Rival Towers signed a lease for a second site on ${day(9)}, its owner said.`, signal_date: day(9) })
    assert.match(prompt, /names this organisation/)
    return NOTHING
  })
  assert.equal((await other.result).dated_reason, undefined)
  assert.equal(other.published.length, 1)
})

test('a company that is not kept gets no reason research at all', async () => {
  const rival = run(() => { throw new Error('the reason must not be researched for a company that is ruled out') }, { main: { competitive_relation: 'same_category' } })
  const lead = await rival.result
  assert.deepEqual([rival.prompts.length, lead.dated_reason], [0, undefined])
})

test('a failure while looking for the reason never costs the lead: it stays published with its contact', async () => {
  for (const fail of [() => { throw new Error('model_response_invalid') }, () => 'not an object', () => ({ action: 'dance' })]) {
    const r = run(fail)
    const lead = await r.result
    assert.deepEqual([lead.email, lead.proof, lead.dated_reason, r.published.length], ['dana.ruiz@buyer.example', 'confirmed', undefined, 1])
  }
})

test('without the reason dependency nothing changes: one publish, the same turns, no reason', async () => {
  const r = run(null)
  const lead = await r.result
  assert.deepEqual([r.published.length, r.mainTurns(), lead.dated_reason, lead.email], [1, 2, undefined, 'dana.ruiz@buyer.example'])
})

test('a search limited to recent results is used when the caller provides one, with the window in days; a result\'s own date is shown as a hint', async () => {
  const recent: Array<[string[], number]> = []
  const r = run((prompt, turn) => {
    if (turn === 1) return { action: 'search', queries: ['"Buyer Offices" news'] }
    if (turn === 2) assert.ok(prompt.includes(`"result_date":"${day(9)}"`), 'the day the search result carries is passed on')
    return found({ evidence_url: PRESS, evidence_quote: 'Elsewhere, Buyer Offices was mentioned in passing.', signal_date: day(9) })
  }, { deps: { searchRecent: async (q, days) => { recent.push([q, days]); return [{ url: PRESS, title: 'Two firms expand', search_title: 'Two firms expand', search_snippet: 'Buyer Offices was mentioned', search_date: day(9), text: null, page_age: null }] } } })
  const lead = await r.result
  assert.deepEqual(recent, [[['"Buyer Offices" news'], 90]])
  assert.deepEqual(r.searched, [])
  // the result's date is a hint only, and the page decides: it prints that day in another organisation's statement, so the
  // mention of this one is kept with no date
  assert.deepEqual([lead.dated_reason?.source_url, lead.dated_reason?.date, lead.dated_reason?.proof], [PRESS, null, null])
})

test('a date that only the search result carries is never stored: the page must show it', async () => {
  const bare: SeenPage = { ...pressPage, text: 'Daily Ledger. Rival Towers signed a lease for a second site, its owner said. Elsewhere, Buyer Offices was mentioned in passing.' }
  const r = run((_, turn) => turn === 1 ? { action: 'search', queries: ['"Buyer Offices" news'] } : found({ evidence_url: PRESS, evidence_quote: 'Elsewhere, Buyer Offices was mentioned in passing.', signal_date: day(9) }),
    { pages: { [PRESS]: bare }, deps: { searchRecent: async () => [{ url: PRESS, title: 'Two firms expand', search_title: 'Two firms expand', search_snippet: 'Buyer Offices was mentioned', search_date: day(9), text: null, page_age: null }] } })
  const lead = await r.result
  assert.deepEqual([lead.dated_reason?.source_url, lead.dated_reason?.date, lead.dated_reason?.proof], [PRESS, null, null])
})
