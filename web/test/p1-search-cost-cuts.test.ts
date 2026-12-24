import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer, MAX_SEARCHES } from '../lib/search/buyer-research-agent.ts'
import { addStageUse, stageUsage } from '../lib/search/hermes-search.ts'
import type { DiscoverUsage } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const url = 'https://buyer.example/team'
const quote = 'Buyer Offices operates an Oakville office for forty staff.'
const page = { url, title: 'Buyer Offices team', page_age: null, text: 'Buyer Offices. Dana Ruiz, Office Manager. dana.ruiz@buyer.example. ' + quote }
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead
const record = { company: 'Buyer Offices', domain: 'buyer.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: url, email: 'dana.ruiz@buyer.example', email_source_url: url, evidence_url: url, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }

test('the researcher is told to settle fit before hunting for a contact, and how many searches are left', async () => {
  const prompts: string[] = []
  let turns = 0
  await researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async () => [{ url, title: 'Buyer Offices team', text: null, page_age: null }], read: async u => u === url ? page : null, mx: async () => true, publish: () => {},
    ask: async prompt => { prompts.push(prompt); turns++; return turns === 1 ? { action: 'search', queries: ['Buyer Offices Oakville office manager'] } : turns === 2 ? { action: 'read', url } : { action: 'finish', record } },
  })
  assert.match(prompts[0], /Decide fit before looking for a contact/)
  assert.match(prompts[0], /same_category, close_substitute or outside_area, return finish now/)
  // an uncertain fit is never a reason to stop early: unknown still gets its research
  assert.doesNotMatch(prompts[0].match(/Decide fit before looking for a contact[^.]*\./)![0], /unknown/)
  assert.match(prompts[0], new RegExp(`\\nSEARCHES LEFT: ${MAX_SEARCHES}\\n`))
  assert.match(prompts[1], new RegExp(`\\nSEARCHES LEFT: ${MAX_SEARCHES - 1}\\n`), 'the count falls as searches are used')
})

test('a real buyer with a published contact is still found and confirmed (no quality loss)', async () => {
  let turns = 0
  const result = await researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async () => [], read: async u => u === url ? page : null, mx: async () => true, publish: () => {},
    ask: async () => ++turns === 1 ? { action: 'read', url } : { action: 'finish', record },
  })
  assert.equal(result.email, record.email); assert.equal(result.proof, 'confirmed')
})

test('each model request is counted under the step that made it', () => {
  const usage = { usd: 0, searches: 0, requests: 0 } as DiscoverUsage
  addStageUse(usage, 'buyer_research_turn', 0.025, 6000, 300)
  addStageUse(usage, 'buyer_research_turn', 0.03, 7000, 350)
  addStageUse(usage, 'buyer_candidates', 0.02, 5000, 200)
  assert.deepEqual(stageUsage(usage), {
    buyer_research_turn: { requests: 2, usd: 0.055, input_tokens: 13000, output_tokens: 650 },
    buyer_candidates: { requests: 1, usd: 0.02, input_tokens: 5000, output_tokens: 200 },
  })
  assert.deepEqual(stageUsage({ usd: 0 } as DiscoverUsage), {}, 'another search starts empty')
})

test('the send footer uses the business profile name once, and a postal address only when one is saved', async () => {
  const { composeBody, sendFooter } = await import('../lib/outreach/service.ts')
  const signed = 'Hi Maya,\n\nOpen to a quick chat?\n\nThanks,\nNorthstar Bookkeeping'
  const withAddress = composeBody(signed, { sender_name: 'Northstar Bookkeeping', postal_address: '1 Main St, Toronto ON M5V 1A1' }, 'URL')
  assert.equal(withAddress, signed + '\n\n--\n1 Main St, Toronto ON M5V 1A1\n\nIf you would rather not get emails like this, unsubscribe here: URL\n')
  assert.equal(withAddress.match(/Northstar Bookkeeping/g)!.length, 1, 'the name is not repeated under the signature')
  const noAddress = composeBody(signed, { sender_name: 'Northstar Bookkeeping', postal_address: '' }, 'URL')
  assert.equal(noAddress, signed + '\n\nIf you would rather not get emails like this, unsubscribe here: URL\n')
  // an unsigned body (a follow-up closing "Thanks,") still gets the name
  assert.match(composeBody('Hello.\n\nThanks,', { sender_name: 'Northstar Bookkeeping', postal_address: '' }, 'URL'), /Thanks,\n\n--\nNorthstar Bookkeeping\n\nIf you/)
  assert.doesNotMatch(sendFooter(signed, { sender_name: 'Northstar Bookkeeping', postal_address: '' })!, /Dazl QA Test|123 Test St/)
})

