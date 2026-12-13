// One company's research agent (lib/search/company-agent/agent.ts) and the check of the record it ends with (record.ts),
// in a made-up world (test/helpers/company-agent-world.ts). The model is a script, the tools read fixed pages; the proof
// checks are the product's real ones. What the tests hold: only what a fetched page prints is ever kept.
import test from 'node:test'
import assert from 'node:assert/strict'
import { isShown } from '../lib/discover/check.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { ModelReplyInvalid, researchCompany, type AgentDeps } from '../lib/search/company-agent/agent.ts'
import { companyAgentConfig, type CompanyAgentConfig } from '../lib/search/company-agent/config.ts'
import { ASK, BREAKPOINTS_WITH_PREFIX, searchBlock, standingInstructions } from '../lib/search/company-agent/prompt.ts'
import { checkRecord, cleanRecord } from '../lib/search/company-agent/record.ts'
import { sharedTools, type AgentPage, type SearchHit } from '../lib/search/company-agent/tools.ts'
import { HALL, HALL_PROOF, NEWS_DAY, SELLER, brief, candidate, day, hallPages, hallRecord, printed, scripted, world } from './helpers/company-agent-world.ts'

const cfg = (over: Record<string, string> = {}): CompanyAgentConfig => companyAgentConfig({ DAZL_COMPANY_AGENT_LAST_TURN_MS: '300', ...over })
const far = () => Date.now() + 60_000
function setup(pages: AgentPage[], script: Parameters<typeof scripted>[0], o: { env?: Record<string, string>; results?: Record<string, SearchHit[]>; mx?: AgentDeps['mx']; slowMs?: number } = {}) {
  const c = cfg(o.env), w = world(pages, o.results, o.slowMs), model = scripted(script)
  const deps: AgentDeps = { ask: model.ask, tools: sharedTools(c, w.deps), mx: o.mx ?? (async () => true), cfg: c }
  return { deps, model, w, c }
}
const hall = () => candidate('Quillfeather Hall', `${HALL}/`)
const found = { title: 'Quillfeather Hall', snippet: 'A recital venue in Zennorvale.' }
const check = (record: Record<string, string | null>, pages = hallPages(), mx: AgentDeps['mx'] = async () => true, place = SELLER.place) =>
  checkRecord(hall(), cleanRecord(record), pages, { place, now: new Date(), reasonDays: 90, mx }, { turns: 1 })

test('a company whose pages print the decision-maker, their email and a dated item ends fully verified', async () => {
  const { deps, model, w } = setup(hallPages(), (_, turn) => (turn === 0 ? { note: 'who runs it, and what is new', action: 'read', urls: [`${HALL}/people`, `${HALL}/news/autumn-recital-season-announced`] } : { action: 'finish', record: hallRecord() }))
  const out = await researchCompany(hall(), found, brief(), deps, far())
  assert.deepEqual([out.end, out.complete, out.stats.turns, out.ruled_out], ['finished', true, 2, null])
  const lead = out.lead
  assert.equal(lead.proof, 'confirmed')
  assert.ok(isShown(lead), 'shown as a buyer on its own sentence')
  assert.equal(lead.evidence_quote, HALL_PROOF)
  assert.deepEqual([lead.domain, lead.person, lead.title, lead.person_source_url], ['quillfeatherhall.fixture.test', 'Marisol Vandekamp', 'Keeper of Instruments', `${HALL}/people`])
  assert.deepEqual([lead.email, lead.email_source_url], ['marisol.vandekamp@quillfeatherhall.fixture.test', `${HALL}/people`])
  assert.deepEqual(lead.dated_reason, { text: 'It announced an autumn season of forty recitals.', quote: 'Quillfeather Hall has announced an autumn season of forty recitals.', source_url: `${HALL}/news/autumn-recital-season-announced`, date: NEWS_DAY, proof: 'page_structured', note: 'the page\'s own typed NewsArticle.datePublished states the day' })
  assert.deepEqual(lead.contact_research, { reason: 'verified_work_email', pages_read: 3, team_pages_read: 0, linkedin_match: false, turns: 2 })
  assert.deepEqual(out.parts, { proof: true, website: true, person: true, title: true, email: true, linkedin: false, reason: 'dated' })
  // code opened the page it was found on before the first turn; the model asked for the other two; nothing was searched
  assert.deepEqual(w.read, [`${HALL}/`, `${HALL}/people`, `${HALL}/news/autumn-recital-season-announced`])
  assert.deepEqual(w.searched, [])
  assert.match(model.prompts[0], /THE PAGE IT WAS FOUND ON, ALREADY OPENED/)
  assert.ok(model.prompts[1].includes('Marisol Vandekamp, Keeper of Instruments'), 'the second turn sees what the first one read')
  assert.deepEqual([out.stats.input_tokens, out.stats.output_tokens, out.stats.cache_read_tokens, out.stats.cache_write_tokens], [1800, 240, 6000, 800], 'what the model used is added up for the company')
})

