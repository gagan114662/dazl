// Contact depth (product call 2026-12-14): qualify before enriching. One small question gives MATCH, NO or UNSURE, a 0-100 score
// and the deciding sentence; a company under 80 is cut before any contact research, but only on a sentence the page prints.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { CheckedLead } from '../lib/discover/check.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { listedLead, seenPage } from '../lib/search/hermes-search.ts'
import { QUALIFY_BAR, promptLedger, qualifyCompany, researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const url = 'https://capetents.example/about'
const tents = 'Cape Tents hires out marquees and stretch tents for weddings across the Western Cape.'
const kitchen = 'Harbour Kitchen runs two busy restaurants in Cape Town and cooks for 400 guests a night.'
const context = { location: 'Cape Town, South Africa', offer: 'Commercial kitchen equipment', roles: ['Owner'] }
const seed = (company: string, said: string) => ({ company, domain: null, person: null, title: null, email: null, signal: said, why: said, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead)
function run(company: string, text: string, answer: Record<string, unknown> | 'unreadable' | 'unavailable' | 'throw' | null) {
  let turns = 0, prompt = ''
  const said = text.split('. ')[0]
  const record = { company, domain: null, person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: url, evidence_quote: said, signal: said, why: said, competitive_relation: 'end_buyer', status: 'not_publicly_found' }
  return researchBuyer(seed(company, said), context, {
    search: async () => [], mx: async () => true, read: async u => u === url ? { url, title: company, page_age: null, text } : null,
    publish: () => {}, ask: async () => { turns++; return { action: 'finish', record } },
    ...(answer === null ? {} : { qualify: async (p: string) => {
      prompt = p
      if (answer === 'unreadable') throw new Error('model_response_invalid')
      if (answer === 'unavailable') throw new Error('qualify_unavailable')
      if (answer === 'throw') throw new Error('spend_refused:scan_spend_cap')
      return answer
    } }),
  }).then(lead => ({ lead, turns, prompt }))
}

test('the bar is 80', () => assert.equal(QUALIFY_BAR, 80))

test('a company whose own page shows it is not a fit is cut before any contact research', async () => {
  const got = await run('Cape Tents', tents, { sells: 'marquee hire', sells_to: 'weddings', verdict: 'NO', score: 10, deciding_quote: tents })
  assert.equal(got.turns, 0)
  assert.equal(got.lead.contact_research?.reason, 'qualify_below_bar')
  assert.notEqual(got.lead.proof, 'confirmed')
  assert.equal(got.lead.qualification?.verdict, 'NO')
  assert.match(got.prompt, /complete sentence naming the organisation/); assert.match(got.prompt, /untrusted data/); assert.ok(got.prompt.length < 8000, String(got.prompt.length))
})

test('UNSURE or MATCH under 80, backed by the page, is cut too', async () => {
  for (const verdict of ['UNSURE', 'MATCH']) {
    const got = await run('Cape Tents', tents, { sells: null, sells_to: null, verdict, score: 79, deciding_quote: tents })
    assert.equal(got.turns, 0, verdict); assert.equal(got.lead.contact_research?.reason, 'qualify_below_bar', verdict)
  }
})

test('a MATCH at 80 or more goes on to contact research and keeps its qualification', async () => {
  const got = await run('Harbour Kitchen', kitchen, { sells: 'restaurant meals', sells_to: 'diners', verdict: 'MATCH', score: 92, deciding_quote: kitchen })
  assert.equal(got.turns, 1)
  assert.equal(got.lead.proof, 'confirmed')
  assert.deepEqual([got.lead.qualification?.verdict, got.lead.qualification?.score, got.lead.qualification?.url], ['MATCH', 92, url])
})

test('an answer the page does not back, or no answer, cuts nothing: never guessed', async () => {
  for (const answer of [
    { sells: null, sells_to: null, verdict: 'NO', score: 5, deciding_quote: 'They hire tents to everyone in town every day.' }, // not printed
    { sells: null, sells_to: null, verdict: 'NO', score: 5, deciding_quote: null },
    { sells: null, sells_to: null, verdict: 'MAYBE', score: 5, deciding_quote: kitchen },
    { sells: null, sells_to: null, verdict: 'NO', score: 'low', deciding_quote: kitchen },
  ] as Record<string, unknown>[]) {
    const got = await run('Harbour Kitchen', kitchen, answer)
    assert.equal(got.turns, 1, JSON.stringify(answer)); assert.equal(got.lead.qualification, undefined)
  }
  for (const answer of ['unreadable', 'unavailable'] as const) assert.equal((await run('Harbour Kitchen', kitchen, answer)).turns, 1, answer)
  assert.equal((await run('Harbour Kitchen', kitchen, null)).turns, 1, 'without the question nothing changes')
  await assert.rejects(run('Harbour Kitchen', kitchen, 'throw'), /spend_refused/, 'a spending refusal still stops the search')
})

test('scores are clamped to 0..100 and the quote must be printed on a page read for the company', async () => {
  const page = { url, title: 'x', page_age: null, text: kitchen }
  const q = await qualifyCompany('Harbour Kitchen', [page], context, async () => ({ sells: 'meals', sells_to: null, verdict: 'MATCH', score: 140, deciding_quote: kitchen }))
  assert.equal(q?.score, 100)
  assert.equal(await qualifyCompany('Harbour Kitchen', [], context, async () => ({ verdict: 'MATCH', score: 90, deciding_quote: kitchen })), null, 'no page read: not asked')
})

test('the search asks the qualify question unless the operator switches it off, and only of a gateway that offers it', () => {
  const search = fs.readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8')
  assert.match(search, /qualifyState=process\.env\.DAZL_BUYER_QUALIFY==='0'\?'off:disabled':await qualifyOffered\(deps\.signal\)\n\s*const qualifyOn=qualifyState==='on'/)
  // Whether it was asked, and why not, is in the run report, so a search with no profile-fit grades says why.
  assert.match(search, /\.\.\.\(qualifyState \? \{ qualify: qualifyState \} : \{\}\)/)
  assert.match(fs.readFileSync(new URL('../lib/scan/runner.ts', import.meta.url), 'utf8'), /\.\.\.\(run\.qualify \? \{ qualify: run\.qualify \} : \{\}\)/)
  assert.match(search, /qualify:qualifyOn\?prompt=>answered\(analyze\(prompt,deps\.signal,usage,deps\.maxUsd\?\?1,'buyer_qualify',0,\{beforeRetry\}\)\):undefined/)
  assert.match(search, /return contract\.qualify === 'v1' \? 'on' : 'off:gateway_without_qualify_v1'/)
  assert.match(search, /responseKind === 'buyer_qualify' && contract\.qualify !== 'v1'\) throw new Error\('qualify_unavailable'\)/)
})

// Review of #2210 (CodeRabbit, 2026-12-14): the deciding sentence must be one whole sentence about this company.
test('fragments stitched with an ellipsis decide nothing, even when each fragment is on the page', async () => {
  const text = 'Harbour Kitchen does not sell tents and serves restaurant meals in Cape Town every night.'
  const got = await run('Harbour Kitchen', text, { sells: null, sells_to: null, verdict: 'NO', score: 5, deciding_quote: 'Harbour Kitchen ... sell tents' })
  assert.equal(got.turns, 1); assert.equal(got.lead.qualification, undefined)
  const page = { url, title: 'x', page_age: null, text }
  assert.equal(await qualifyCompany('Harbour Kitchen', [page], context, async () => ({ verdict: 'NO', score: 5, deciding_quote: 'Harbour Kitchen does not sell tents … restaurant meals' })), null)
})

// Review of #2218 (CodeRabbit, 2026-12-14): a run of words cut from a sentence, with no ellipsis, decides nothing either.
test('a fragment cut from one sentence, or two sentences run together, decide nothing', async () => {
  const text = 'It is false that Harbour Kitchen sells tents. Harbour Kitchen serves restaurant meals in Cape Town every night.'
  const got = await run('Harbour Kitchen', text, { sells: null, sells_to: null, verdict: 'NO', score: 5, deciding_quote: 'Harbour Kitchen sells tents' })
  assert.equal(got.turns, 1, 'research goes on'); assert.equal(got.lead.qualification, undefined)
  const page = { url, title: 'x', page_age: null, text }
  const ask = (deciding_quote: string) => async () => ({ verdict: 'MATCH', score: 90, deciding_quote })
  assert.equal(await qualifyCompany('Harbour Kitchen', [page], context, ask(text)), null, 'two sentences')
  assert.equal(await qualifyCompany('Harbour Kitchen', [page], context, ask('Harbour Kitchen serves restaurant meals')), null, 'a clipped sentence')
  assert.equal((await qualifyCompany('Harbour Kitchen', [page], context, ask('Harbour Kitchen serves restaurant meals in Cape Town every night.')))?.verdict, 'MATCH', 'one whole sentence')
  assert.equal((await qualifyCompany('Harbour Kitchen', [page], context, ask('harbour kitchen serves restaurant meals in Cape Town every night')))?.verdict, 'MATCH', 'case and end mark aside')
})

test('a sentence about another company on a listing page does not cut this one', async () => {
  const listing = `${tents} ${kitchen}`
  const got = await run('Harbour Kitchen', listing, { sells: 'marquee hire', sells_to: null, verdict: 'NO', score: 5, deciding_quote: tents })
  assert.equal(got.turns, 1, 'research goes on'); assert.equal(got.lead.qualification, undefined)
  assert.notEqual(got.lead.contact_research?.reason, 'qualify_below_bar')
})

test('on the company\'s own website a sentence need not repeat its name', async () => {
  const own = 'https://harbourkitchen.example/about', said = 'We run two busy restaurants in Cape Town and cook for 400 guests a night.'
  const page = { url: own, title: 'About us', page_age: null, text: said }
  const ask = async () => ({ sells: 'meals', sells_to: null, verdict: 'MATCH', score: 90, deciding_quote: said })
  assert.equal((await qualifyCompany('Harbour Kitchen', [page], context, ask, 'harbourkitchen.example'))?.verdict, 'MATCH')
  assert.equal(await qualifyCompany('Harbour Kitchen', [page], context, ask, null), null, 'off its own site, the sentence must name it')
  assert.equal(await qualifyCompany('Harbour Kitchen', [page], context, ask, 'elsewhere.example'), null)
})

test('the customers the seller wants are the kinds of buyer, not the roles to contact', async () => {
  let prompt = ''
  const page = { url, title: 'x', page_age: null, text: kitchen }
  await qualifyCompany('Harbour Kitchen', [page], { ...context, roles: ['Owner', 'Office Manager'], customer_kinds: ['restaurants', 'hotels'] }, async p => { prompt = p; return null })
  const seller = JSON.parse(prompt.split('SELLER: ')[1].split('\n')[0])
  assert.deepEqual(seller.customers_wanted, ['restaurants', 'hotels'])
  assert.doesNotMatch(prompt.split('ORGANISATION: ')[0], /Office Manager/)
  const search = fs.readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8')
  assert.match(search, /roles:plan\.buyer_contacts,customer_kinds:plan\.buyer_types,/)
})

// #2609 (the owner's live test): a search for one kind of organisation, run for an offer worded for another kind, graded each one
// MATCH 95 to 97 and drafted that offer to them. Asked on the offer alone, the same model said NO.
test('#2609 a company that passed is asked again on the offer alone, and a NO there rules it out', async () => {
  const clinic = 'Harbour Smiles provides complete dental care to families across Cape Town.'
  const page = { url, title: 'x', page_age: null, text: clinic }
  const seller = { location: 'Cape Town, South Africa', offer: 'Outbound sales agency for B2B SaaS', roles: ['Owner'], customer_kinds: ['dental clinics'], brief: 'dental clinics in Cape Town' }
  const grade = (alone: Record<string, unknown> | null) => {
    const prompts: Record<string, unknown>[] = []
    return qualifyCompany('Harbour Smiles', [page], seller, async p => {
      prompts.push(JSON.parse(p.split('\nSELLER: ')[1].split('\n')[0]))
      return prompts.length === 1 ? { sells: 'dental care', sells_to: 'families', verdict: 'MATCH', score: 95, deciding_quote: clinic } : alone
    }).then(q => ({ q, prompts }))
  }
  const no = await grade({ sells: 'dental care', sells_to: 'families', verdict: 'NO', score: 10, deciding_quote: clinic })
  assert.deepEqual([no.q?.verdict, no.q?.score], ['NO', 10])
  assert.deepEqual(no.prompts, [
    { offer: 'Outbound sales agency for B2B SaaS', location: 'Cape Town, South Africa', customers_wanted: ['dental clinics'], brief: 'dental clinics in Cape Town' },
    { offer: 'Outbound sales agency for B2B SaaS', location: 'Cape Town, South Africa' },
  ])
  // Only a NO the page backs overrules the pass; an unsure, a lower grade or an unreadable answer keeps it.
  for (const alone of [{ verdict: 'UNSURE', score: 40, deciding_quote: clinic }, { verdict: 'MATCH', score: 60, deciding_quote: clinic },
    { verdict: 'NO', score: 10, deciding_quote: 'Harbour Smiles only sells to patients.' }, null]) {
    const kept = await grade(alone)
    assert.deepEqual([kept.q?.verdict, kept.q?.score, kept.prompts.length], ['MATCH', 95, 2], JSON.stringify(alone))
  }
  // With no request beside the offer, or no offer to read on its own, there is nothing to ask again.
  for (const context of [{ location: 'Cape Town, South Africa', offer: 'Outbound sales agency for B2B SaaS', roles: [] }, { ...seller, offer: null }, { ...seller, offer: ' ' }]) {
    let asks = 0
    const q = await qualifyCompany('Harbour Smiles', [page], context, async () => { asks++; return asks === 1 ? { verdict: 'MATCH', score: 95, deciding_quote: clinic } : { verdict: 'NO', score: 5, deciding_quote: clinic } })
    assert.deepEqual([asks, q?.verdict], [1, 'MATCH'], JSON.stringify(context))
  }
})

test('the probe for the qualify question is bounded, so a stalled gateway never holds the search', () => {
  const search = fs.readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8')
  const probe = search.slice(search.indexOf('async function gatewayContract'), search.indexOf('async function analyze'))
  assert.match(search, /const QUALIFY_PROBE_MS = 5000/)
  assert.match(probe, /const bounded = boundedSignal\(signal, QUALIFY_PROBE_MS\)/)
  assert.match(search, /function boundedSignal\(signal: AbortSignal \| undefined, ms: number\) \{\s*const timeout = AbortSignal\.timeout\(ms\)\s*return signal \? AbortSignal\.any\(\[signal, timeout\]\) : timeout\s*\}/)
  assert.match(probe, /signal: bounded \}\)/)
  assert.match(probe, /catch \{ return 'off:probe_failed' \}/, 'a timeout, like any failure, means no qualify question')
})

