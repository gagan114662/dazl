// Contact depth (product call 2026-12-14): qualify before enriching. One small question gives MATCH, NO or UNSURE, a 0-100 score
// and the deciding sentence; a company under 80 is cut before any contact research, but only on a sentence the page prints.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { CheckedLead } from '../lib/discover/check.ts'
import { QUALIFY_BAR, promptLedger, qualifyCompany, researchBuyer } from '../lib/search/buyer-research-agent.ts'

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
  assert.match(search, /return contract\?\.qualify === 'v1' \? 'on' : 'off:gateway_without_qualify_v1'/)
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

test('the probe for the qualify question is bounded, so a stalled gateway never holds the search', () => {
  const search = fs.readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8')
  const probe = search.slice(search.indexOf('async function qualifyOffered'), search.indexOf('async function analyze'))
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
