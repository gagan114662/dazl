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

// Prod 2026-12-15, "Independent dental clinics in Halifax, Nova Scotia" twice on the test account: 19 searches, about 74 pages,
// readable answers, and 0 companies, with nothing in the run report to say why. The search's own result now carries how the
// company-picking step went: companies proposed, proposals naming a page outside their batch, and why each was cut.
const clinic = { title: 'Harbourside Dental', url: 'https://harbourside.fixture.test/', snippet: 'Harbourside Dental, 1 Spring Garden Rd, Halifax, NS. Family dentistry.' }
const supplier = { title: 'Maritime Dental Supply', url: 'https://mds.fixture.test/', snippet: 'Maritime Dental Supply sells equipment to clinics.' }

async function run(answers: unknown[], onLeadVerified?: () => Promise<void>) {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(gatewayContract)
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, [clinic, supplier]])))
    calls++
    if (calls === 1) return Response.json({ response: JSON.stringify({ seller_category: 'web design', buyer_types: ['dental clinics'], buyer_contacts: ['Owner'], location: 'Halifax, Nova Scotia, Canada', search_queries: ['dental clinics Halifax'] }) })
    const answer = answers[Math.min(calls - 2, answers.length - 1)]
    return Response.json({ response: typeof answer === 'string' ? answer : JSON.stringify(answer) })
  }
  try {
    return await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'Independent dental clinics in Halifax, Nova Scotia', offer: 'Web design' }, { readPage: async () => null, apiKey: 'fixture', ...(onLeadVerified ? { onLeadVerified } : {}) }))
  } finally { globalThis.fetch = realFetch }
}

test('a search that ends with no companies says how many were proposed and why each was cut', async () => {
  const result = await run([{ candidates: [
    { company: 'Harbourside Dental', evidence_url: clinic.url, signal: 'Dental clinic', buyer_fit: false, is_competitor: false, competitive_relation: 'end_buyer' },
    { company: 'Maritime Dental Supply', evidence_url: supplier.url, signal: 'Supplier', buyer_fit: false, is_competitor: true, competitive_relation: 'same_category' },
    { company: 'Somewhere Else Dental', evidence_url: 'https://not-in-this-batch.fixture.test/', signal: 'Dental clinic', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
  ] }])
  assert.equal(result.leads.length, 0)
  assert.equal(result.note, 'No supported buyers found')
  assert.ok(result.sorting, 'the result carries the company-picking counts')
  assert.equal(result.sorting.batches, 1)
  assert.equal(result.sorting.unreadable, 0)
  assert.equal(result.sorting.proposed, 3)
  assert.equal(result.sorting.off_list, 1)
  assert.equal(result.sorting.accepted, 0)
  assert.deepEqual(result.sorting.cut, { not_a_fit: 1, not_end_buyer: 1 })
})

test('an answer that is not readable JSON is counted, not dropped silently', async () => {
  const result = await run(['Sorry, I cannot help with that.'])
  assert.equal(result.leads.length, 0)
  assert.ok(result.sorting, 'the result carries the company-picking counts')
  assert.equal(result.sorting.batches, 0)
  assert.ok(result.sorting.unreadable >= 1, JSON.stringify(result.sorting))
})

test('a search that finds companies counts them as passed on', async () => {
  const result = await run([{ candidates: [
    { company: 'Harbourside Dental', evidence_url: clinic.url, signal: 'Dental clinic in Halifax', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
  ] }])
  assert.ok(result.sorting, 'the result carries the company-picking counts')
  assert.equal(result.sorting.accepted, 1)
  assert.equal(result.sorting.proposed, 1)
})

// CodeRabbit on #2227: a search that stops on an error after the company-picking step ran (the run report's error path,
// runner.ts) must still say how that step went, or the counts are lost exactly when a run needs explaining.
test('a search that stops on an error after picking companies still carries the counts', async () => {
  const result = await run([{ candidates: [
    { company: 'Harbourside Dental', evidence_url: clinic.url, signal: 'Dental clinic in Halifax', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
  ] }], async () => { throw new Error('lead_store_failed') })
  assert.equal(result.stop, 'error')
  assert.ok(result.sorting, 'the error result carries the company-picking counts')
  assert.equal(result.sorting.batches, 1)
  assert.equal(result.sorting.proposed, 1)
  assert.equal(result.sorting.accepted, 1)
})