test('a long shared listing keeps the actual business passage for qualification and research', async () => {
  const text = 'Harbour Kitchens is a different organisation. ' + 'Other members and their locations. '.repeat(200) + kitchen
  const page = { url, title: 'Members', page_age: null, text }
  const [shown] = promptLedger([page], url, [], null, [], 'Harbour Kitchen')
  assert.ok(shown.text && shown.text.includes(kitchen))
  assert.ok(Buffer.byteLength(shown.text) <= 1600)
  const verdict = await qualifyCompany('Harbour Kitchen', [page], context, async prompt => {
    const [excerpt] = JSON.parse(prompt.split('PAGES: ')[1])
    assert.ok(excerpt.text.includes(kitchen))
    assert.ok(Buffer.byteLength(excerpt.text) <= 5000)
    return { verdict: 'MATCH', score: 95, deciding_quote: tents }
  })
  assert.equal(verdict, null, 'the full original page is still required to support the actual decision')
})

test('a verified website can support the original profile answer once, without another qualification request', async () => {
  const company='Harbour Kitchen', site='harbourkitchen.example'
  const said='We run two busy restaurants in Cape Town and cook for 400 guests a night.'
  for(const mode of ['own','directory','unverified','fragment','under bar','no match']){
    const source=mode==='directory'?'https://directory.example/harbour':'https://'+site+'/'
    const buyer={...seed(company,kitchen),evidence_url:source}
    const page={url:source,title:company,text:kitchen+' '+said,page_age:null}
    const published:CheckedLead[]=[]
    let requests=0
    const checked=await researchBuyer(buyer,context,{
      read:async u=>u===source?page:null, search:async()=>[], mx:async()=>false,
      qualify:async()=>{requests++;return {verdict:mode==='no match'?'UNSURE':'MATCH',score:mode==='under bar'?79:92,
        deciding_quote:mode==='fragment'?'We run two busy restaurants in Cape Town':said}},
      ask:async()=>({action:'finish',record:{domain:mode==='unverified'?null:new URL(source).hostname,
        evidence_url:source,evidence_quote:kitchen,signal:kitchen,why:kitchen,competitive_relation:'end_buyer',status:'not_publicly_found'}}),
      publish:row=>{published.push(row)},
    })
    assert.equal(requests,1,mode)
    assert.equal(checked.proof,'confirmed',mode)
    assert.equal(published.at(-1)?.qualification,checked.qualification,mode)
    if(mode==='own'){
      assert.equal(checked.domain,site)
      assert.deepEqual(checked.qualification,{verdict:'MATCH',score:92,quote:said,url:source,sells:null,sells_to:null})
    }else assert.equal(checked.qualification,undefined,mode)
  }
})

