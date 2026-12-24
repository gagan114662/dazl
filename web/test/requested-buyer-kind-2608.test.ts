import test from 'node:test'
process.env.DAZL_BUYER_RESEARCH_AGENT='0'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {answerVenuesAside} from './helpers/venues-aside.ts'
answerVenuesAside()

process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const gatewayContract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1' }
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { employerFitPrompt, fittingPeople, profileLine } = await import('../lib/search/people-first.ts')

// The gateway holds every buyer_candidates answer to its schema (ops/hermes_buyer_gateway.py), which allows no other field: the
// scripted answers below keep only what that schema lets through, as a live answer would.
const schema = JSON.parse(execFileSync('python3', ['-I', '-c', 'import json,sys; sys.path.insert(0, sys.argv[1]); import hermes_buyer_gateway as g; print(json.dumps(g.SCHEMAS["buyer_candidates"]))', fileURLToPath(new URL('../../ops', import.meta.url))], { encoding: 'utf8' }))
const allowed = Object.keys(schema.properties.candidates.items.properties)
const throughGateway = (candidates: Record<string, unknown>[]) => ({ candidates: candidates.map(c => Object.fromEntries(Object.entries(c).filter(([k]) => allowed.includes(k)))) })

// #2608, live: a request for one kind of company, with an offer sold to that same kind, had 39 companies proposed and 0 accepted
// (32 cut as not end buyers). The sorting answer called the requested kind the seller's own category because the offer is about it.
const software = { title: 'Northwind Analytics', url: 'https://northwind.fixture.test/', snippet: 'Northwind Analytics, Toronto. Our software helps finance teams close the books. Series A, hiring engineers.' }
const agency = { title: 'Pipeline Outbound', url: 'https://pipeline.fixture.test/', snippet: 'Pipeline Outbound, Toronto. Outbound marketing and lead generation for B2B software companies.' }

async function sort(candidates: Record<string, unknown>[]) {
  const realFetch = globalThis.fetch
  let calls = 0
  const questions: string[] = []
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(gatewayContract)
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, [software, agency]])))
    calls++
    if (calls === 1) return Response.json({ response: JSON.stringify({ seller_category: 'outbound marketing', buyer_types: ['Series A software companies'], buyer_contacts: ['Head of Marketing'], location: 'Toronto, Ontario, Canada', search_queries: ['Series A software companies Toronto hiring'], rival_types: ['outbound marketing agencies', 'lead generation agencies'] }) })
    if (body.response_kind === 'buyer_candidates') questions.push(body.prompt)
    return Response.json({ response: JSON.stringify(throughGateway(candidates)) })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'Series A software companies in Toronto that are hiring', offer: 'Outbound marketing for B2B software firms' }, { readPage: async () => null, apiKey: 'fixture' }))
    return { result, questions }
  } finally { globalThis.fetch = realFetch }
}

test('a company of the kind the request asks for is an end buyer, even when the offer is about its trade', async () => {
  const { result, questions } = await sort([
    // the live misreading: the requested kind called the seller's own category
    { company: 'Northwind Analytics', evidence_url: software.url, signal: 'Series A software company in Toronto that is hiring', buyer_fit: true, is_competitor: true, competitive_relation: 'same_category', requested_kind: true, sells_offer: false },
    // a real rival that also works with that kind: it sells what the offer sells
    { company: 'Pipeline Outbound', evidence_url: agency.url, signal: 'Outbound marketing agency for software companies', buyer_fit: true, is_competitor: true, competitive_relation: 'same_category', requested_kind: true, sells_offer: true },
  ])
  assert.ok(questions.length >= 1, 'the companies were sorted')
  assert.ok(questions.every(q => q.includes('requested_kind') && q.includes('sells_offer')), 'every sorting question asks both facts')
  assert.ok(result.sorting, 'the result carries the company-picking counts')
  assert.equal(result.sorting.proposed, 2 * questions.length)
  assert.equal(result.sorting.accepted, 1)
  assert.deepEqual(result.sorting.cut, { not_end_buyer: questions.length })
  assert.deepEqual(result.leads.map(l => l.company), ['Northwind Analytics'])
})

