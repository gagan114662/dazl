import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// The gateway holds every research turn to its schema (ops/hermes_buyer_gateway.py buyer_research_turn), which drops any record
// field it does not name: the scripted records below keep only what that schema lets through, as a live answer would.
const schema = JSON.parse(execFileSync('python3', ['-I', '-c', 'import json,sys; sys.path.insert(0, sys.argv[1]); import hermes_buyer_gateway as g; print(json.dumps(g.SCHEMAS["buyer_research_turn"]))', fileURLToPath(new URL('../../ops', import.meta.url))], { encoding: 'utf8' }))
const allowed = Object.keys(schema.properties.record.properties)
const throughGateway = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).filter(([k]) => allowed.includes(k)))

// #2673 (split from #2608), live on the request "Series A SaaS companies in Toronto that are hiring" with an offer sold to software
// firms: sorting kept a company of the requested kind, then research refused it as not a buyer. The page and names are made up.
const url = 'https://northwind.fixture.test/about'
const said = 'Northwind Analytics builds accounting software for finance teams at growing companies.'
const page = said + ' The team is hiring a Head of Sales in Toronto.'
const context = { location: 'Toronto, Ontario, Canada', offer: 'Outbound marketing for B2B software firms', roles: ['Head of Sales'], customer_kinds: ['Series A software companies'], rival_kinds: ['outbound marketing agencies'] }

function research(answer: Record<string, unknown>, kinds: string[] = context.customer_kinds, fit?: Record<string, unknown> | ((prompt: string) => Record<string, unknown>)) {
  let prompt = '', fitPrompt = '', turns = 0
  const record = { domain: null, person: null, title: null, person_source_url: null, email: null, email_source_url: null, linkedin_url: null, evidence_url: url, evidence_quote: said, signal: said, why: said, primary_business_quote: said, primary_business_source_url: url, status: 'not_publicly_found', ...answer }
  const lead = { company: 'Northwind Analytics', domain: null, person: null, title: null, email: null, signal: said, why: said, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead
  return researchBuyer(lead, { ...context, customer_kinds: kinds }, {
    search: async () => [], mx: async () => true, read: async u => u === url ? { url, title: 'Northwind Analytics', page_age: null, text: page } : null,
    publish: () => {}, withdraw: () => {},
    ask: async p => { turns++; prompt ||= p; return { action: 'finish', record: throughGateway(record) } },
    // The first look at the page it was found on (asked before the research turns), held to the same schema.
    ...(fit ? { fitCheck: async (p: string) => { fitPrompt ||= p; return { action: 'finish', record: throughGateway({ located_in: null, area: null, primary_business_quote: said, ...(typeof fit === 'function' ? fit(p) : fit) }) } } } : {}),
  }).then(lead => ({ lead, prompt, fitPrompt, turns }))
}

test('research keeps a company of the requested kind that the record called the seller\'s own category', async () => {
  const { lead, prompt } = await research({ competitive_relation: 'same_category', requested_kind: true, sells_offer: false })
  assert.ok(prompt.includes('requested_kind') && prompt.includes('sells_offer'), 'the research question asks both facts')
  assert.equal(lead.proof, 'confirmed', lead.contact_research?.reason)
  assert.equal(lead.buyer_excluded, undefined)
})

test('research keeps one whose main trade the record could not settle the same way', async () => {
  for (const competitive_relation of ['close_substitute', 'unknown']) {
    const { lead } = await research({ competitive_relation, requested_kind: true, sells_offer: false })
    assert.equal(lead.proof, 'confirmed', competitive_relation + ': ' + lead.contact_research?.reason)
  }
})

test('a company that sells what the offer sells is still a rival', async () => {
  const { lead } = await research({ competitive_relation: 'same_category', requested_kind: true, sells_offer: true })
  assert.notEqual(lead.proof, 'confirmed')
  assert.equal(lead.contact_research?.reason, 'competitor_excluded')
})

test('without both facts as booleans, or without requested kinds, the relation still decides', async () => {
  for (const [answer, kinds] of [
    [{ competitive_relation: 'same_category', requested_kind: true, sells_offer: null }, context.customer_kinds],
    [{ competitive_relation: 'same_category', requested_kind: null, sells_offer: false }, context.customer_kinds],
    [{ competitive_relation: 'same_category', requested_kind: true, sells_offer: false }, []],
  ] as const) {
    const { lead } = await research(answer, [...kinds])
    assert.equal(lead.contact_research?.reason, 'competitor_excluded', JSON.stringify({ answer, kinds }))
  }
})

test('the two facts never bring back a company that is somewhere else or not the buyer itself', async () => {
  const away = await research({ competitive_relation: 'outside_area', requested_kind: true, sells_offer: false })
  assert.equal(away.lead.contact_research?.reason, 'outside_service_area')
  const notBuyer = await research({ competitive_relation: 'not_buyer', requested_kind: true, sells_offer: false })
  assert.equal(notBuyer.lead.contact_research?.reason, 'buyer_fit_not_established')
})

test('an answer that places it elsewhere still rules it out, whatever the two facts say', async () => {
  // The look at its own pages would find a site in the place searched, which keeps an end buyer from elsewhere: the two facts do
  // not make this company one.
  const site = 'The team is hiring a Head of Sales in Toronto.'
  const looks = (prompt: string) => prompt.startsWith('Decide one thing') ? { area: 'in_named_place', located_in: 'Toronto', primary_business_quote: site } : { competitive_relation: 'end_buyer', area: 'not_stated' }
  const { lead } = await research({ competitive_relation: 'same_category', area: 'elsewhere', located_in: 'Ottawa', requested_kind: true, sells_offer: false }, context.customer_kinds, looks)
  assert.notEqual(lead.proof, 'confirmed')
  assert.equal(lead.contact_research?.reason, 'competitor_excluded')
})

test('the first look keeps a company of the requested kind it called the seller\'s own category, and research decides it', async () => {
  const kept = await research({ competitive_relation: 'end_buyer' }, context.customer_kinds, { competitive_relation: 'same_category', requested_kind: true, sells_offer: false })
  assert.ok(kept.fitPrompt.includes('requested_kind') && kept.fitPrompt.includes('sells_offer') && kept.fitPrompt.includes(context.customer_kinds[0]), 'the first look asks both facts and names the requested kinds')
  assert.equal(kept.turns, 1)
  assert.equal(kept.lead.proof, 'confirmed', kept.lead.contact_research?.reason)
  const rival = await research({ competitive_relation: 'end_buyer' }, context.customer_kinds, { competitive_relation: 'same_category', requested_kind: true, sells_offer: true })
  assert.equal(rival.turns, 0, 'a company that sells what the offer sells is ruled out at the first look')
  assert.notEqual(rival.lead.proof, 'confirmed')
})