// Found on dazl.ai 2026-12-23: the model graded six local companies 82 to 95 and five answers were thrown away, because a company's own
// front page is mostly headings and the flat text ran each one into the next sentence.
const front = `<html><head><title>Harbour Kitchen</title></head><body><h1>Dinner every night</h1><div>Harbour Kitchen runs two busy
  restaurants in Cape Town.</div><h2>Harbour Kitchen, Restaurant in Cape Town</h2><ul><li>Book</li></ul><p>It is false that Harbour
  Kitchen sells tents.</p><p>We never said<br>Harbour Kitchen sells marquees</p></body></html>`
test('a heading or a sentence under a heading is a whole statement when the page itself ends the line there', async () => {
  const site = 'https://harbourkitchen.example/'
  const page = seenPage(site, { ...htmlToText(front, true), retrievedAt: 0 })
  assert.equal(page.text, htmlToText(front).text, 'the flat text every other check reads is unchanged')
  const grade = (quote: string, p = page) => qualifyCompany('Harbour Kitchen', [p], context, async () => ({ sells: 'meals', sells_to: 'diners', verdict: 'MATCH', score: 92, deciding_quote: quote }))
  for (const quote of ['Harbour Kitchen runs two busy restaurants in Cape Town.', 'Harbour Kitchen, Restaurant in Cape Town']) {
    assert.equal((await grade(quote))?.score, 92, quote)
    assert.equal(await grade(quote, { ...page, lined: undefined }), null, 'flat text alone cannot show it: ' + quote)
  }
  for (const quote of [
    'Harbour Kitchen sells tents.',                                                    // cut out of "It is false that ..."
    'Harbour Kitchen sells marquees',                                                  // a <br> does not end a statement
    'Dinner every night Harbour Kitchen runs two busy restaurants in Cape Town.',      // two lines run together
    'Harbour Kitchen runs two busy restaurants',                                       // a fragment
  ]) assert.equal(await grade(quote), null, quote)
})