test('a person, an email or a profile the fetched pages do not print is dropped, and the rest of the record stands', async () => {
  // a person no page names, with an address no page prints
  const invented = await check({ ...hallRecord(), person: 'Odalys Brennigan', title: 'Keeper of Instruments', email: 'odalys.brennigan@quillfeatherhall.fixture.test' })
  assert.deepEqual([invented.lead.person, invented.lead.title, invented.lead.email, invented.lead.email_source_url], [null, null, null, null])
  assert.deepEqual([invented.lead.proof, isShown(invented.lead), invented.lead.domain, invented.lead.dated_reason?.date], ['confirmed', true, 'quillfeatherhall.fixture.test', NEWS_DAY], 'the buyer, its website and its dated reason stand')
  assert.equal(invented.lead.contact_research?.reason, 'no_verified_buying_role_person')
  assert.ok(invented.dropped.some(d => d.startsWith('person:')) && invented.dropped.some(d => d.startsWith('email was dropped')))
  assert.equal(invented.ruled_out, null)
  // the real person, with an address worked out from a pattern
  const guessed = await check({ ...hallRecord(), email: 'm.vandekamp@quillfeatherhall.fixture.test' })
  assert.deepEqual([guessed.lead.person, guessed.lead.title, guessed.lead.email], ['Marisol Vandekamp', 'Keeper of Instruments', null])
  assert.equal(guessed.lead.contact_research?.reason, 'no_verified_email_or_linkedin')
  // a colleague's address given as hers
  const borrowed = await check({ ...hallRecord(), email: 'tobias.arkwright@quillfeatherhall.fixture.test' })
  assert.deepEqual([borrowed.lead.person, borrowed.lead.email], ['Marisol Vandekamp', null])
  // a role no page prints
  const promoted = await check({ ...hallRecord(), person: 'Tobias Arkwright', title: 'Master of the Loft', email: null, email_source_url: null })
  assert.deepEqual([promoted.lead.person, promoted.lead.title], [null, null], 'a person is only taken with a role the page prints by the name')
  // a profile address no search result returned
  const profile = await check({ ...hallRecord(), email: null, email_source_url: null, linkedin_url: 'https://www.linkedin.com/in/marisol-vandekamp-000' })
  assert.equal(profile.lead.linkedin_url, null)
  assert.ok(profile.dropped.some(d => d.startsWith('linkedin_url was dropped')))
  // ...and one a search result did return, whose title names her and this organisation: it stands, without the page being opened
  const pages: AgentPage[] = [...hallPages(), { url: 'https://www.linkedin.com/in/marisol-vandekamp-000', title: 'Marisol Vandekamp - Keeper of Instruments - Quillfeather Hall | LinkedIn', search_title: 'Marisol Vandekamp - Keeper of Instruments - Quillfeather Hall | LinkedIn', search_snippet: 'Zennorvale. Keeper of Instruments at Quillfeather Hall.', text: null, page_age: null }]
  const returned = await check({ ...hallRecord(), email: null, email_source_url: null, linkedin_url: 'https://www.linkedin.com/in/marisol-vandekamp-000' }, pages)
  assert.deepEqual([returned.lead.person, returned.lead.linkedin_url, returned.lead.contact_research?.reason], ['Marisol Vandekamp', 'https://www.linkedin.com/in/marisol-vandekamp-000', 'linkedin_only_no_verified_work_email'])
  // a namesake at another organisation is not her
  const namesake: AgentPage[] = [...hallPages(), { url: 'https://www.linkedin.com/in/marisol-vandekamp-999', title: 'Marisol Vandekamp - Keeper of Instruments - Thistledown Rooms | LinkedIn', search_title: 'Marisol Vandekamp - Keeper of Instruments - Thistledown Rooms | LinkedIn', search_snippet: 'Keeper of Instruments at Thistledown Rooms.', text: null, page_age: null }]
  assert.equal((await check({ ...hallRecord(), email: null, email_source_url: null, linkedin_url: 'https://www.linkedin.com/in/marisol-vandekamp-999' }, namesake)).lead.linkedin_url, null)
})

test('an address at a domain that takes no mail is dropped; one whose domain could not be looked up is kept as printed', async () => {
  const dead = await check(hallRecord(), hallPages(), async () => false)
  assert.deepEqual([dead.lead.email, dead.lead.person, dead.lead.contact_research?.reason], [null, 'Marisol Vandekamp', 'no_verified_email_or_linkedin'])
  assert.ok(dead.dropped.includes('email was dropped: its domain has no mail servers.'))
  const unknown = await check(hallRecord(), hallPages(), async () => null)
  assert.equal(unknown.lead.email, 'marisol.vandekamp@quillfeatherhall.fixture.test')
})