test('the sending identity takes its name from the business profile, never an old settings value', async () => {
  const Database = (await import('better-sqlite3')).default
  const { getSettings, storedSettings } = await import('../lib/outreach/service.ts')
  const db = new Database(':memory:')
  db.exec("CREATE TABLE users (id TEXT PRIMARY KEY, business_name TEXT); CREATE TABLE outreach_settings (tenant_id TEXT PRIMARY KEY, sender_name TEXT, postal_address TEXT, booking_url TEXT)")
  db.prepare('INSERT INTO users VALUES (?, ?)').run('t1', 'Oakville Bread Co')
  db.prepare('INSERT INTO users VALUES (?, ?)').run('t2', '')
  for (const t of ['t1', 't2']) db.prepare('INSERT INTO outreach_settings VALUES (?, ?, ?, NULL)').run(t, 'Dazl QA Test', '123 Test St, Oakville, ON L6H 0A1, Canada')
  assert.equal(getSettings(db, 't1')!.sender_name, 'Oakville Bread Co')
  assert.equal(storedSettings(db, 't1')!.sender_name, 'Dazl QA Test', 'the stored form value is untouched')
  assert.equal(getSettings(db, 't2')!.sender_name, 'Dazl QA Test', 'no business profile name: the saved name stands')
  assert.equal(getSettings(db, 'none'), undefined)
})

test('each turn re-sends short notes on old pages and the long excerpt only where the answer comes from', async () => {
  const { promptLedger } = await import('../lib/search/buyer-research-agent.ts')
  const long = 'Lorem ipsum dolor sit amet. '.repeat(200)
  const read = (u: string, extra: object = {}) => ({ url: u, title: 't', page_age: null, text: long, navigation_links: Array.from({ length: 40 }, (_, i) => `${u}/l${i}`), ...extra })
  const hit = (u: string) => ({ url: u, title: 'r', page_age: null, text: null, search_title: 'r', search_snippet: 's'.repeat(900) })
  const pages = [read('https://b.example/'), read('https://b.example/news/old'), read('https://b.example/our-team'), read('https://b.example/blog/1'), read('https://b.example/last'),
    ...Array.from({ length: 30 }, (_, i) => hit(`https://r.example/${i}`)), ...Array.from({ length: 12 }, (_, i) => hit(`https://ca.linkedin.com/in/p${i}`))]
  const out = promptLedger(pages as never, 'https://b.example/', ['https://b.example/blog/1', 'https://b.example/last'], 'https://b.example/last')
  const by = new Map(out.map(e => [e.url, e as { text: string | null; navigation_links?: string[]; search_snippet?: string }]))
  const size = (u: string) => Buffer.byteLength(by.get(u)!.text!)
  assert.ok(size('https://b.example/') >= 750, 'the proof page keeps its long excerpt')
  assert.ok(size('https://b.example/our-team') >= 750, 'a team page keeps its long excerpt')
  assert.ok(size('https://b.example/blog/1') >= 750, 'a page just read keeps its long excerpt')
  assert.ok(size('https://b.example/news/old') <= 400, 'an older ordinary page is a short note')
  assert.equal(by.get('https://b.example/news/old')!.navigation_links!.length, 8)
  assert.ok(size('https://b.example/last') <= 300, 'the page printed in full under the last result is only listed')
  assert.equal(out.filter(e => e.url.startsWith('https://r.example/')).length, 10, 'the ten newest unopened results')
  assert.ok(by.has('https://r.example/29') && !by.has('https://r.example/0'))
  assert.equal(out.filter(e => /linkedin/.test(e.url)).length, 8, 'profile results are kept apart, newest eight')
  assert.equal(by.get('https://r.example/29')!.search_snippet!.length, 300)
  const before = JSON.stringify(pages.map(p => ({ url: p.url, title: p.title, search_title: (p as { search_title?: string }).search_title, search_snippet: (p as { search_snippet?: string }).search_snippet, text: p.text ? p.text.slice(0, 1600) : null, navigation_links: (p as { navigation_links?: string[] }).navigation_links })))
  assert.ok(JSON.stringify(out).length < before.length / 2, 'less than half of what was re-sent before')
})

