import assert from 'node:assert/strict'
import { withChatgptTest } from '../lib/llm/chatgpt-test.ts'
import { ownerGuarded } from '../lib/llm/owner-guard.ts'
import { anthropicModel, ProviderError } from '../lib/llm/provider.ts'
import { poolRows } from '../lib/llm/spend-pool.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { subscriptionProvider } from '../lib/llm/subscription-provider.ts'
import { type Db } from '../lib/db/client.ts'
import { reserveScanSpend, runWithScanSpend, scanCapConfig, scanSpendCalls, unitCostUsd } from '../lib/scan/spend-cap.ts'
import { bothEngines } from './helpers/engines.ts'
import { CONTRACT, costing, gatewayEnv, withEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

gatewayEnv()
publicDns()
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const tenant = 'a'.repeat(32), jobId = 'subscription-spend'
const price = unitCostUsd('clay.lookup', 1, {})
const query = 'bakery Oakville', offer = 'Office bakery catering'

async function scan(db: Db) {
  await db.run('INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [jobId, tenant, 'Fixture', 'Catering', 'Oakville', 'running', 1])
  return { db, jobId, tenantId: tenant, attempt: 1, cap: scanCapConfig({}), accountLimits: null }
}

for (const [mode, expected] of [['subscription', 0], ['api_key', 0.12]] as const) {
  bothEngines(`#2726 ${mode} preserves the model ceiling independently of ledger settlement`, async ({ db }) => {
    const ctx = await scan(db)
    const stub = world({ companies: 1, usage: () => costing(0.12) })
    const realFetch = globalThis.fetch
    globalThis.fetch = stub.fetch
    try {
      await withEnv({ DAZL_MODEL_ACCESS: mode }, () => runWithScanSpend(ctx, async () => {
        const search = await runHermesDiscovery({ query, offer }, { apiKey: 'test-only', maxUsd: 0.16, readPage: stub.readPage })
        assert.equal(search.usage.usd.toFixed(2), '0.12')
        assert.equal(stub.calls.length, 1)
        const calls = (await scanSpendCalls(db, jobId, tenant)).filter(call => call.status === 'settled' && call.kind === 'llm.anthropic')
        assert.deepEqual(calls.map(call => call.actual_usd?.toFixed(2)), [expected.toFixed(2)])
      }))
    } finally { globalThis.fetch = realFetch }
  })
}

for (const kind of ['missing model', 'unreadable envelope', 'embedded refusal', 'unreadable reply', 'non-object reply'] as const) {
  bothEngines(`#2726 subscription keeps the reserve for a ${kind}`, async ({ db }) => {
    const ctx = await scan(db)
    const stub = world({ companies: 1, onModel: call => {
      if (call.kind !== 'buyer_venues') return
      if (kind === 'unreadable envelope') return new Response('{broken')
      return Response.json({
        model: kind === 'missing model' ? undefined : CONTRACT.model,
        usage: costing(0.12),
        response: kind === 'unreadable reply' ? 'not valid JSON' : kind === 'non-object reply' ? 'null' :
          kind === 'embedded refusal' ? '{"error":"refused"}' : '{"venues":[]}',
      })
    } })
    const realFetch = globalThis.fetch
    globalThis.fetch = stub.fetch
    try {
      await withEnv({ DAZL_MODEL_ACCESS: 'subscription' }, () => runWithScanSpend(ctx, async () => {
        const search = await runHermesDiscovery({ query, offer }, { apiKey: 'test-only', maxUsd: 1, readPage: stub.readPage })
        const modelRows = (await scanSpendCalls(db, jobId, tenant)).filter(call => call.kind === 'llm.anthropic')
        const kept = modelRows.filter(call => call.status === 'kept')
        assert.equal(kept.length, 1)
        assert.equal(kept[0].actual_usd, null)
        assert.ok(kept[0].reserve_usd > 0)
        assert.ok(stub.calls.some(call => call.kind === 'buyer_venues'))
        if (kind === 'missing model' || kind === 'unreadable envelope' || kind === 'embedded refusal') {
          const reason = kind === 'embedded refusal' ? 'provider_rejected' : 'accounting_uncertain'
          assert.equal(search.failure?.message, reason)
          assert.ok(stub.calls.every(call => call.kind === 'buyer_company_plan' || call.kind === 'buyer_venues'))
          await assert.rejects(() => reserveScanSpend('clay.lookup', () => price),
            (error: unknown) => error instanceof SpendRefused && error.reason === reason)
        } else {
          assert.equal(search.stop, 'end_turn')
          assert.deepEqual(search.leads.map(lead => lead.company), stub.companies)
          assert.equal(search.usage.usd.toFixed(3), (0.12 + (stub.calls.length - 1) * 0.003).toFixed(3))
        }
      }))
    } finally { globalThis.fetch = realFetch }
  })
}

for (const handover of [true, false]) {
  bothEngines(`#2726 an unreadable ${handover ? 'mixed-plan' : 'Codex-only'} gateway receipt`, async ({ db }) => {
    const ctx = await scan(db)
    const stub = world({ companies: 1, flatPlan: !handover, onModel: call => call.kind === 'buyer_venues' ? new Response('{broken') : undefined })
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => new URL(String(url)).pathname === '/health'
      ? Promise.resolve(Response.json({ ...CONTRACT, codex_test: true, plan_handover: handover })) : stub.fetch(url, init)
    try {
      const search = await withEnv({ DAZL_CHATGPT_TEST_USERS: tenant, DAZL_MODEL_ACCESS: 'subscription' }, () =>
        withChatgptTest(tenant, () => runWithScanSpend(ctx, () => runHermesDiscovery({ query, offer }, { apiKey: 'test-only', maxUsd: 1, readPage: stub.readPage }))))
      const calls = await scanSpendCalls(db, jobId, tenant)
      const kept = calls.filter(call => call.status === 'kept')
      assert.ok(stub.calls.some(call => call.kind === 'buyer_venues'))
      if (handover) {
        assert.equal(search.failure?.message, 'accounting_uncertain')
        assert.deepEqual(kept.map(call => call.actual_usd), [null])
        assert.ok(kept[0].reserve_usd > 0)
      } else {
        assert.notEqual(search.failure?.message, 'accounting_uncertain')
        assert.equal(kept.length, 0)
        assert.ok(calls.length && calls.every(call => call.status === 'settled' && call.actual_usd === 0))
      }
    } finally { globalThis.fetch = realFetch }
  })
}

for (const [mode, expected] of [['subscription', 0], ['api_key', 0.01]] as const) {
  bothEngines(`#2726 a named account settles a ${mode} answer on both account windows`, async ({ db }) => {
    const provider = mode === 'subscription' ? subscriptionProvider : anthropicModel(CONTRACT.model)
    const reply = 'A rewritten draft'
    const fetchImpl: typeof fetch = async input => {
      if (new URL(String(input)).pathname === '/health') return Response.json(CONTRACT)
      const windows = (await poolRows(db, tenant)).filter(row => Number(row.calls) > 0)
      assert.equal(windows.length, 2)
      assert.ok(windows.every(row => Number(row.reserved_usd) > 0 && Number(row.reported_usd) === 0))
      return Response.json({ model: CONTRACT.model, response: reply, content: [{ type: 'text', text: reply }], usage: costing(0.01) })
    }
    await withEnv({ DAZL_MODEL_ACCESS: mode, DAZL_HERMES_SEARCH: '1', DAZL_RUN_MAX_USD_USERS: `${tenant}:1` }, async () => {
      const result = await ownerGuarded(db, tenant, provider).completeDetailed!('test-only', 'Draft a response', fetchImpl, 600)
      assert.equal(result.text, reply)
      assert.deepEqual(result.usage, costing(0.01))
      const windows = await poolRows(db, tenant)
      const cost = expected.toFixed(2)
      assert.deepEqual(windows.map(row => [Number(row.reserved_usd).toFixed(2), Number(row.reported_usd).toFixed(2)]), [[cost, cost], [cost, cost]])
    })
  })
}

bothEngines('#2726 a drafted refusal cannot free its reservation or admit another paid call', async ({ db }) => {
  const ctx = await scan(db)
  const fetchImpl: typeof fetch = async url => String(url).endsWith('/health')
    ? Response.json(CONTRACT)
    : Response.json({ model: CONTRACT.model, response: 'Cannot respond.', usage: costing(0.01), stop_reason: 'refusal' })
  const env = { DAZL_MODEL_ACCESS: 'subscription', DAZL_HERMES_SEARCH: '1' }
  await withEnv(env, () => runWithScanSpend(ctx, async () => {
    await assert.rejects(() => subscriptionProvider.completeDetailed!('', 'Draft a response', fetchImpl, 600),
      (error: unknown) => error instanceof ProviderError && error.charge === 'rejected')
    const [call] = await scanSpendCalls(db, jobId, tenant)
    assert.deepEqual([call.status, call.actual_usd], ['kept', null])
    assert.ok(call.reserve_usd > 0)
    await assert.rejects(() => reserveScanSpend('clay.lookup', () => price),
      (error: unknown) => error instanceof SpendRefused && error.reason === 'provider_rejected')
  }))
})

bothEngines('#2726 malformed optional cache usage keeps the subscription hold', async ({ db }) => {
  const ctx = await scan(db)
  const fetchImpl: typeof fetch = async url => String(url).endsWith('/health')
    ? Response.json(CONTRACT)
    : Response.json({ model: CONTRACT.model, response: 'Draft reply', usage: { ...costing(0.01), cache_creation_input_tokens: '50000' } })
  await withEnv({ DAZL_MODEL_ACCESS: 'subscription', DAZL_HERMES_SEARCH: '1' }, () => runWithScanSpend(ctx, async () => {
    await assert.rejects(() => subscriptionProvider.completeDetailed!('', 'Draft a response', fetchImpl, 600), /subscription_link_usage_unknown/)
    const [call] = await scanSpendCalls(db, jobId, tenant)
    assert.deepEqual([call.status, call.actual_usd], ['kept', null])
    assert.ok(call.reserve_usd > 0)
    await assert.rejects(() => reserveScanSpend('clay.lookup', () => price),
      (error: unknown) => error instanceof SpendRefused && error.reason === 'accounting_uncertain')
  }))
})