test('the reason is kept only as far as its page carries it: the day is the page\'s, never the model\'s', async () => {
  const news = `${HALL}/news/autumn-recital-season-announced`
  // the model names another day: the page's own day is the one stored
  const wrongDay = await check({ ...hallRecord(), reason_date: day(-2) })
  assert.deepEqual([wrongDay.lead.dated_reason?.date, wrongDay.lead.dated_reason?.proof], [NEWS_DAY, 'page_structured'])
  // words the page does not print
  const paraphrase = await check({ ...hallRecord(), reason_quote: 'The hall revealed a season of forty autumn recitals.' })
  assert.equal(paraphrase.lead.dated_reason, undefined)
  assert.ok(paraphrase.dropped.some(d => d.includes('the quote is not on the page as written')))
  assert.deepEqual([paraphrase.lead.person, paraphrase.lead.email !== null, isShown(paraphrase.lead)], ['Marisol Vandekamp', true, true], 'the rest stands')
  // a page that was never read
  const unread = await check({ ...hallRecord(), reason_source_url: `${HALL}/news/never-opened` })
  assert.equal(unread.lead.dated_reason, undefined)
  // a page that prints the item and no day anywhere: kept as a reason, without a date
  const undatedPages = hallPages().map(p => (p.url === news ? { ...p, published: null, structured: [], text: 'Autumn recital season announced\nQuillfeather Hall has announced an autumn season of forty recitals.\nTickets go on sale next week.' } : p))
  const undated = await check({ ...hallRecord(), reason_date: day(-3) }, undatedPages)
  assert.deepEqual([undated.lead.dated_reason?.date, undated.lead.dated_reason?.proof, undated.lead.dated_reason?.quote], [null, null, 'Quillfeather Hall has announced an autumn season of forty recitals.'])
  assert.equal(undated.parts.reason, 'undated')
  // no typed markup, but the page prints "Posted on <day>": dated by that line
  const cued = hallPages().map(p => (p.url === news ? { ...p, published: null, structured: [] } : p))
  const posted = await check({ ...hallRecord(), reason_date: null }, cued)
  assert.deepEqual([posted.lead.dated_reason?.date, posted.lead.dated_reason?.proof], [NEWS_DAY, 'page_bound'])
  // an item older than the window is history, not a reason to write now
  const old = day(-200)
  const stale = hallPages().map(p => (p.url === news ? { ...p, published: old, structured: [JSON.stringify({ '@type': 'NewsArticle', datePublished: old, url: news })], text: p.text!.replace(printed(NEWS_DAY), printed(old)) } : p))
  const history = await check({ ...hallRecord(), reason_date: old }, stale)
  assert.equal(history.lead.dated_reason, undefined)
  assert.ok(history.dropped.some(d => /only an item from the last 90 days/.test(d)), history.dropped.join(' | '))
  // a day still to come is not the day of anything that happened
  const ahead = day(9)
  const future = hallPages().map(p => (p.url === news ? { ...p, published: null, structured: [], text: `Autumn recital season announced\nQuillfeather Hall has announced an autumn season of forty recitals, opening on ${printed(ahead)}.` } : p))
  assert.equal((await check({ ...hallRecord(), reason_quote: 'Quillfeather Hall has announced an autumn season of forty recitals', reason_date: ahead }, future)).lead.dated_reason?.date ?? null, null)
  // someone else's page that does not name the organisation is not about it
  const elsewhere: AgentPage[] = [...hallPages(), { url: 'https://gazette.fixture.test/culture/venues-roundup', title: 'Venues roundup | The Gazette', page_age: null, text: `Venues roundup\nPosted on ${printed(NEWS_DAY)}\nA hall in the old town has announced an autumn season of forty recitals.` }]
  const notNamed = await check({ ...hallRecord(), reason_quote: 'A hall in the old town has announced an autumn season of forty recitals.', reason_source_url: 'https://gazette.fixture.test/culture/venues-roundup' }, elsewhere)
  assert.equal(notNamed.lead.dated_reason, undefined)
  assert.ok(notNamed.dropped.some(d => d.includes('names this organisation')))
})