test('a company gets a fixed number of turns, is told how many are left, and the checks still see every page', async () => {
  const { researchBuyer: run, MAX_TURNS, PROOF_TURNS } = await import('../lib/search/buyer-research-agent.ts')
  // a company with nothing proven yet (not shown early, no record accepted) gets the shorter count, and is told that count
  { const seen: string[] = []; let k = 0
    await run(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, { search: async () => [], read: async u => ({ ...page, url: u }), mx: async () => true, publish: () => {},
      ask: async prompt => { seen.push(prompt); k++; return /FINISH NOW/.test(prompt) ? { action: 'finish', record } : { action: 'read', url: `https://buyer.example/q${k}` } } })
    assert.equal(seen.length, PROOF_TURNS + 1); assert.match(seen[0], new RegExp(`\\nTURNS LEFT: ${PROOF_TURNS}\\n`)); assert.ok(PROOF_TURNS < MAX_TURNS) }
  const prompts: string[] = []; let n = 0
  const result = await run(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async () => [], read: async u => ({ ...page, url: u }), mx: async () => true, publish: () => {}, shownEarly: { ...seed, proof: 'confirmed' } as never,
    ask: async prompt => { prompts.push(prompt); n++; return /FINISH NOW/.test(prompt) ? { action: 'finish', record } : { action: 'read', url: `https://buyer.example/p${n}` } },
  })
  assert.equal(prompts.length, MAX_TURNS + 1, 'the turn after the last allowed one is the forced finish')
  assert.match(prompts[0], new RegExp(`\\nTURNS LEFT: ${MAX_TURNS}\\n`)); assert.match(prompts[MAX_TURNS - 1], /\nTURNS LEFT: 1\n/)
  assert.equal(result.contact_research?.turns, MAX_TURNS + 1)
  assert.equal(result.email, record.email, 'the contact on the first page read is still verified at the forced finish'); assert.equal(result.proof, 'confirmed')
})

// The company is already shown on a proof sentence that passed. A record whose own proof sentence fails is not sent back for
// repair: the proof shown stays, and the research ends as soon as the contact question is answered.
test('a company already shown on its proof does not spend turns repairing a proof sentence', async () => {
  const weak = { ...record, email: null, email_source_url: null, evidence_quote: 'A sentence the page does not print.', signal: 'A sentence the page does not print.', status: 'complete' }
  let asks = 0; const published: CheckedLead[] = []
  const lead = await researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async () => [], read: async u => ({ ...page, url: u, text: 'Buyer Offices. Dana Ruiz, Office Manager. ' + quote }), mx: async () => true, publish: l => { published.push(l) }, withdraw: () => {},
    ask: async prompt => { asks++; if (asks === 2) assert.match(prompt, /What is missing is a way to reach them/); return { action: 'finish', record: weak } },
  })
  assert.equal(asks, 2, 'told once what is missing; the same record again ends it (three turns before)')
  assert.equal(lead.proof, 'confirmed'); assert.equal(lead.company, 'Buyer Offices')
  assert.equal(lead.person, 'Dana Ruiz'); assert.equal(lead.contact_research?.reason, 'no_verified_email_or_linkedin', 'said plainly: a person with no route, not "proof weak"')
  assert.equal(published.at(-1)?.evidence_url, url)
})

