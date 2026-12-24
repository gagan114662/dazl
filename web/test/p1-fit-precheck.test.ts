import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import fs from 'node:fs'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const url = 'https://harbourbakes.example/about'
const sells = 'Harbour Bakes makes fresh bread and pastries for cafes and offices across the region.'
const buys = 'Harbour Offices runs a forty person office and hosts weekly staff breakfasts.'
const seedFor = (company: string, said: string) => ({ company, domain: null, person: null, title: null, email: null, signal: said, why: said, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead)
const none = { competitive_relation: null, located_in: null, area: null, primary_business_quote: null }
function run(company: string, pageText: string, fit: Record<string, unknown> | 'throw' | 'unreadable' | 'rejected' | null, location = 'Oakville, Ontario, Canada') {
  const log: string[] = []; let turns = 0, fitPrompt = ''
  const said = pageText.split('. ')[0] + '.'
  const record = { company, domain: null, person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: url, evidence_quote: said, signal: said, why: said, competitive_relation: 'end_buyer', status: 'not_publicly_found' }
  return researchBuyer(seedFor(company, said), { location, offer: 'Wholesale bread and pastries', roles: ['Office Manager'] }, {
    search: async () => [], mx: async () => true, read: async u => u === url ? { url, title: company, page_age: null, text: pageText } : null,
    publish: () => { log.push('publish') }, withdraw: () => { log.push('withdraw') },
    ask: async () => { turns++; return { action: 'finish', record } },
    ...(fit === null ? {} : { fitCheck: async (p: string) => { fitPrompt = p; if (fit === 'throw') throw new Error('spend_refused:scan_spend_cap'); if (fit === 'unreadable') throw new Error('model_response_invalid'); if (fit === 'rejected') { const e = new Error('buyer_completion_unavailable'); e.name = 'CompletionRejected'; throw e } return { action: 'finish', record: { ...none, ...fit } } } }),
  }).then(lead => ({ lead, turns, fitPrompt }))
}

test('a company whose own page says it sells the same thing is ruled out by one small question, with no research turn', async () => {
  const got = await run('Harbour Bakes', sells, { competitive_relation: 'same_category', primary_business_quote: sells })
  assert.equal(got.turns, 0); assert.notEqual(got.lead.proof, 'confirmed')
  assert.ok(['competitor_excluded', 'buyer_fit_not_established'].includes(got.lead.contact_research?.reason ?? ''), got.lead.contact_research?.reason)
  assert.ok(got.fitPrompt.length < 8000, 'the question is small: ' + got.fitPrompt.length); assert.match(got.fitPrompt, /untrusted data/)
})

test('a company the page places in another town is ruled out the same way', async () => {
  const text = buys + ' Visit us at 12 Main Street, Burlington.'
  const got = await run('Harbour Offices', text, { competitive_relation: 'end_buyer', located_in: 'Burlington', area: 'elsewhere' })
  assert.equal(got.turns, 0); assert.equal(got.lead.contact_research?.reason, 'outside_service_area')
})

test('an answer the page does not back changes nothing: the research runs as before', async () => {
  for (const fit of [
    { competitive_relation: 'same_category', primary_business_quote: 'They bake bread for everyone in town every day.' },   // a sentence the page does not print
    { competitive_relation: 'same_category', primary_business_quote: null },
    { competitive_relation: 'end_buyer', located_in: 'Burlington', area: 'elsewhere' },                                     // a town the page never names
    { competitive_relation: 'end_buyer', located_in: 'Oakville', area: 'elsewhere' },                                       // the place typed is not elsewhere
    { competitive_relation: 'unknown', area: 'not_stated' }, { competitive_relation: 'end_buyer', area: 'in_named_place' },
  ]) {
    const got = await run('Harbour Offices', buys, fit)
    assert.equal(got.turns, 1, JSON.stringify(fit)); assert.equal(got.lead.proof, 'confirmed', JSON.stringify(fit))
  }
})

test('an unreadable answer is ignored, a spending refusal still stops the search, and without the question nothing changes', async () => {
  assert.equal((await run('Harbour Offices', buys, 'unreadable')).turns, 1)
  assert.equal((await run('Harbour Offices', buys, 'rejected')).turns, 1, 'a provider refusal of the question is not the company\'s failure')
  await assert.rejects(run('Harbour Offices', buys, 'throw'), /spend_refused/)
  const plain = await run('Harbour Bakes', sells, null)
  assert.equal(plain.turns, 1); assert.equal(plain.fitPrompt, '')
})

test('the search asks the question for every researched company unless the operator switches it off', () => {
  const search = fs.readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8')
  assert.match(search, /fitCheck:process\.env\.DAZL_BUYER_FIT_CHECK==='0'\?undefined:prompt=>\{fitChecks\+\+;return answered\(analyze\(prompt,deps\.signal,usage,deps\.maxUsd\?\?1,'buyer_research_turn',0,\{beforeRetry\}\)\)\}/)
  assert.match(search, /fit_checks:fitChecks/)
})

test('a search typed for several countries is one wide area: a company in one of them is researched, one in another country is ruled out', async () => {
  const wide = 'United States, United Kingdom, Canada and Europe'
  const inside = await run('Harbour Offices', buys + ' Visit us at 12 Main Street, Boston, MA.', { competitive_relation: 'end_buyer', located_in: 'Boston, MA', area: 'elsewhere' }, wide)
  assert.notEqual(inside.lead.contact_research?.reason, 'outside_service_area'); assert.ok(inside.turns > 0, 'the research runs')
  assert.match(inside.fitPrompt, /ONE area made of all of them/)
  const away = await run('Harbour Offices', buys + ' Visit us at 12 MG Road, Bangalore, India.', { competitive_relation: 'end_buyer', located_in: 'Bangalore, India', area: 'elsewhere' }, wide)
  assert.equal(away.turns, 0); assert.equal(away.lead.contact_research?.reason, 'outside_service_area')
})

test('in a wide area the research record saying "outside the area" for a company in one of its countries does not rule it out', async () => {
  const wide = 'United States, United Kingdom, Canada and Europe'
  const said = buys.split('. ')[0] + '.'
  const research = (located_in: string) => researchBuyer(seedFor('Harbour Offices', said), { location: wide, offer: 'Wholesale bread and pastries', roles: ['Office Manager'] }, {
    search: async () => [], mx: async () => true, read: async u => u === url ? { url, title: 'Harbour Offices', page_age: null, text: buys } : null,
    publish: () => {}, ask: async () => ({ action: 'finish', record: { company: 'Harbour Offices', domain: null, person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: url, evidence_quote: said, signal: said, why: said, competitive_relation: 'outside_area', area: 'elsewhere', located_in, status: 'not_publicly_found' } }),
  })
  assert.notEqual((await research('San Francisco, CA')).contact_research?.reason, 'outside_service_area')
  assert.equal((await research('Bangalore, India')).contact_research?.reason, 'outside_service_area')
})