test('a rival is ruled out only on a sentence a fetched page prints; out of the area only on a town a fetched page prints', async () => {
  const rivalPages = hallPages().map(p => (p.url === `${HALL}/` ? { ...p, text: p.text + '\nQuillfeather Hall builds and sells pipe organs to churches and schools.' } : p))
  const proven = await check({ ...hallRecord(), competitive_relation: 'same_category', primary_business_quote: 'Quillfeather Hall builds and sells pipe organs to churches and schools.', primary_business_source_url: `${HALL}/` }, rivalPages)
  assert.deepEqual([proven.ruled_out, proven.lead.buyer_excluded, proven.lead.contact_research?.reason], ['competitor_excluded', 'competitor', 'competitor_excluded'])
  const claimed = await check({ ...hallRecord(), competitive_relation: 'close_substitute', primary_business_quote: 'Quillfeather Hall builds and sells pipe organs.', primary_business_source_url: `${HALL}/` })
  assert.deepEqual([claimed.ruled_out, claimed.lead.buyer_excluded ?? null, isShown(claimed.lead)], ['buyer_fit_not_established', null, false], 'said to be a rival with no sentence to show for it: not a buyer, and not called a competitor either')
  assert.equal((await check({ ...hallRecord(), competitive_relation: 'not_a_buyer' })).ruled_out, 'buyer_fit_not_established')
  // "unknown" says the pages do not state its main business; the search already took it for a buyer, and it stays one
  const unknown = await check({ ...hallRecord(), competitive_relation: 'unknown' })
  assert.deepEqual([unknown.ruled_out, isShown(unknown.lead)], [null, true])
  // elsewhere, with the town printed on a page that was read
  const movedPages = hallPages().map(p => (p.url === `${HALL}/` ? { ...p, text: p.text!.replace('Visit us at 4 Lantern Row, Zennorvale.', 'Visit us at 4 Lantern Row, Garrowmere.').replace('in Zennorvale ', 'in Garrowmere ') } : p))
  const moved = await check({ ...hallRecord(), area: 'elsewhere', located_in: 'Garrowmere', evidence_quote: 'Quillfeather Hall is a recital venue in Garrowmere that stages chamber music every week.' }, movedPages)
  assert.deepEqual([moved.ruled_out, moved.lead.contact_research?.reason], ['outside_service_area', 'outside_service_area'])
  // elsewhere, on a town no page prints: the claim rules nothing out
  const unbacked = await check({ ...hallRecord(), area: 'elsewhere', located_in: 'Garrowmere' })
  assert.deepEqual([unbacked.ruled_out, isShown(unbacked.lead)], [null, true])
  assert.ok(unbacked.dropped.some(d => d.startsWith('area "elsewhere" was not used')))
  // its own premises elsewhere, and a site inside the place searched named by the proof sentence: inside
  const branchPages = movedPages.map(p => (p.url === `${HALL}/` ? { ...p, text: p.text + '\nQuillfeather Hall also runs the Lantern Row studio in Zennorvale.' } : p))
  const branch = await check({ ...hallRecord(), area: 'in_named_place', located_in: 'Garrowmere', evidence_quote: 'Quillfeather Hall also runs the Lantern Row studio in Zennorvale.' }, branchPages)
  assert.deepEqual([branch.ruled_out, isShown(branch.lead)], [null, true])
  // ...claimed inside without a sentence that names the place: elsewhere
  const noSite = await check({ ...hallRecord(), area: 'in_named_place', located_in: 'Garrowmere', evidence_quote: 'Quillfeather Hall is a recital venue in Garrowmere that stages chamber music every week.' }, movedPages)
  assert.equal(noSite.ruled_out, 'outside_service_area')
})

test('a proof sentence copied badly does not lose the company: a sentence of the page it was found on is tried, and what was dropped is said', async () => {
  const bad = await check({ ...hallRecord(), evidence_quote: 'Quillfeather Hall is a much loved recital venue.' })
  assert.deepEqual([bad.lead.proof, isShown(bad.lead)], ['confirmed', true])
  assert.equal(bad.lead.evidence_quote, HALL_PROOF, 'the sentence is the page\'s own')
  assert.deepEqual([bad.lead.person, bad.lead.email !== null], ['Marisol Vandekamp', true], 'the verified contact stays on it')
  assert.ok(bad.dropped.some(d => d.startsWith('evidence_quote did not pass')))
  // nothing at all in the record: nothing is claimed for it
  const empty = await check({})
  assert.deepEqual([empty.lead.person, empty.lead.email, empty.lead.domain, empty.lead.dated_reason ?? null], [null, null, null, null])
  assert.deepEqual(cleanRecord({ person: 7, title: ['x'], email: ' a@b.test ', why: 'y'.repeat(1001), extra: 'ignored' }), Object.fromEntries(Object.keys(cleanRecord({})).map(k => [k, k === 'email' ? 'a@b.test' : null])))
})

test('after a finish the agent is told what was dropped and may repair it; the same record sent again ends the research with what stands', async () => {
  const wrong = { ...hallRecord(), person: 'Odalys Brennigan', reason_quote: 'The hall revealed forty recitals.' }
  const repaired = setup(hallPages(), (_, turn) => (turn === 0 ? { action: 'read', urls: [`${HALL}/people`, `${HALL}/news/autumn-recital-season-announced`] } : turn === 1 ? { action: 'finish', record: wrong } : { action: 'finish', record: hallRecord() }))
  const out = await researchCompany(hall(), found, brief(), repaired.deps, far())
  assert.deepEqual([out.end, out.stats.turns, out.stats.finishes], ['finished', 3, 2])
  assert.deepEqual([out.lead.person, out.lead.dated_reason?.date, out.lead.contact_research?.reason], ['Marisol Vandekamp', NEWS_DAY, 'verified_work_email'])
  const told = repaired.model.prompts[2]
  assert.match(told, /CHECKED BY CODE\. proof of the organisation: stands; own website: established; person: none; email: none; profile: none; reason: none\./)
  assert.match(told, /- person: on https:\/\/quillfeatherhall\.fixture\.test\/people the title must be printed within a few words of the name/)
  assert.match(told, /- reason was dropped: the quote is not on the page as written/)
  // the model has nothing to add: the same record again ends it, and what the first check kept is what the lead has
  const stubborn = setup(hallPages(), (_, turn) => (turn === 0 ? { action: 'read', urls: [`${HALL}/people`] } : { action: 'finish', record: wrong }))
  const same = await researchCompany(hall(), found, brief(), stubborn.deps, far())
  assert.deepEqual([same.end, same.stats.turns, same.lead.person, isShown(same.lead), same.lead.dated_reason ?? null], ['finished', 3, null, true, null])
  // a later, weaker record does not erase what an earlier one proved
  const forgetful = setup(hallPages(), (_, turn) => (turn === 0 ? { action: 'read', urls: [`${HALL}/people`, `${HALL}/news/autumn-recital-season-announced`] } : turn === 1 ? { action: 'finish', record: { ...hallRecord(), linkedin_url: 'https://www.linkedin.com/in/made-up' } } : { action: 'finish', record: { ...hallRecord(), email: null, email_source_url: null, reason: null, reason_quote: null, reason_source_url: null, reason_date: null } }))
  const kept = await researchCompany(hall(), found, brief(), forgetful.deps, far())
  assert.deepEqual([kept.lead.email, kept.lead.dated_reason?.date, kept.lead.contact_research?.reason], ['marisol.vandekamp@quillfeatherhall.fixture.test', NEWS_DAY, 'verified_work_email'])
  // a record that rules the company out ends the research at once, whatever came before
  const rival = hallPages().map(p => (p.url === `${HALL}/` ? { ...p, text: p.text + '\nQuillfeather Hall builds and sells pipe organs to churches and schools.' } : p))
  const ruled = setup(rival, () => ({ action: 'finish', record: { ...hallRecord(), competitive_relation: 'same_category', primary_business_quote: 'Quillfeather Hall builds and sells pipe organs to churches and schools.', primary_business_source_url: `${HALL}/` } }))
  const gone = await researchCompany(hall(), found, brief(), ruled.deps, far())
  assert.deepEqual([gone.end, gone.complete, gone.ruled_out, gone.stats.turns, gone.lead.person], ['ruled_out', true, 'competitor_excluded', 1, null])
})

