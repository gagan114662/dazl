import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { runWithScanSpend, scanCapConfig, scanSpendCalls } from '../lib/scan/spend-cap.ts'

process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const gatewayContract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const tenant = 'f'.repeat(32)
const plan = { seller_category: 'bread seller', buyer_types: ['offices'], buyer_contacts: ['Office manager'], location: 'Toronto', search_queries: ['office catering buyers in Toronto'] }
for (const mode of ['funded', 'no-room', 'discovery-ceiling', 'unknown-usage', 'transport-uncertain'] as const) {
  bothEngines(`Hermes model ledger: ${mode}`, async ({ db }) => {
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [mode, tenant, 'Seller', 'food', 'Toronto'])
    const realFetch = globalThis.fetch
    let modelCalls = 0, searchCalls = 0
    globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/health') return Response.json(gatewayContract)
      const url = new URL(String(input)), body = JSON.parse(String(init?.body))
      if (url.hostname === 'search.fixture.test') { searchCalls++; return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, [{ title: 'Northstar Offices', url: 'https://offices.fixture.test/catering', snippet: 'Northstar Offices orders breakfast catering.' }]]))) }
      assert.equal(url.hostname, 'hermes.fixture.test')
      const rows = await scanSpendCalls(db, mode, tenant)
      assert.equal(rows.filter(r => r.status === 'reserved').length, 1, 'one durable reservation precedes this dispatch')
      assert.equal(rows.length, modelCalls + 1, 'each dispatch has its own ledger row, independent of equal-timestamp ordering')
      modelCalls++
      if(mode==='transport-uncertain')throw new TypeError('connection lost')
      return Response.json({ model: 'claude-sonnet-4-6', ...(mode === 'unknown-usage' ? {} : { usage: { prompt_tokens: 100, completion_tokens: 20 } }), response: JSON.stringify(modelCalls === 1 ? plan : [{ company: 'Northstar Offices', evidence_url: 'https://offices.fixture.test/catering', signal: 'Orders office catering', buyer_fit: true, is_competitor: false, competitive_relation:'end_buyer' }]) })
    }
    try {
      const result = await runWithScanSpend({ db, jobId: mode, tenantId: tenant, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: mode === 'no-room' ? 0.000001 : 1 }, () => runHermesDiscovery({ query: 'bread seller Toronto' }, { readPage:async()=>null, apiKey: 'HERMES_FIXTURE', maxUsd: mode === 'discovery-ceiling' ? 0.000001 : 1 }))
      const rows = await scanSpendCalls(db, mode, tenant)
      if (mode === 'funded') {
        assert.equal(result.stop, 'end_turn', result.note ?? '')
        assert.equal(modelCalls, 2)
        assert.equal(searchCalls, 2, 'discovery and the bounded source-verification lookup both run')
        assert.deepEqual(result.leads.map(l => l.company), ['Northstar Offices'])
        assert.equal(rows.length, 2)
        assert.ok(rows.every(r => r.status === 'settled' && r.actual_usd !== null && r.actual_usd > 0))
        assert.equal(result.usage.requests, 2)
        assert.equal(result.usage.usd, rows.reduce((sum, r) => sum + (r.actual_usd ?? 0), 0))
      } else if ((mode === 'no-room' || mode === 'discovery-ceiling')) {
        assert.equal(modelCalls, 0)
        assert.equal(searchCalls, 0)
        assert.equal(result.stop, 'error')
      } else {
        assert.equal(modelCalls, 1, 'unknown billing must stop before another call')
        assert.equal(searchCalls, 0)
        assert.equal(result.stop, 'error')
        assert.equal(rows.length, 1)
        assert.equal(rows[0].status, 'kept')
        assert.ok(rows[0].reserve_usd > 0)
        assert.equal(rows[0].actual_usd, null)
        if(mode==='transport-uncertain')assert.equal(result.failure?.message,'accounting_uncertain')
      }
    } finally { globalThis.fetch = realFetch }
  })
}
