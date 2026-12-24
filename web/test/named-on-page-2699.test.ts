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

// The gateway holds every buyer_candidates answer to its schema (ops/hermes_buyer_gateway.py), which allows no other field.
const schema = JSON.parse(execFileSync('python3', ['-I', '-c', 'import json,sys; sys.path.insert(0, sys.argv[1]); import hermes_buyer_gateway as g; print(json.dumps(g.SCHEMAS["buyer_candidates"]))', fileURLToPath(new URL('../../ops', import.meta.url))], { encoding: 'utf8' }))
const allowed = Object.keys(schema.properties.candidates.items.properties)
const throughGateway = (candidates: Record<string, unknown>[]) => ({ candidates: candidates.map(c => Object.fromEntries(Object.entries(c).filter(([k]) => allowed.includes(k)))) })

// #2699, live (TrajectDB trace d079b82b803fe87eb25e1d3f17645bdc, the loop's SaaS request): 56 companies proposed, 1 accepted, 29 cut
// as not end buyers, most of them the publisher of a list, directory, news story or firm's article about companies. The companies
// those pages name were never proposed. Here a firm's deal story names a requested company and a rival; sorting first proposes the firm.
const story = { title: 'Deal roundup: Series A rounds closed by Toronto software companies', url: 'https://counsel.fixture.test/insights/series-a-roundup', snippet: 'Our team advised on three Series A rounds this quarter.' }
const storyText = [
  'Deal roundup: Series A rounds closed by Toronto software companies',
  'Harbour Counsel LLP advised on three Series A financings this quarter.',
  'Northwind Analytics, a Toronto finance software company, closed a US$12 million Series A led by a Canadian fund and is hiring engineers.',
  'Pipeline Outbound, a lead generation agency for B2B software companies, opened a second Toronto office.',
].join('\n')
const firm = { company: 'Harbour Counsel LLP', evidence_url: story.url, signal: 'Law firm that advised on Series A rounds', buyer_fit: true, is_competitor: false, competitive_relation: 'unknown', entity: 'single_organisation', requested_kind: false, sells_offer: false }
const named = { company: 'Northwind Analytics', evidence_url: story.url, signal: 'Toronto finance software company that closed a Series A and is hiring engineers', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer', entity: 'single_organisation', requested_kind: true, sells_offer: false }
const rival = { company: 'Pipeline Outbound', evidence_url: story.url, signal: 'Lead generation agency for software companies', buyer_fit: true, is_competitor: true, competitive_relation: 'same_category', entity: 'single_organisation', requested_kind: false, sells_offer: true }

const evidenceOf = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf('\nEVIDENCE: ') + '\nEVIDENCE: '.length)) as { url: string; already_judged?: string[] }[]

// first: the answer to the first sorting question about the story; again: the answer to any later one.
// agent: the research agent researches the companies sorting keeps, as on the live release; it runs on a subscription only.
async function search(first: Record<string, unknown>[], again: Record<string, unknown>[], pageText: string | null, agent = false) {
  const realFetch = globalThis.fetch, mode = process.env.DAZL_BUYER_RESEARCH_AGENT
  const questions: string[] = [], research: string[] = [], logged: Record<string, unknown>[] = []
  const realInfo = console.info
  console.info = (...args: unknown[]) => { if (typeof args[0] === 'string' && args[0].startsWith('{')) logged.push(JSON.parse(args[0])); realInfo(...args) }
  if (agent) delete process.env.DAZL_BUYER_RESEARCH_AGENT
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...gatewayContract, subscription_auth: agent })
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, [story]])))
    if (body.response_kind === 'buyer_research_turn') research.push(body.prompt)
    if (body.response_kind === 'buyer_plan' || body.response_kind === 'buyer_company_plan') return Response.json({ response: JSON.stringify({ seller_category: 'outbound marketing', buyer_types: ['Series A SaaS companies'], buyer_contacts: ['Head of Marketing'], location: 'Toronto, Ontario, Canada', search_queries: ['Series A SaaS companies Toronto hiring'], rival_types: ['outbound marketing agencies', 'lead generation agencies'] }) })
    if (body.response_kind === 'buyer_candidates') {
      questions.push(body.prompt)
      return Response.json({ response: JSON.stringify(throughGateway(questions.length === 1 ? first : again)) })
    }
    return Response.json({ response: JSON.stringify({ candidates: [] }) })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'Series A SaaS companies in Toronto that are hiring', offer: 'Outbound marketing for B2B software firms' },
      { readPage: async url => pageText && url === story.url ? { url, title: story.title, text: pageText, page_age: null } : null, apiKey: 'fixture' }))
    return { result, questions, research, done: logged.find(line => line.type === 'buyer_discovery_complete') }
  } finally { globalThis.fetch = realFetch; console.info = realInfo; process.env.DAZL_BUYER_RESEARCH_AGENT = mode }
}

test('a read page whose own organisation is not a buyer is asked about again, and the company it names is researched', async () => {
  const { result, questions, done } = await search([firm], [firm, named, rival], storyText)
  assert.equal(questions.length, 2, 'the story was asked about twice, and no more')
  assert.ok(!questions[0].includes('already_judged'), 'a first question is asked as before')
  assert.ok(questions[1].split('\nBRIEF: ')[0].includes('already_judged'), 'the second question says what already_judged means')
  assert.deepEqual(evidenceOf(questions[0]).map(row => row.already_judged), [undefined])
  assert.deepEqual(evidenceOf(questions[1]).map(row => [row.url, row.already_judged]), [[story.url, ['Harbour Counsel LLP']]], 'the second question names what was judged from the page')
  assert.ok(result.sorting)
  // The firm given again in the second answer is not proposed twice; the rival the story names is cut by the same rule as the firm.
  assert.equal(result.sorting.proposed, 3)
  assert.deepEqual(result.sorting.cut, { not_end_buyer: 2 })
  assert.equal(result.sorting.accepted, 1)
  assert.deepEqual(result.leads.map(l => l.company), ['Northwind Analytics'])
  // The search's own record counts the story as one page read, though it was put to the sorting question twice.
  assert.equal(done?.readable_pages, 1)
})

test('a page the search could not read is not asked about again', async () => {
  const { result, questions } = await search([firm], [named], null)
  assert.equal(questions.length, 1)
  assert.ok(result.sorting)
  assert.deepEqual(result.sorting.cut, { not_end_buyer: 1 })
  assert.equal(result.leads.length, 0)
})

test('a page whose organisation sorting kept is not asked about again', async () => {
  const { result, questions } = await search([named], [rival], storyText)
  assert.equal(questions.length, 1)
  assert.ok(result.sorting)
  assert.deepEqual(result.sorting.cut, {})
  assert.equal(result.sorting.accepted, 1)
})

test('with the research agent, the company the page names is the one researched', async () => {
  const { result, questions, research } = await search([firm], [firm, named, rival], storyText, true)
  assert.equal(questions.length, 2)
  assert.ok(result.sorting)
  assert.equal(result.sorting.accepted, 1)
  // Each research question names its company on its BUYER line (buyer-research-agent.ts).
  const researched = new Set(research.filter(prompt => prompt.includes('\nBUYER: ')).map(prompt => JSON.parse(prompt.slice(prompt.indexOf('\nBUYER: ') + '\nBUYER: '.length).split('\n')[0]).company))
  assert.deepEqual([...researched], ['Northwind Analytics'])
})