test('the allowances are kept by code: the last turn is announced and ends the research, and searches and pages past the allowance are not run', async () => {
  const hits: Record<string, SearchHit[]> = Object.fromEntries(['q1', 'q2', 'q3', 'q4', 'q5'].map(q => [q, [{ url: `https://directory.fixture.test/${q}`, title: `Result for ${q}`, snippet: 'A listing.' }]]))
  const { deps, model, w } = setup(hallPages(), (prompt, turn) => {
    if (prompt.includes('LAST TURN')) return { action: 'finish', record: hallRecord() }
    return turn === 0 ? { action: 'search', queries: ['q1', 'q2', 'q3'] } : turn === 1 ? { action: 'search', queries: ['q4', 'q5'], time_range: 'month' } : turn === 2 ? { action: 'read', urls: [`${HALL}/people`, `${HALL}/news/autumn-recital-season-announced`] } : { action: 'read', urls: ['https://directory.fixture.test/q1'] }
  }, { env: { DAZL_COMPANY_AGENT_TURNS: '5', DAZL_COMPANY_AGENT_QUERIES: '4', DAZL_COMPANY_AGENT_READS: '3' }, results: hits })
  const out = await researchCompany(hall(), found, brief(), deps, far())
  assert.deepEqual([out.end, out.complete, out.stats.turns], ['last_turn', true, 5])
  assert.deepEqual(w.searched.flat().sort(), ['q1', 'q2', 'q3', 'q4'], 'four queries were allowed: the fifth was never sent')
  assert.equal(out.stats.queries, 4)
  assert.deepEqual(w.read, [`${HALL}/`, `${HALL}/people`, `${HALL}/news/autumn-recital-season-announced`], 'three pages were allowed: the fourth was never fetched')
  assert.match(model.prompts[4], /NOT READ https:\/\/directory\.fixture\.test\/q1: no pages are left for this company/)
  assert.match(model.prompts[4], /LAST TURN \(this is the last of your turns\): reply with action "finish" now/)
  assert.equal(model.prompts.slice(0, 4).some(p => p.includes('LAST TURN')), false)
  // the asked-for recency could not be applied by this search service, and the agent is told so rather than misled
  assert.match(model.prompts[2], /SEARCH "q4" \(the search service cannot limit by date: results are from any time\)/)
  // what was verified from the pages read stands
  assert.deepEqual([out.lead.person, out.lead.dated_reason?.date], ['Marisol Vandekamp', NEWS_DAY])
  // a last turn that asks for a tool instead of finishing ends with what there is: nothing is run for it
  const stubborn = setup(hallPages(), () => ({ action: 'search', queries: ['q1'] }), { env: { DAZL_COMPANY_AGENT_TURNS: '2' }, results: hits })
  const none = await researchCompany(hall(), found, brief(), stubborn.deps, far())
  assert.deepEqual([none.end, none.stats.turns, stubborn.w.searched.length, none.lead.person], ['last_turn', 2, 1, null])
  assert.ok(isShown(none.lead), 'it was read and names itself: it is still a buyer the search found, without a contact')
})

