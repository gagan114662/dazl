import assert from 'node:assert/strict'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { withChatgptTest } from '../lib/llm/chatgpt-test.ts'
import { subscriptionProvider } from '../lib/llm/subscription-provider.ts'
import { reserveScanSpend, runWithScanSpend, scanCapConfig, scanSpendCalls, unitCostUsd } from '../lib/scan/spend-cap.ts'
import { bothEngines } from './helpers/engines.ts'
import { CONTRACT, costing, gatewayEnv, withEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

gatewayEnv()
publicDns()
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const tenant = 'a'.repeat(32), jobId = 'subscription-spend'
const cap = scanCapConfig({})
const price = unitCostUsd('clay.lookup', 1, {})

for (const [mode, expected] of [['subscription', 13], ['api_key', 8]] as const) {
  bothEngines(`#2726 ${mode} admits ${expected} of the 22 lookup reservations`, async ({ db }) => {
    await db.run('INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [jobId, tenant, 'Fixture', 'Catering', 'Oakville', 'running', 1])
    const fetchImpl: typeof fetch = async url => {
      if (String(url).endsWith('/health')) return Response.json(CONTRACT)
      const [call] = await scanSpendCalls(db, jobId, tenant)
      assert.equal(call.status, 'reserved')
      return Response.json({ model: CONTRACT.model, response: 'A rewritten draft', usage: costing(1.30) })
    }
    const env = { DAZL_MODEL_ACCESS: mode, DAZL_HERMES_SEARCH: '1', HERMES_GATEWAY_URL: 'http://127.0.0.1:48911',
      DAZL_HERMES_GATEWAY_TOKEN: 'fixture-link-token' }
    await withEnv(env, () => runWithScanSpend({ db, jobId, tenantId: tenant, attempt: 1, cap, accountLimits: null }, async () => {
      if (mode === 'subscription') {
        await subscriptionProvider.completeDetailed!('', 'Draft a response', fetchImpl, 600)
      } else {
        const hold = await reserveScanSpend('llm.anthropic', () => 1.30)
        await hold!.settle(1.30)
      }
      let count = 0
      for (let i = 0; i < 22; i++) {
        try {
          const hold = await reserveScanSpend('clay.lookup', () => price)
          await hold!.settle(price)
          count++
        } catch (error) {
          assert.ok(error instanceof SpendRefused)
          assert.equal(error.reason, 'over_cap')
          break
        }
      }
      assert.equal(count, expected)
    }))
  })
}

for (const [mode, expected] of [['subscription', 0], ['api_key', 0.12]] as const) {
  bothEngines(`#2726 ${mode} preserves the model ceiling independently of ledger settlement`, async ({ db }) => {
    await db.run('INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [jobId, tenant, 'Fixture', 'Catering', 'Oakville', 'running', 1])
    const stub = world({ companies: 1, usage: () => costing(0.12) })
    const realFetch = globalThis.fetch
    globalThis.fetch = stub.fetch
    try {
      await withEnv({ DAZL_MODEL_ACCESS: mode }, () => runWithScanSpend({ db, jobId, tenantId: tenant, attempt: 1, cap, accountLimits: null }, async () => {
        const search = await runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' },
          { apiKey: 'test-only', maxUsd: 0.16, readPage: stub.readPage })
        assert.ok(Math.abs(search.usage.usd - 0.12) < 0.00001)
        assert.equal(stub.calls.length, 1)
        const calls = (await scanSpendCalls(db, jobId, tenant)).filter(call => call.status === 'settled' && call.kind === 'llm.anthropic')
        assert.equal(calls.length, 1)
        assert.ok(Math.abs(calls[0].actual_usd! - expected) < 0.00001)
      }))
    } finally { globalThis.fetch = realFetch }
  })
}

for (const kind of ['missing model', 'unreadable reply', 'non-object reply', 'unreadable envelope', 'unreadable handover envelope', 'embedded refusal'] as const) {
  bothEngines(`#2726 subscription keeps the reserve for a ${kind}`, async ({ db }) => {
    await db.run('INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [jobId, tenant, 'Fixture', 'Catering', 'Oakville', 'running', 1])
    const handover = kind === 'unreadable handover envelope'
    const stub = world({ companies: 1, onModel: call => {
      if (call.kind === 'buyer_venues') return undefined
      if (kind.endsWith('envelope')) return new Response('{broken', { status: 200 })
      return Response.json({
        model: kind === 'missing model' ? undefined : CONTRACT.model,
        usage: costing(0.12),
        response: kind === 'unreadable reply' ? 'not valid JSON' : kind === 'non-object reply' ? 'null' : kind === 'embedded refusal' ? '{"error":"refused"}' : '{}',
      })
    } })
    const realFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      if (handover && new URL(String(input)).hostname === 'hermes.fixture.test') {
        if (String(input).endsWith('/health')) return Response.json({ ...CONTRACT, codex_test: true, plan_handover: true })
        assert.equal(JSON.parse(String(init?.body)).transport, 'plans')
      }
      return stub.fetch(input, init)
    }
    try {
      const reason = kind === 'embedded refusal' ? 'provider_rejected' : 'accounting_uncertain'
      await withEnv({ DAZL_MODEL_ACCESS: undefined, DAZL_CHATGPT_TEST_USERS: handover ? tenant : undefined }, () => withChatgptTest(tenant, () => runWithScanSpend({ db, jobId, tenantId: tenant, attempt: 1, cap, accountLimits: null }, async () => {
        await runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' },
          { apiKey: 'test-only', maxUsd: 0.5, readPage: stub.readPage })
        assert.ok(stub.calls.some(call => call.kind === 'buyer_company_plan'))
        assert.ok(stub.calls.every(call => call.kind === 'buyer_company_plan' || call.kind === 'buyer_venues'))
        const modelRows = (await scanSpendCalls(db, jobId, tenant)).filter(call => call.kind === 'llm.anthropic' && call.status === 'kept')
        assert.equal(modelRows.length, 1)
        assert.equal(modelRows[0].status, 'kept')
        assert.equal(modelRows[0].actual_usd, null)
        assert.ok(modelRows[0].reserve_usd > 0)
        await assert.rejects(() => reserveScanSpend('clay.lookup', () => price),
          (error: unknown) => error instanceof SpendRefused && error.reason === reason)
      })))
    } finally { globalThis.fetch = realFetch }
  })
}

bothEngines('#2726 a drafted refusal cannot free its reservation or admit another paid call', async ({ db }) => {
  await db.run('INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [jobId, tenant, 'Fixture', 'Catering', 'Oakville', 'running', 1])
  const fetchImpl: typeof fetch = async url => String(url).endsWith('/health')
    ? Response.json(CONTRACT)
    : Response.json({ model: CONTRACT.model, response: 'Cannot respond.', usage: costing(0.01), stop_reason: 'refusal' })
  const env = { DAZL_MODEL_ACCESS: undefined, DAZL_HERMES_SEARCH: '1' }
  await withEnv(env, () => runWithScanSpend({ db, jobId, tenantId: tenant, attempt: 1, cap, accountLimits: null }, async () => {
    await assert.rejects(() => subscriptionProvider.completeDetailed!('', 'Draft a response', fetchImpl, 600), /subscription_link_unreadable/)
    const [call] = await scanSpendCalls(db, jobId, tenant)
    assert.equal(call.status, 'kept')
    assert.equal(call.actual_usd, null)
    await assert.rejects(() => reserveScanSpend('clay.lookup', () => price),
      (error: unknown) => error instanceof SpendRefused && error.reason === 'accounting_uncertain')
  }))
})

bothEngines('#2726 malformed optional cache usage keeps the subscription hold', async ({ db }) => {
  await db.run('INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [jobId, tenant, 'Fixture', 'Catering', 'Oakville', 'running', 1])
  const fetchImpl: typeof fetch = async url => String(url).endsWith('/health')
    ? Response.json(CONTRACT)
    : Response.json({ model: CONTRACT.model, response: 'Fixture answer', usage: { ...costing(0.01), cache_creation_input_tokens: '50000' } })
  const env = { DAZL_MODEL_ACCESS: undefined, DAZL_HERMES_SEARCH: '1' }
  await withEnv(env, () => runWithScanSpend({ db, jobId, tenantId: tenant, attempt: 1, cap, accountLimits: null }, async () => {
    await assert.rejects(() => subscriptionProvider.completeDetailed!('', 'Draft a response', fetchImpl, 600), /subscription_link_usage_unknown/)
    const [call] = await scanSpendCalls(db, jobId, tenant)
    assert.equal(call.status, 'kept')
    assert.equal(call.actual_usd, null)
    assert.ok(call.reserve_usd > 0)
    await assert.rejects(() => reserveScanSpend('clay.lookup', () => price),
      (error: unknown) => error instanceof SpendRefused && error.reason === 'accounting_uncertain')
  }))
})
