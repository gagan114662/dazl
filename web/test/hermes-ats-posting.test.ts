import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { PassThrough } from 'node:stream'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'

process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
process.env.DAZL_SEARCH_PLAN_QUERIES = '3'
process.env.DAZL_SEARCH_QUERIES = '3'
process.env.DAZL_BUYER_RESEARCH_AGENT = '1'
process.env.DAZL_BUYER_QUALIFY = '0'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

// Exercise the production page reader and its hop policy, stubbing only the transports.
async function discover(t: TestContext, urls: string[], replies: Record<string, { record?: unknown, location?: string }>) {
  const hits: string[] = []
  const evidence: Array<{url: string, snippet: string}> = []
  t.mock.method(https, 'request', (target: URL, _options: unknown, receive: (response: PassThrough) => void) => {
    hits.push(target.href)
    const reply = replies[target.href]
    return Object.assign(new EventEmitter(), {
      end() {
        const response = Object.assign(new PassThrough(), {
          statusCode: !reply ? 404 : reply.location ? 302 : 200,
          headers: { 'content-type': 'application/json', location: reply?.location },
        })
        receive(response)
        response.end(JSON.stringify(reply?.record))
      },
      destroy() {},
    })
  })
  const query = 'Software businesses hiring engineers in Anytown'
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    if (url.pathname === '/health') return Response.json({ completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true })
    if (url.hostname === 'search.fixture.test' && init?.method !== 'POST') return new Response('')
    const body = JSON.parse(String(init?.body))
    if (url.hostname === 'search.fixture.test') {
      return Response.json({ [body.queries[0]]: urls.map(url => ({ url, title: 'Vacancy', snippet: 'Indexed clue' })) })
    }
    assert.equal(url.hostname, 'hermes.fixture.test')
    if (body.response_kind === 'buyer_venues') return Response.json({ text: '{"venues":[]}' })
    if (body.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({
      seller_category: 'training provider', buyer_types: ['software businesses'], buyer_contacts: ['Head of engineering'],
      location: 'Anytown', search_queries: ['Anytown software engineer vacancies'],
    }) })
    assert.equal(body.response_kind, 'buyer_candidates')
    evidence.push(...JSON.parse(body.prompt.split('EVIDENCE: ')[1]))
    return Response.json({ text: '{"candidates":[]}' })
  })
  const run = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query, offer: 'Training' }, { apiKey: 'fixture' }))
  assert.equal(run.stop, 'end_turn', run.note ?? '')
  assert.deepEqual(run.leads, [])
  assert.deepEqual(hits.sort(), Object.keys(replies).sort(), 'only the exact permitted requests')
  return new Map(evidence.map(row => [row.url, row.snippet]))
}

test('Hermes reads the exact ATS records and keeps the original posting citations', async t => {
  const id = '1734499c-2282-4616-bc70-7c7b15ce7159'
  const greenhouse = 'https://job-boards.greenhouse.io/widgets/jobs/123?ref=search'
  const lever = `https://jobs.lever.co/widgets/${id}/apply`
  const ashby = `https://jobs.ashbyhq.com/widgets/${id}`
  const evidence = await discover(t, [greenhouse, lever, ashby], {
    'https://boards-api.greenhouse.io/v1/boards/widgets/jobs/123': { record: { id: 123, title: 'Platform engineer' } },
    [`https://api.lever.co/v0/postings/widgets/${id}?mode=json`]: { record: { id, text: 'Data engineer' } },
    'https://api.ashbyhq.com/posting-api/job-board/widgets': { record: { jobs: [{ id, isListed: true, title: 'Systems engineer' }] } },
  })
  assert.match(evidence.get(greenhouse) ?? '', /Platform engineer/)
  assert.match(evidence.get(lever) ?? '', /Data engineer/)
  assert.match(evidence.get(ashby) ?? '', /Systems engineer/)
})

test('Hermes refuses different records on the same API, ordinary off-site redirects and unsafe posting URLs', async t => {
  const posting = 'https://boards.greenhouse.io/widgets/jobs/123'
  const page = 'https://widgets.example/jobs'
  const evidence = await discover(t, [posting, page, 'https://jobs.lever.co:8443/widgets/1734499c-2282-4616-bc70-7c7b15ce7159'], {
    'https://boards-api.greenhouse.io/v1/boards/widgets/jobs/123': { location: '/v1/boards/widgets/jobs/456' },
    [page]: { location: 'https://elsewhere.example/jobs' },
  })
  assert.equal(evidence.get(posting), 'Indexed clue')
  assert.equal(evidence.get(page), 'Indexed clue')
})