test('when the company\'s time runs out mid-work, what is in flight is let go and one last turn is given; if even that cannot be answered the company comes back unfinished', async () => {
  // a slow page: the read is abandoned when the time is up, and the last turn finishes with what was already read
  const slow = setup(hallPages(), prompt => (prompt.includes('LAST TURN') ? { action: 'finish', record: { ...hallRecord(), person: null, title: null, person_source_url: null, email: null, email_source_url: null, reason: null, reason_quote: null, reason_source_url: null, reason_date: null } } : { action: 'read', urls: [`${HALL}/people`] }), { slowMs: 0 })
  const tools = slow.deps.tools
  slow.deps.tools = { ...tools, read: async (url, signal) => (url.endsWith('/people') ? new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))) : tools.read(url, signal)) }
  const began = Date.now()
  const out = await researchCompany(hall(), found, brief(), slow.deps, Date.now() + 150)
  assert.deepEqual([out.end, out.complete, out.stats.turns], ['last_turn', true, 2])
  assert.ok(Date.now() - began >= 140 && Date.now() - began < 1500)
  assert.match(slow.model.prompts[1], /LAST TURN \(the time for this company is up\)/)
  assert.match(slow.model.prompts[1], /The pages did not answer before this company's time was up\./)
  assert.deepEqual([isShown(out.lead), out.lead.person, out.lead.contact_research?.reason], [true, null, 'no_verified_buying_role_person'])
  // a model that never answers: the first turn is abandoned at the time, the last turn at its own short time
  const silent = setup(hallPages(), () => new Promise(() => {}))
  silent.deps.ask = (_, opts) => new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)))
  const cut = await researchCompany(hall(), found, brief(), silent.deps, Date.now() + 80)
  assert.deepEqual([cut.end, cut.complete, cut.stats.turns], ['time_ended', false, 0])
  assert.deepEqual([cut.lead.company, cut.lead.proof, cut.lead.contact_research], ['Quillfeather Hall', 'listed', { reason: 'research_budget_stopped', pages_read: 1, team_pages_read: 0, linkedin_match: false, turns: 0 }], 'it comes back as it was found, marked as not finished')
  // the search itself being stopped is not a quiet end: it is an error
  const stop = new AbortController()
  const stopped = setup(hallPages(), () => { stop.abort(new Error('search cancelled')); return { action: 'read', urls: [`${HALL}/people`] } })
  await assert.rejects(researchCompany(hall(), found, brief(), { ...stopped.deps, signal: stop.signal }, far()), /search cancelled/)
})

test('a model that cannot be read twice, or a search at its spending limit, ends the company with what it had; a model that cannot be used at all is the caller\'s to hear of', async () => {
  let calls = 0
  const garbled = setup(hallPages(), (_, turn) => (turn === 0 ? { action: 'read', urls: [`${HALL}/people`, `${HALL}/news/autumn-recital-season-announced`] } : { action: 'finish', record: hallRecord() }))
  const real = garbled.deps.ask
  garbled.deps.ask = async (p, o) => { if (calls++ === 0) throw new ModelReplyInvalid(); return real(p, o) }
  const once = await researchCompany(hall(), found, brief(), garbled.deps, far())
  assert.deepEqual([once.end, once.stats.turns, calls, once.lead.person], ['finished', 2, 3, 'Marisol Vandekamp'], 'one unreadable answer is asked again, and is not a turn')
  const never = setup(hallPages(), () => ({}))
  never.deps.ask = async () => { throw new ModelReplyInvalid() }
  const failed = await researchCompany(hall(), found, brief(), never.deps, far())
  assert.deepEqual([failed.end, failed.complete, failed.lead.contact_research?.reason], ['model_unavailable', false, 'research_budget_stopped'])
  // the spending limit is reached after a record had already passed its check: that record is what comes back
  const limited = setup(hallPages(), (_, turn) => (turn === 0 ? { action: 'read', urls: [`${HALL}/people`] } : { action: 'finish', record: { ...hallRecord(), linkedin_url: 'https://www.linkedin.com/in/made-up' } }))
  const ask = limited.deps.ask
  limited.deps.ask = async (p, o) => { if (limited.model.prompts.length >= 2) throw new SpendRefused('scan_spend_cap'); return ask(p, o) }
  const spent = await researchCompany(hall(), found, brief(), limited.deps, far())
  assert.deepEqual([spent.end, spent.complete, spent.lead.person, spent.lead.contact_research?.reason], ['spend_limit', false, 'Marisol Vandekamp', 'verified_work_email'])
  const unusable = setup(hallPages(), () => ({}))
  unusable.deps.ask = async () => { throw Object.assign(new Error('research_model_not_offered'), { fatal: true }) }
  await assert.rejects(researchCompany(hall(), found, brief(), unusable.deps, far()), /research_model_not_offered/)
})

