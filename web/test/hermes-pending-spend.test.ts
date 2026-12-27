import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { runWithScanSpend, scanCapConfig, scanSpendCalls } from '../lib/scan/spend-cap.ts'

process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.DAZL_GATEWAY_OUTAGE_WAIT_MS = '0' // these tests count every request to the gateway; waiting for a restart has its own (test/gateway-restart-2124.test.ts)
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const gatewayContract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const tenant = 'f'.repeat(32)

for (const mode of ['pending-health', 'pending-retry', 'gateway-health', 'gateway-retry', 'write-health', 'write-retry'] as const) {
  bothEngines(`Hermes stops ${mode} while an uncertain settlement is in flight`, async ({ db }) => {
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [mode, tenant, 'Seller', 'food', 'Toronto'])
    const durable = mode.startsWith('pending-')
    const writeFailure = mode.startsWith('write-')
    const health = mode.endsWith('-health')
    const realFetch = globalThis.fetch
    let announce!: () => void, resume!: () => void
    const settling = new Promise<void>(resolve => { announce = resolve })
    const released = new Promise<void>(resolve => { resume = resolve })
    let settlingCount = 0, probes = 0, calls = 0
    // #2726: hold the first ledger write open until the sibling releases its reservation. The sibling must stop before dispatch, not wait for persistence.
    const observed: typeof db = {
      ...db,
      async run(sql, params) {
        if (durable && sql.includes("SET reason = 'maybe_billed'")) {
          announce()
          await released
        }
        return db.run(sql, params)
      },
      async tx(body, isolation) {
        if (calls) settlingCount++
        if (writeFailure && calls && settlingCount <= 2) {
          // Resume health after both writes reject and the attempt is marked uncertain.
          if (settlingCount === 2) setImmediate(announce)
          throw new Error('simulated ledger failure')
        }
        if (durable) {
          if (settlingCount === 1) resume()
        } else if (!writeFailure && settlingCount === 1) {
          announce()
          await released
        } else if (settlingCount === 2) resume()
        return db.tx(body, isolation)
      },
    }
    globalThis.fetch = async input => {
      const url = new URL(String(input))
      if (url.pathname === '/health') {
        if (++probes === 2 && health) await settling
        return Response.json(gatewayContract)
      }
      calls++
      if (!health && calls === 1) {
        return Response.json({ error: 'completion_unavailable' }, { status: 502 })
      }
      if (writeFailure) return Response.json({ model: gatewayContract.model, usage: { prompt_tokens: 100, completion_tokens: 20 }, response: '{}' })
      // A native provider call may have landed, even when the gateway
      // itself returned an HTTP response. Keep that reservation and stop.
      if (mode.startsWith('gateway-')) return Response.json({ error: 'accounting_uncertain' }, { status: 502 })
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset after dispatch'), { code: 'ECONNRESET' }) })
    }
    try {
      const result = await runWithScanSpend({ db: observed, jobId: mode, tenantId: tenant, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: 1 },
        () => runHermesDiscovery({ query: 'bread seller Toronto' }, { apiKey: 'HERMES_FIXTURE', maxUsd: 1 }))
      assert.equal(result.stop, 'error')
      assert.equal(calls, health ? 1 : 2)
      const rows = await scanSpendCalls(db, mode, tenant)
      assert.equal(rows.length, 2)
      const [held, ...others] = rows.filter(r => r.status !== 'settled')
      assert.deepEqual(others, [])
      assert.deepEqual([held?.status, held?.actual_usd], [writeFailure || durable ? 'reserved' : 'kept', null])
      if (durable) assert.equal(held.reason, 'maybe_billed')
      assert.ok(rows.some(r => r.status === 'settled' && r.actual_usd === 0))
    } finally { resume(); globalThis.fetch = realFetch }
  })
}