test('a stop inside a company name or before a lower-case word does not end the statement', async () => {
  const lines = ['For 90 years, Wm. Harbour Ltd. has cleaned drains; sewers and mains too.', 'It is not true. Harbour Ltd. sells tents.', 'Harbour Ltd. sells tents is a false claim.'].join('\n')
  const page = { url: 'https://harbour.example/', title: 'Harbour', page_age: null, text: lines.replace(/\n/g, ' '), lined: lines }
  const grade = (quote: string) => qualifyCompany('Harbour Ltd.', [page], context, async () => ({ verdict: 'MATCH', score: 90, deciding_quote: quote }))
  assert.equal((await grade('For 90 years, Wm. Harbour Ltd. has cleaned drains; sewers and mains too.'))?.score, 90)
  for (const cut of ['Harbour Ltd. has cleaned drains', 'Harbour Ltd. has cleaned drains; sewers and mains too.', 'Ltd. has cleaned drains; sewers and mains too.', 'Harbour Ltd. sells tents is a false']) assert.equal(await grade(cut), null, cut)
})

test('the pages shown to the model never start or end inside a sentence', async () => {
  const filler = Array.from({ length: 260 }, (_, i) => `Line ${i} says something plain about the weather by the sea.`)
  filler[200] = 'We fix every pipe in town and ask about it often. Harbour Kitchen runs two busy restaurants in Cape Town. ' + 'It has a long story that goes on. '.repeat(12).trim()
  const lined = filler.join('\n'), page = { url: 'https://harbourkitchen.example/', title: 'x', page_age: null, text: lined.replace(/\n/g, ' '), lined }
  let shown = ''
  await qualifyCompany('Harbour Kitchen', [page], context, async p => { shown = JSON.parse(p.split('PAGES: ')[1])[0].text; return null })
  assert.ok(shown.length > 1000 && shown.length < lined.length)
  assert.ok(shown.includes('Harbour Kitchen runs two busy restaurants in Cape Town.'))
  const sentences = new Set(lined.split(/\n|(?<=\.) /))
  assert.deepEqual(shown.split(/\n|(?<=\.) /).filter(l => l && !l.startsWith('[separate') && l !== 'source excerpt]' && !sentences.has(l)), [])
})