test('without both facts, as booleans, the relation the answer gave still decides', async () => {
  const { result, questions } = await sort([
    { company: 'Northwind Analytics', evidence_url: software.url, signal: 'Software company', buyer_fit: true, is_competitor: true, competitive_relation: 'same_category', requested_kind: true, sells_offer: 'false' },
    { company: 'Pipeline Outbound', evidence_url: agency.url, signal: 'Agency', buyer_fit: true, is_competitor: false, competitive_relation: 'unknown', sells_offer: false },
  ])
  assert.ok(result.sorting)
  assert.equal(result.sorting.accepted, 0)
  assert.deepEqual(result.sorting.cut, { not_end_buyer: 2 * questions.length })
})

test('the requested kind still has to fit the brief', async () => {
  const { result, questions } = await sort([
    { company: 'Northwind Analytics', evidence_url: software.url, signal: 'Software company outside the size the offer serves', buyer_fit: false, is_competitor: true, competitive_relation: 'same_category', requested_kind: true, sells_offer: false },
  ])
  assert.ok(result.sorting)
  assert.equal(result.sorting.accepted, 0)
  assert.deepEqual(result.sorting.cut, { not_a_fit: questions.length })
})

test('an employer of the kind the request asks for is kept the same way when people are searched first', () => {
  const line = profileLine({ url: 'https://www.linkedin.com/in/fixture-founder', title: 'Rae Fixture - Founder - Northwind Analytics' })!
  const kinds = ['Series A software companies']
  const prompt = employerFitPrompt([line], { brief: 'Founders of Series A software companies in Toronto', offer: 'Outbound marketing for B2B software firms', buyer_types: kinds, rival_types: ['outbound marketing agencies'], location: 'Toronto, Ontario, Canada' })
  assert.ok(prompt.includes('requested_kind') && prompt.includes('sells_offer'), 'the employer question asks both facts')
  const answer = (sells_offer: boolean) => throughGateway([{ company: 'Northwind Analytics', evidence_url: line.url, signal: 'Software company', buyer_fit: true, is_competitor: true, competitive_relation: 'same_category', entity: 'single_organisation', requested_kind: true, sells_offer }])
  assert.deepEqual(fittingPeople(answer(false), [line], kinds), [line])
  assert.deepEqual(fittingPeople(answer(true), [line], kinds), [], 'it sells what the offer sells')
  assert.deepEqual(fittingPeople(answer(false), [line], []), [], 'a plan with no buyer kinds')
})

test('a people search keeps the employer of the requested kind that the answer called a rival', async () => {
  const realFetch = globalThis.fetch, agent = process.env.DAZL_BUYER_RESEARCH_AGENT
  // Profiles are searched first only with the research agent on, which the gateway allows on a subscription.
  delete process.env.DAZL_BUYER_RESEARCH_AGENT
  const profile = { url: 'https://www.linkedin.com/in/fixture-founder', title: 'Rae Fixture - Founder - Northwind Analytics | LinkedIn', snippet: 'Northwind Analytics is a Series A software company in Toronto.' }
  const employerAnswers: number[] = []
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...gatewayContract, subscription_auth: true })
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, q.startsWith('site:linkedin.com/in') ? [profile] : []])))
    if (body.response_kind === 'buyer_company_plan') return Response.json({ response: JSON.stringify({ seller_category: 'outbound marketing', buyer_types: ['Series A software companies'], buyer_contacts: ['Founder'], location: 'Toronto, Ontario, Canada', search_queries: ['Series A software companies Toronto'], rival_types: ['outbound marketing agencies'] }) })
    if (body.response_kind === 'buyer_candidates' && body.prompt.includes('\nITEMS: ')) {
      employerAnswers.push(1)
      return Response.json({ response: JSON.stringify(throughGateway([{ company: 'Northwind Analytics', evidence_url: profile.url, signal: 'Series A software company', buyer_fit: true, is_competitor: true, competitive_relation: 'same_category', entity: 'single_organisation', requested_kind: true, sells_offer: false }])) })
    }
    return Response.json({ response: JSON.stringify({ candidates: [] }) })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'Founders of Series A software companies in Toronto', offer: 'Outbound marketing for B2B software firms' }, { readPage: async () => null, apiKey: 'fixture' }))
    assert.equal(employerAnswers.length, 1, 'the employer was asked about once')
    assert.ok(result.sorting)
    assert.equal(result.sorting.cut.people_not_a_fit, undefined, JSON.stringify(result.sorting.cut))
  } finally { globalThis.fetch = realFetch; process.env.DAZL_BUYER_RESEARCH_AGENT = agent }
})