test('a long page comes in parts, with a note of where an address or a date stands further in; a personal profile page is never opened', async () => {
  const filler = 'The hall was built by subscription and has been altered many times since. '.repeat(40)
  const long: AgentPage = { url: `${HALL}/history`, title: 'History | Quillfeather Hall', page_age: null, text: `${filler}\n${filler}\nEnquiries: marisol.vandekamp@quillfeatherhall.fixture.test\n${filler}\nThe organ loft was reopened on ${printed(day(-30))}.` }
  const { deps, model, w } = setup([...hallPages(), long], (_, turn) => (turn === 0 ? { action: 'read', urls: [long.url] } : turn === 1 ? { action: 'read', urls: [long.url], part: 3 } : turn === 2 ? { action: 'read', urls: ['https://www.linkedin.com/in/marisol-vandekamp-000', 'ftp://quillfeatherhall.fixture.test/x', 'http://127.0.0.1/admin'] } : { action: 'finish', record: {} }), { env: { DAZL_COMPANY_AGENT_PAGE_CHARS: '2000' } })
  await researchCompany(hall(), found, brief(), deps, far())
  const parts = Math.ceil(long.text!.length / 2000)
  assert.ok(model.prompts[1].includes(`READ ${long.url}\ntitle: "History | Quillfeather Hall"; part 1 of ${parts}`))
  assert.match(model.prompts[1], /further into this page:\npart \d: …[^\n]*marisol\.vandekamp@quillfeatherhall\.fixture\.test/)
  assert.match(model.prompts[1], new RegExp(`part ${parts}: …[^\\n]*reopened on ${printed(day(-30))}`))
  assert.ok(model.prompts[2].includes(`part 3 of ${parts}`))
  assert.equal(w.read.filter(u => u === long.url).length, 1, 'a further part is the same page: it is not fetched again')
  assert.match(model.prompts[3], /NOT READ https:\/\/www\.linkedin\.com\/in\/marisol-vandekamp-000: a personal profile page cannot be opened/)
  assert.match(model.prompts[3], /NOT READ ftp:\/\/quillfeatherhall\.fixture\.test\/x: not a public web address/)
  assert.match(model.prompts[3], /NOT READ http:\/\/127\.0\.0\.1\/admin: not a public web address/)
  assert.equal(w.read.some(u => /linkedin|127\.0\.0\.1|ftp:/.test(u)), false)
})