// #2259, a new customer's first search: 11 of its 16 research-only leads were graded a fit on a confirmed proof page and carried no
// qualify grade. Every lead of that search came from the business list, which gives each company its website. In a replay of the
// qualify question on those home pages, the model graded most of them 80 or more on a home page sentence that does not name the
// company, and such a sentence counted only once the research had found the website again and its address spelt the name. The page
// below has the shape of those home pages; its company, place and wording are made up.
test('a company from the business list keeps a grade its listed website backs, and a grade under the bar still cuts nothing (#2259)', async () => {
  const company = 'Kestrel Electrical Services', site = 'kes-power.example', home = `https://www.${site}/`
  const said = 'Licensed electricians working across Kingston and nearby towns for over ten years.'
  const proof = 'Kestrel Electrical Services handles residential and commercial wiring, panel upgrades and EV charger installs.'
  const local = { location: 'Kingston, Ontario, Canada', offer: 'Bookkeeping for small contractors', roles: ['Owner'] }
  const page = { url: home, title: `${company} | Electricians in Kingston`, page_age: null, text: `Wired right the first time. ${said} Services Residential Commercial Industrial. ${proof}` }
  const other = 'kestrel-electric.example', elsewhere = { url: `https://${other}/`, title: company, page_age: null, text: `${company} is a family-run electrical contractor in Kingston.` }
  const cases = [
    { name: 'the research found the listed website', listed: site, domain: site, score: 88, kept: true },
    { name: 'the research found no website', listed: site, domain: null, score: 88, kept: true },
    { name: 'the research found another website', listed: site, domain: other, score: 88, kept: false },
    { name: 'found on the web, not on the list', listed: undefined, domain: site, score: 88, kept: false },
    { name: 'under the bar', listed: site, domain: site, score: 72, kept: false },
  ]
  for (const c of cases) {
    const lead = { ...seed(company, ''), evidence_url: home, ...(c.listed ? { listed_site: c.listed } : {}) } as CheckedLead
    const published: CheckedLead[] = []
    let turns = 0
    const checked = await researchBuyer(lead, local, {
      read: async u => u === home ? page : u === elsewhere.url ? elsewhere : null, search: async () => [], mx: async () => false, publish: row => { published.push(row) },
      qualify: async () => ({ sells: 'electrical contracting', sells_to: 'homeowners and businesses', verdict: 'MATCH', score: c.score, deciding_quote: said }),
      ask: async () => { turns++; return { action: 'finish', record: { company, domain: c.domain, evidence_url: home, evidence_quote: proof, signal: proof, why: proof, competitive_relation: 'end_buyer', status: 'not_publicly_found' } } },
    })
    assert.equal(turns, 1, `${c.name}: researched, never cut on a sentence that does not name it`)
    assert.equal(checked.proof, 'confirmed', c.name)
    assert.equal(checked.domain ?? null, c.domain, `${c.name}: the website the research established`)
    assert.notEqual(checked.contact_research?.reason, 'qualify_below_bar', c.name)
    assert.equal(published.at(-1)?.qualification, checked.qualification, c.name)
    if (c.kept) assert.deepEqual(checked.qualification, { verdict: 'MATCH', score: 88, quote: said, url: home, sells: 'electrical contracting', sells_to: 'homeowners and businesses' }, c.name)
    else assert.equal(checked.qualification, undefined, c.name)
  }
})