// A record that cites a page seen in search results but never opened: the page is opened there and then, so the person on it
// is checked in the same turn instead of the record being refused and a turn spent on being told to read it.
test('a cited page that was only seen in search results is opened before the record is judged', async () => {
  const team = 'https://buyer.example/our-people', opened: string[] = []; let asks = 0
  const lead = await researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async () => [{ url: team, title: 'Our people | Buyer Offices', page_age: null, text: null }] as never,
    read: async u => { opened.push(u); return u === team ? { url: team, title: 'Our people | Buyer Offices', page_age: null, text: 'Buyer Offices. Dana Ruiz, Office Manager. dana.ruiz@buyer.example' } : u === url ? { ...page, text: 'Buyer Offices. ' + quote } : null },
    mx: async () => true, publish: () => {},
    ask: async () => { asks++; return asks === 1 ? { action: 'search', queries: ['Buyer Offices team'] } : { action: 'finish', record: { ...record, person_source_url: team, email_source_url: team } } },
  })
  assert.ok(opened.includes(team), 'the cited page was opened')
  assert.equal(asks, 2, 'no extra turn to be told to read it')
  assert.equal(lead.person, 'Dana Ruiz'); assert.equal(lead.email, 'dana.ruiz@buyer.example')
})

test('every research turn of a search opens with the same text, and says how much of it, so it is charged once', async () => {
  const sent: { prompt: string; stable: number | undefined }[] = []
  const run = async (company: string) => {
    let turns = 0
    await researchBuyer({ ...seed, company }, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
      search: async () => [{ url, title: 'Buyer Offices team', text: null, page_age: null }], read: async u => u === url ? page : null, mx: async () => true, publish: () => {},
      ask: async (prompt, stable) => { sent.push({ prompt, stable }); return ++turns === 1 ? { action: 'read', url } : { action: 'finish', record } },
    })
  }
  await run('Buyer Offices'); await run('Harbour Hall')
  assert.ok(sent.length >= 4)
  const opening = sent.map(s => s.prompt.slice(0, s.stable))
  assert.ok(sent.every(s => typeof s.stable === 'number' && s.stable > 4000), 'the standing instructions are long enough to keep')
  assert.equal(new Set(opening).size, 1, 'one opening for every turn and every company')
  assert.match(opening[0], /SELLER: \{[^\n]*\}\n$/)
  assert.ok(sent.every(s => s.prompt.slice(s.stable!).startsWith('BUYER: ')))
})

test('the standing instructions ask for the proof the checker accepts: one copied sentence that names the organisation', () => {
  const src = readFileSync(new URL('../lib/search/buyer-research-agent.ts', import.meta.url), 'utf8')
  assert.match(src, /evidence_quote MUST be exactly ONE sentence, copied character for character from a page you actually read, that names this organisation and says what it is or does\./)
  assert.match(src, /anything else is refused: two or more sentences, an address or phone line, a page title or heading, stitched quotations, ellipses, or your own summary or paraphrase\. signal must be that same sentence, unchanged;/)
  assert.doesNotMatch(src, /one exact continuous verbatim passage/)
})

test('an organisation name is the same name in either spelling of a word', async () => {
  const { companyOnPage, oneSpelling } = await import('../lib/discover/check.ts')
  assert.equal(companyOnPage('Harbour Conference Center', 'For two decades, Harbour Conference Centre has brought people together.'), true)
  assert.equal(companyOnPage('Fixture Theatre Organisation', 'The Fixture Theater Organization opened in 1990.'), true)
  assert.equal(companyOnPage('Harbour Conference Center', 'Maple Conference Centre has brought people together.'), false)
  for (const w of ['there', 'where', 'store', 'square', 'your', 'tour', 'hour', 'flour', 'rise', 'vogue', 'more', 'timbre', 'metre']) assert.equal(oneSpelling(w), w, w)
  assert.notEqual(oneSpelling('timbre'), oneSpelling('timber'), 'two different words stay two')
  assert.equal(oneSpelling('centre'), oneSpelling('center')); assert.equal(oneSpelling('harbour'), oneSpelling('harbor')); assert.equal(oneSpelling('catalogue'), oneSpelling('catalog'))
  assert.notEqual(oneSpelling('centre'), oneSpelling('central'))
})