test('the standing instructions name no seller, place, organisation, trade or job title: what a search is about arrives only as data', async () => {
  const { deps, model } = setup(hallPages(), (_, turn) => (turn === 0 ? { action: 'read', urls: [`${HALL}/people`] } : { action: 'finish', record: hallRecord() }))
  await researchCompany(hall(), found, brief(), deps, far())
  const standing = standingInstructions(deps.cfg), prompt = model.prompts[1]
  assert.ok(prompt.startsWith(standing + searchBlock(brief())), 'every prompt opens with the standing instructions, then SEARCH')
  // nothing of this made-up search is in the words every search is given
  for (const word of ['pipe', 'organ', 'tuning', 'Zennorvale', 'Quillfeather', 'recital', 'venue', 'Keeper', 'Instruments', 'Marisol', 'Vandekamp', 'Lantern']) assert.equal(new RegExp(`(?<![\\p{L}-])${word}s?(?![\\p{L}-])`, 'iu').test(standing), false, `"${word}" is in the standing instructions`)
  // ...and no stock list of who buys or of what businesses there are: roles and trades come from the plan of each search
  const roles = ['owner', 'co-owner', 'founder', 'co-founder', 'ceo', 'cfo', 'coo', 'cto', 'cmo', 'president', 'vice president', 'vp', 'director', 'manager', 'principal', 'partner', 'proprietor', 'chief', 'officer', 'executive', 'administrator', 'coordinator', 'supervisor', 'superintendent', 'head of', 'chair', 'chairman', 'dean', 'bursar', 'broker', 'procurement', 'purchasing', 'facilities', 'operations', 'hr', 'human resources', 'office manager', 'practitioner', 'dentist', 'doctor', 'lawyer', 'accountant']
  const trades = ['restaurant', 'cafe', 'café', 'bakery', 'caterer', 'catering', 'dental', 'clinic', 'law firm', 'accounting', 'bookkeeping', 'plumber', 'contractor', 'real estate', 'realtor', 'brokerage', 'school', 'hospital', 'hotel', 'church', 'gym', 'salon', 'retail', 'shop', 'store', 'warehouse', 'factory', 'agency', 'cleaning', 'janitorial', 'software', 'marketing', 'insurance', 'bank', 'pharmacy', 'university', 'college', 'landlord', 'tenant', 'property manager', 'photographer', 'recruiter', 'staffing', 'solar', 'coffee', 'mover', 'office']
  for (const word of [...roles, ...trades]) assert.equal(new RegExp(`(?<![\\p{L}-])${word}s?(?![\\p{L}-])`, 'iu').test(standing), false, `the stock word "${word}" is in the standing instructions`)
  // no place and no example company either: every capitalised word in it is an ordinary word of the instructions themselves
  const proper = [...new Set(standing.match(/(?<=[a-z,;:] )[A-Z][A-Za-z]*[a-z][A-Za-z]*/g) ?? [])]
  assert.deepEqual(proper, ['LinkedIn'], `the one name in them is the network whose profiles are a way to reach a person; found: ${proper.join(', ')}`)
  // the search's own words are there, once, as data
  const data = prompt.slice(standing.length)
  assert.match(data, /^SEARCH: \{"offer":"Refurbished pipe organs with yearly tuning visits","request":"pipe organ restorer in Zennorvale","place":"Zennorvale","buyer_types":\["recital venues"\],"buying_roles":\["Keeper of Instruments"\],"rival_kinds":\["organ builders"\],"today":"\d{4}-\d{2}-\d{2}"\}\nCOMPANY: \{"company":"Quillfeather Hall","found_on":"https:\/\/quillfeatherhall\.fixture\.test\/","why_proposed":"A recital venue that keeps instruments\."/)
  // the same instructions for any other search: nothing in them depends on what is searched
  assert.equal(standingInstructions(companyAgentConfig({})), standing)
  assert.ok(standing.includes('from the last 90 days') && standingInstructions(companyAgentConfig({ DAZL_DATED_REASON_DAYS: '30' })).includes('from the last 30 days'), 'only settings change them')
})

test('every turn\'s prompt is the one before it, byte for byte, up to where the new turn starts; the places where turns ended go with it', async () => {
  const hits = { 'quillfeather hall news': [{ url: `${HALL}/news/autumn-recital-season-announced`, title: 'Autumn recital season announced 🎻', snippet: 'Forty recitals. 🎶🎶' }] }
  const { deps, model } = setup(hallPages(), (_, turn) => [{ action: 'read', urls: [`${HALL}/people`] }, { action: 'search', queries: ['quillfeather hall news'] }, { action: 'read', urls: [`${HALL}/news/autumn-recital-season-announced`] }, { action: 'finish', record: { ...hallRecord(), person: 'Nobody Atall' } }, { action: 'finish', record: hallRecord() }][turn], { results: hits })
  const out = await researchCompany(hall(), found, brief(), deps, far())
  assert.equal(out.stats.turns, 5)
  const { prompts, sent } = model
  const opening = standingInstructions(deps.cfg) + searchBlock(brief())
  const chars = (s: string) => [...s].length
  for (let i = 0; i < prompts.length; i++) {
    assert.ok(prompts[i].endsWith(ASK), 'the only thing after the newest turn is the standing closing line')
    const body = prompts[i].slice(0, -ASK.length)
    if (i > 0) {
      const before = prompts[i - 1].slice(0, -ASK.length)
      assert.ok(body.startsWith(before), `turn ${i + 1} does not repeat turn ${i} exactly`)
      assert.ok(Buffer.from(body).subarray(0, Buffer.byteLength(before)).equals(Buffer.from(before)), 'byte for byte')
      assert.ok(body.slice(before.length).startsWith(`TURN ${i}\nYOU: `), 'what is new starts with the turn just taken')
      assert.match(body.slice(before.length), /\nLEFT: \d+ turns, \d+ search queries, \d+ pages, about [\d.]+ minutes\.\n$/)
    }
    // the shared opening is the same number of characters every time, counted as the service counts (a pair is one character)
    assert.equal(sent[i].prefixChars, chars(opening))
    const places = sent[i].breakpoints
    assert.ok(places.length >= 1 && places.length <= BREAKPOINTS_WITH_PREFIX - 1, 'with the opening, never more than four places')
    assert.deepEqual(places, [...places].sort((a, b) => a - b))
    assert.ok(places.every(p => p > sent[i].prefixChars && p < chars(prompts[i])))
    assert.equal(places.at(-1), chars(body), 'the newest place is where the newest turn ended')
    if (i > 0) assert.equal(places.at(-2), sent[i - 1].breakpoints.at(-1), 'the place before it is where the turn before ended: what was kept is found again')
  }
  assert.ok(prompts[2].includes('🎻'), 'a pair counted as one character was really in the prompt')
})

test('a record of turns grown past the limit is shortened at its old end, in one step that lasts, and the newest turns stay whole', async () => {
  const big = (n: number): AgentPage => ({ url: `${HALL}/archive/${n}`, title: `Archive ${n} | Quillfeather Hall`, page_age: null, text: `Archive ${n}. ` + 'An evening of chamber music was given to a full house. '.repeat(220) })
  const pages = [...hallPages(), ...Array.from({ length: 8 }, (_, i) => big(i))]
  const { deps, model } = setup(pages, (_, turn) => (turn < 8 ? { action: 'read', urls: [`${HALL}/archive/${turn}`] } : { action: 'finish', record: hallRecord() }), { env: { DAZL_COMPANY_AGENT_PROMPT_BYTES: '50000' } })
  await researchCompany(hall(), found, brief(), deps, far())
  const { prompts } = model
  assert.ok(prompts.every(p => Buffer.byteLength(p) <= 50000), `the limit holds: ${prompts.map(p => Buffer.byteLength(p)).join(', ')}`)
  const rewrites = prompts.filter((p, i) => i > 0 && !p.startsWith(prompts[i - 1].slice(0, -ASK.length))).length
  assert.ok(rewrites >= 1 && rewrites <= 3, `the old end was rewritten ${rewrites} times over ${prompts.length} turns, not every turn`)
  const last = prompts.at(-1)!
  assert.match(last, /TURN 1\nYOU: [^\n]*\nRESULT: READ [^\n]*archive\/0\n[^\n]*\ntext \(shortened; read it again for the rest\)/)
  assert.ok(last.includes(`READ ${HALL}/archive/7\n`) && last.includes('text: "Archive 7. An evening'), 'the newest result is whole')
})