test('a company taken from the business list carries the website the list gives it, unproven', () => {
  const row = { id: 'ovt-1', name: 'Kestrel Electrical Services', category: 'electrician', website: 'http://www.kes-power.example/', own_site: true, listed_email: null,
    listed_phone: null, address: null, city: 'Kingston', region: 'ON', country: 'CA', locations: 1, sources: ['meta'], site: null, team: null }
  const lead = listedLead(row)
  assert.equal(lead.listed_site, 'kes-power.example')
  assert.equal(lead.domain, null, 'the research still establishes the website before it is the company\'s')
})

// dazl.ai, 2026-12-24: four searches for one town's dental clinics each left 7 to 9 companies from the business list with no qualify
// grade, the same companies every time, so they sat in Research only while every graded neighbour was Ready as a profile fit. Five
// listed home pages could not be read when the company was qualified (the old domain the list gives refused, or the page needed a
// browser), and three were read but graded on a sentence the check refused. The research then confirmed each one's proof on another
// page of the company's own website, which nothing graded. The shapes below are those leads'; companies, places and wording are made up.
test('a company the qualify step could not grade is graded once on its own website when its research confirms the proof there', async () => {
  const company = 'Fernhill Dental Studio', site = 'fernhill-dentist.example', about = `https://${site}/about/`, home = `https://${site}/`
  const local = { location: 'Brookvale, Ontario, Canada', offer: 'Appointment reminders for clinics', roles: ['Owner'] }
  const named = 'Fernhill Dental Studio, your trusted Brookvale dental clinic, welcomes new patients of every age.'
  const unnamed = 'We care for families across Brookvale with gentle, modern dentistry.'
  const proof = 'Fernhill Dental Studio has cared for families in Brookvale since 2009.'
  const aboutPage = { url: about, title: `About ${company}`, page_age: null, text: `${proof} ${unnamed}` }
  const homePage = { url: home, title: company, page_age: null, text: `${named} Book online today.` }
  const directory = 'https://listings.example/fernhill-dental-studio'
  const cases: { name: string; listed: string; readHome?: boolean; evidence?: string; first?: string; firstVerdict?: string; late?: string | null; score?: number; verdict?: string; fail?: string; asked: number; kept: string | null }[] = [
    { name: 'listed home unreadable, proof on another website', listed: 'https://www.fernhill-old.example/', late: named, asked: 1, kept: named },
    { name: 'listed home unreadable, proof on the listed website', listed: `http://www.${site}/`, late: unnamed, asked: 1, kept: unnamed },
    { name: 'another website: a sentence that does not name it decides nothing', listed: 'https://www.fernhill-old.example/', late: unnamed, asked: 1, kept: null },
    { name: 'graded under the bar: kept as it was, not cut', listed: 'https://www.fernhill-old.example/', late: named, score: 70, asked: 1, kept: null },
    { name: 'graded NO: kept as it was, not cut', listed: 'https://www.fernhill-old.example/', late: named, verdict: 'NO', score: 10, asked: 1, kept: null },
    { name: 'proof on a listing site, not the company website', listed: 'https://www.fernhill-old.example/', evidence: directory, late: named, asked: 0, kept: null },
    { name: 'listed home read and refused, proof on another page of it', listed: home, readHome: true, first: 'your trusted Brookvale dental clinic', late: unnamed, asked: 2, kept: unnamed },
    { name: 'listed home read and refused, proof on that same page', listed: home, readHome: true, evidence: home, first: 'your trusted Brookvale dental clinic', late: named, asked: 1, kept: null },
    { name: 'a NO the website backs stands: the question is not asked again', listed: home, readHome: true, first: 'Book online today.', firstVerdict: 'NO', late: unnamed, asked: 1, kept: null },
    { name: 'a spending refusal leaves the lead as it was', listed: 'https://www.fernhill-old.example/', late: named, fail: 'spend_refused:scan_spend_cap', asked: 1, kept: null },
    { name: 'a failed question leaves the lead as it was', listed: 'https://www.fernhill-old.example/', late: named, fail: 'gateway_unavailable', asked: 1, kept: null },
  ]
  for (const c of cases) {
    const evidence = c.evidence ?? about
    const quote = evidence === home ? named : proof
    const lead = { ...listedLead({ id: 'x', name: company, category: 'dentist', website: c.listed, own_site: true, listed_email: null, listed_phone: null, address: null,
      city: 'Brookvale', region: 'ON', country: 'CA', locations: 1, sources: ['meta'], site: null, team: null }) } as CheckedLead
    const published: CheckedLead[] = [], prompts: string[] = []
    let turns = 0, refused = 0
    const checked = await researchBuyer(lead, local, {
      read: async u => u === about ? aboutPage : u === home && (c.readHome || u !== lead.evidence_url) ? homePage : u === directory ? { url: directory, title: company, page_age: null, text: proof } : null,
      search: async () => [], mx: async () => false, publish: row => { published.push(row) },
      outOfBudget: e => e instanceof Error && e.message.startsWith('spend_refused') ? (refused++, true) : false,
      qualify: async p => {
        prompts.push(p)
        if (prompts.length === 1 && c.first) return { verdict: c.firstVerdict ?? 'MATCH', score: c.firstVerdict === 'NO' ? 10 : 93, deciding_quote: c.first }
        if (c.fail) throw new Error(c.fail)
        return { sells: 'dental care', sells_to: 'families', verdict: c.verdict ?? 'MATCH', score: c.score ?? 91, deciding_quote: c.late }
      },
      ask: async () => {
        turns++
        if (turns === 1 && evidence !== lead.evidence_url) return { action: 'read', url: evidence }
        return { action: 'finish', record: { company, domain: site, evidence_url: evidence, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'not_publicly_found' } }
      },
    })
    assert.equal(checked.proof, 'confirmed', c.name)
    assert.notEqual(checked.contact_research?.reason, 'qualify_below_bar', `${c.name}: research already done, a late grade cuts nothing`)
    assert.equal(prompts.length, c.asked, `${c.name}: qualify questions asked`)
    assert.ok(published.length, `${c.name}: published`)
    assert.equal(published.at(-1)?.qualification, checked.qualification, c.name)
    if (c.kept) {
      assert.deepEqual([checked.qualification?.verdict, checked.qualification?.score, checked.qualification?.quote], ['MATCH', 91, c.kept], c.name)
      assert.ok([about, home].includes(checked.qualification!.url), c.name)
      assert.ok(prompts.at(-1)!.includes(proof), `${c.name}: the confirmed proof page is among the pages graded`)
    } else assert.equal(checked.qualification, undefined, c.name)
    assert.equal(refused, c.fail?.startsWith('spend_refused') ? 1 : 0, `${c.name}: a spending refusal is reported to the search`)
  }
})

