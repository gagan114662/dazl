import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { runWithScanSpend, scanCapConfig, scanSpendCalls } from '../lib/scan/spend-cap.ts'
import { withChatgptTest } from '../lib/llm/chatgpt-test.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// The operator's ChatGPT test route bills nothing per question (the gateway answers a transport=codex request only with
// `codex exec` on the flat plan, never with Claude). So a question on it that never came back, from a dropped tunnel or a
// gateway restart, cost nothing for certain: it settles at $0 and loses that one company instead of ending the whole
// search. Off the route the same drop still ends the search accounting_uncertain.
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

const plan = { seller_category: 'bread seller', buyer_types: ['offices'], buyer_contacts: ['Office manager'], location: 'Toronto', search_queries: ['office catering buyers in Toronto'], buyer_kind: 'organisations', request_queries: [] }
const firm = (name: string, host: string) => {
  const evidence = `https://${host}/catering`, quote = `${name} orders breakfast catering for its Toronto office.`
  return { name, host, evidence, quote, record: { canonical_company: name, domain: host, person: 'Dana Ruiz', title: 'Office Manager', person_source_url: evidence, email: `dana.ruiz@${host}`, email_source_url: evidence, evidence_url: evidence, evidence_quote: quote, signal: quote, why: 'Breakfast catering for its office.', located_in: 'Toronto', area: 'in_named_place', competitive_relation: 'end_buyer', status: 'complete' } }
}
const dropped = firm('Dropped Offices', 'dropped.fixture.test'), kept = firm('Northstar Offices', 'offices.fixture.test')
const firms = [dropped, kept]

for (const mode of ['test-account', 'customer'] as const) {
  bothEngines(`a question that never came back: ${mode}`, async ({ db }) => {
    const user = mode === 'customer' ? 'c'.repeat(32) : 'f'.repeat(32)
    const old = process.env.DAZL_CHATGPT_TEST_USERS
    process.env.DAZL_CHATGPT_TEST_USERS = 'f'.repeat(32)
    const job = 'drop-' + mode
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [job, user, 'Seller', 'food', 'Toronto'])
    const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true, codex_test: true }
    const realFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/health') return Response.json(contract)
      const body = JSON.parse(String(init?.body))
      if (url.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, firms.map(f => ({ title: f.name, url: f.evidence, snippet: f.quote }))])))
      if (body.response_kind === 'buyer_research_turn' && body.prompt.includes(dropped.name)) throw new TypeError('fetch failed')
      const codex = body.transport === 'codex'
      const answer = body.response_kind === 'buyer_company_plan' ? plan : body.response_kind === 'buyer_venues' ? { venues: [] }
        : body.response_kind === 'buyer_candidates' ? { candidates: firms.map(f => ({ company: f.name, evidence_url: f.evidence, signal: f.quote, buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' })) }
        : body.prompt.includes("action:'search'") ? { action: 'finish', record: kept.record } : kept.record
      return Response.json({ model: codex ? 'chatgpt-codex' : 'claude-sonnet-4-6', usage: codex ? { input_tokens: 0, output_tokens: 0 } : { input_tokens: 100, output_tokens: 20 }, response: JSON.stringify(answer) })
    }
    try {
      const page = async (u: string) => { const f = firms.find(x => x.evidence === u); return f ? { url: u, title: f.name, text: `${f.name}. Dana Ruiz, Office Manager. dana.ruiz@${f.host}. ${f.quote}`, page_age: null } : null }
      const result = await withChatgptTest(user, () => runWithScanSpend({ db, jobId: job, tenantId: user, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: 1 }, () => runHermesDiscovery({ query: 'bread seller Toronto' }, { readPage: page, apiKey: 'HERMES_FIXTURE', maxUsd: 1 })))
      const rows = await scanSpendCalls(db, job, user)
      if (mode === 'test-account') {
        assert.equal(result.stop, 'end_turn', result.note ?? '')
        assert.deepEqual(result.leads.map(l => l.company), ['Northstar Offices'], 'the other company is still found')
        assert.ok(rows.length > 0 && rows.every(r => r.status === 'settled' && r.actual_usd === 0), 'the lost question settles at $0 like every other one on the plan')
      } else {
        assert.deepEqual(result.leads, [], 'a priced question that never came back still stops the search as an uncertain charge')
        assert.ok(rows.some(r => r.status !== 'settled' || r.actual_usd === null), 'and its charge stays unsettled')
      }
    } finally {
      globalThis.fetch = realFetch
      if (old === undefined) delete process.env.DAZL_CHATGPT_TEST_USERS; else process.env.DAZL_CHATGPT_TEST_USERS = old
    }
  })
}