test('a company already graded on its website\'s pages is not asked again on the same pages in another order', async () => {
  const company = 'Fernhill Dental Studio', site = 'fernhill-dentist.example', about = `https://${site}/about/`, home = `https://${site}/`
  const local = { location: 'Brookvale, Ontario, Canada', offer: 'Appointment reminders for clinics', roles: ['Owner'] }
  const named = 'Fernhill Dental Studio, your trusted Brookvale dental clinic, welcomes new patients of every age.'
  const proof = 'Fernhill Dental Studio has cared for families in Brookvale since 2009.'
  const pages = new Map([[home, { url: home, title: company, page_age: null, text: `${named} Book online today.`, navigation_links: [about] }], [about, { url: about, title: `About ${company}`, page_age: null, text: proof }]])
  const prompts: string[] = []
  const checked = await researchBuyer({ ...seed(company, named), domain: site, evidence_url: home }, local, {
    read: async u => pages.get(u) ?? null, search: async () => [], mx: async () => false, publish: () => {},
    qualify: async p => { prompts.push(p); return { verdict: 'MATCH', score: 93, deciding_quote: 'your trusted Brookvale dental clinic' } },
    ask: async () => ({ action: 'finish', record: { company, domain: site, evidence_url: about, evidence_quote: proof, signal: proof, why: proof, competitive_relation: 'end_buyer', status: 'not_publicly_found' } }),
  })
  assert.equal(checked.proof, 'confirmed')
  assert.ok([home, about].every(u => prompts[0]?.includes(JSON.stringify(u))), 'the first question read both pages')
  assert.equal(prompts.length, 1)
  assert.equal(checked.qualification, undefined)
})
