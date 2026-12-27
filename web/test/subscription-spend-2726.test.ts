import assert from 'node:assert/strict'
import test from 'node:test'
import { withChatgptTest } from '../lib/llm/chatgpt-test.ts'
import { inAccount, ownerGuarded } from '../lib/llm/owner-guard.ts'
import { anthropicModel, ProviderError } from '../lib/llm/provider.ts'
import { poolRows, sharedPool } from '../lib/llm/spend-pool.ts'
import { guardProvider, PooledGuard, SpendGuard, SpendRefused } from '../lib/llm/spend-guard.ts'
import { subscriptionProvider } from '../lib/llm/subscription-provider.ts'
import { DISCOVERY_MODEL_REASON } from '../lib/scan/job-cost.ts'
import { sqliteDb, type Db } from '../lib/db/client.ts'
import { reserveScanSpend, runWithScanSpend, scanCapConfig, scanSpendCalls, unitCostUsd } from '../lib/scan/spend-cap.ts'
import { reapStaleJobs, STALE_RUNNING_S } from '../lib/scan/store.ts'
import { reapStaleJobs as reapStaleJobsDb } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'
import { CONTRACT, costing, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

gatewayEnv()
publicDns()
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { claimKeyedJob, requeueInFlightForShutdown, runJob, trackInFlight } = await import('../lib/scan/runner.ts')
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
        assert.ok(Math.abs(search.usage.usd - 0.12) < 0.00001)
        assert.equal(stub.calls.length, 1)
        const calls = (await scanSpendCalls(db, jobId, tenant)).filter(call => call.status === 'settled' && call.kind === 'llm.anthropic')
        assert.equal(calls.length, 1)
        const actual = calls[0].actual_usd
        if (mode === 'subscription') assert.equal(actual, 0)
        else assert.ok(actual !== null && Math.abs(actual - expected) < 0.00001)
      }))
    } finally { globalThis.fetch = realFetch }
  })
}

for (const kind of ['missing model', 'missing usage', 'zero usage', 'unreadable envelope', 'embedded refusal', 'unreadable reply', 'non-object reply'] as const) {
  bothEngines(`#2726 subscription keeps the reserve for a ${kind}`, async ({ db }) => {
    const ctx = await scan(db)
    const stub = world({ companies: 1, onModel: call => {
      if (call.kind !== 'buyer_venues') return
      if (kind === 'unreadable envelope') return new Response('{broken')
      return Response.json({
        model: kind === 'missing model' ? undefined : CONTRACT.model,
        usage: kind === 'missing usage' ? undefined : kind === 'zero usage' ? { input_tokens: 0, output_tokens: 0 } : costing(0.12),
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
        if (['missing model', 'missing usage', 'zero usage', 'unreadable envelope', 'embedded refusal'].includes(kind)) {
          const reason = kind === 'embedded refusal' ? 'provider_rejected' : 'accounting_uncertain'
          assert.equal(search.failure?.message, reason)
          assert.ok(stub.calls.every(call => call.kind === 'buyer_company_plan' || call.kind === 'buyer_venues'))
          await assert.rejects(() => reserveScanSpend('clay.lookup', () => price),
            (error: unknown) => error instanceof SpendRefused && error.reason === reason)
        } else {
          assert.equal(search.stop, 'end_turn')
          assert.deepEqual(search.leads.map(lead => lead.company), stub.companies)
          assert.ok(Math.abs(search.usage.usd - (0.12 + (stub.calls.length - 1) * 0.003)) < 0.00001)
        }
      }))
    } finally { globalThis.fetch = realFetch }
  })
}

async function assertStaleReceiptStops(db: Db): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  await db.run('UPDATE scan_jobs SET claimed_at = ? WHERE id = ? AND user_id = ?', [now - STALE_RUNNING_S - 60, jobId, tenant])
  await reapStaleJobsDb(db, now)
  const job = await db.get<{ status: string; error: string }>('SELECT status, error FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenant])
  assert.deepEqual([job?.status, job?.error], ['failed', 'accounting_uncertain'])
}

for (const [failure, response] of [
  ['lost subscription body', () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('fixture body reset')) } }))],
  ['uncertain subscription response', () => Response.json({ error: 'accounting_uncertain' }, { status: 502 })],
] as const) bothEngines(`#2726 a ${failure} stays reserved and blocks stale reclaim`, async ({ db }) => {
  const ctx = await scan(db)
  const fetchImpl: typeof fetch = async url => String(url).endsWith('/health') ? Response.json(CONTRACT) : response()
  await withEnv({ DAZL_MODEL_ACCESS: 'subscription', DAZL_HERMES_SEARCH: '1' }, () => runWithScanSpend(ctx, async () => {
    await assert.rejects(() => subscriptionProvider.completeDetailed!('', 'Draft a response', fetchImpl, 600),
      (error: unknown) => error instanceof ProviderError && error.charge === 'uncertain')
    const [call] = await scanSpendCalls(db, jobId, tenant)
    assert.deepEqual([call.status, call.reason, call.actual_usd], ['reserved', 'maybe_billed', null])
    assert.ok(call.reserve_usd > 0)
  }))
  await assertStaleReceiptStops(db)
})

for (const [failure, handover, step, reply, proven] of [
  ['unreadable mixed-plan receipt', true, 'buyer_venues', () => new Response('{broken'), false],
  ['unreadable Codex-only receipt', false, 'buyer_venues', () => new Response('{broken'), false],
  ['mixed-plan completion_unavailable', true, 'buyer_research_turn', () => Response.json({ error: 'completion_unavailable' }, { status: 502 }), false],
  ['mixed-plan codex_turn_timeout', true, 'buyer_research_turn', () => Response.json({ error: 'codex_turn_timeout' }, { status: 504 }), false],
  ['mixed-plan invalid_completion without proof', true, 'buyer_research_turn', () => Response.json({ error: 'invalid_completion' }, { status: 400 }), false],
  ['proven mixed-plan pre-dispatch refusal', true, 'buyer_research_turn', () => Response.json({ error: 'invalid_completion', not_dispatched: true }, { status: 400 }), true],
] as const) {
  bothEngines(`#2726 accounts for a ${failure}`, async ({ db }) => {
    const ctx = await scan(db)
    let replies = 0
    const stub = world({ companies: 1, flatPlan: !handover, onModel: call => call.kind === step && replies++ === 0 ? reply() : undefined })
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, init) => new URL(String(url)).pathname === '/health'
      ? Promise.resolve(Response.json({ ...CONTRACT, codex_test: true, plan_handover: handover })) : stub.fetch(url, init)
    try {
      const search = await withEnv({ DAZL_CHATGPT_TEST_USERS: tenant, DAZL_MODEL_ACCESS: 'subscription' }, () =>
        withChatgptTest(tenant, () => runWithScanSpend(ctx, () => runHermesDiscovery({ query, offer }, { apiKey: 'test-only', maxUsd: 1, readPage: stub.readPage }))))
      const calls = await scanSpendCalls(db, jobId, tenant)
      const kept = calls.filter(call => call.status === 'kept')
      if (handover && !proven) {
        assert.equal(kept.length, 0)
        const unresolved = calls.filter(call => call.status === 'reserved')
        assert.deepEqual(unresolved.map(call => [call.actual_usd, call.reason]), [[null, 'maybe_billed']])
        assert.ok(unresolved[0].reserve_usd > 0)
        assert.equal(search.failure?.message, 'accounting_uncertain')
        await assertStaleReceiptStops(db)
      } else {
        assert.notEqual(search.failure?.message, 'accounting_uncertain')
        assert.equal(kept.length, 0)
        assert.ok(calls.length && calls.every(call => call.status === 'settled' && call.actual_usd === 0))
      }
      if (proven) assert.equal(search.stop, 'end_turn')
      assert.equal(stub.calls.filter(call => call.kind === step).length, proven ? 2 : 1)
    } finally { globalThis.fetch = realFetch }
  })
}

for (const shutdown of [false, true]) {
  test(`#2726 a reclaimed search keeps model room used by a ${shutdown ? 'shutdown-held' : 'settled'} question`, async () => {
    let handedBack: number | undefined
    const stub = world({ companies: 1, usage: () => costing(0.12), onModel: call => {
      if (shutdown && call.n === 1) handedBack = requeueInFlightForShutdown(scan.db)
    } })
    const scan = await scanOf(stub)
    const oldFetch = globalThis.fetch
    globalThis.fetch = stub.fetch
    try {
      const { id, job, db } = scan
      const ctx = { db: sqliteDb(db), jobId: id, tenantId: job.user_id, attempt: job.attempts, cap: scanCapConfig({}), accountLimits: null }
      await withEnv({ DAZL_MODEL_ACCESS: 'subscription', DAZL_HERMES_SEARCH: '1', DAZL_SEARCH_CAP_USD_BY_USER: `${job.user_id}:0.14` }, async () => {
        const untrack = shutdown ? trackInFlight(job) : undefined
        try {
          const first = await runWithScanSpend(ctx, () => runHermesDiscovery({ query, offer }, { apiKey: 'test-only', maxUsd: 0.14, readPage: stub.readPage }))
          if (!shutdown) assert.ok(Math.abs(first.usage.usd - 0.12) < 0.00001)
        } finally { untrack?.() }
        assert.equal(stub.calls.length, 1)
        const kept = scan.calls().find(call => call.status === 'kept')
        if (shutdown) {
          assert.equal(handedBack, 1)
          assert.deepEqual([kept?.reason, kept?.actual_usd], ['interrupted_kept', null])
          assert.ok(kept && kept.reserve_usd > 0)
        } else {
          assert.equal(kept, undefined)
          db.prepare('UPDATE scan_jobs SET claimed_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - STALE_RUNNING_S - 1, id)
          reapStaleJobs(db)
        }
        const charge = kept?.reserve_usd ?? 0
        assert.equal(scan.row().spent, charge)
        const reclaimed = claimKeyedJob(db, id)
        assert.ok(reclaimed)
        assert.equal(reclaimed.attempts, 2)
        await runJob(db, reclaimed, scan.deps)
        assert.equal(stub.calls.length, 1, 'no new dispatch fits in the remaining model room')
        assert.equal(scan.row().spent, charge)
        assert.ok(scan.calls().some(call => call.status === 'refused' && call.reason === 'scan_spend_cap'))
      })
    } finally { globalThis.fetch = oldFetch; scan.db.close() }
  })
}

for (const [funding, malformed] of [['user', false], ['trial', false], ['user', true]] as const) {
  test(`#2726 a reclaimed ${funding} search does not discount its ${malformed ? 'kept receipt' : 'shutdown hold'} twice`, async () => {
    let handedBack: number | undefined
    const estimateUsd = 0.04
    const stub = world({ companies: 1, usage: call => costing(call.n === 1 ? 0.12 : call.n === 2 ? (malformed ? 0.62 : 0.60) : 0.01), onModel: call => {
      if (call.n !== 1) return
      if (malformed) return Response.json({ model: CONTRACT.model, response: '[', usage: costing(estimateUsd) })
      handedBack = requeueInFlightForShutdown(scan.db)
    } })
    const scan = await scanOf(stub, undefined, (db, id) => {
      db.prepare('UPDATE scan_jobs SET funded_by = ? WHERE id = ?').run(funding, id)
      if (funding === 'trial') db.prepare("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at) SELECT id, user_id, id, 1, 1, created_at FROM scan_jobs WHERE id = ?").run(id)
    })
    const realFetch = globalThis.fetch
    globalThis.fetch = stub.fetch
    try {
      const { id, job, db } = scan
      await withEnv({ DAZL_MODEL_ACCESS: 'subscription', DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.50',
        DAZL_SCAN_CAP_FX_CAD_PER_USD: '1.50', DAZL_SEARCH_CAP_USD_BY_USER: undefined, DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: undefined,
        DAZL_TRIAL_SCAN_RESERVE_USD: '1', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '3', DAZL_TRIAL_GLOBAL_DAILY_USD: '10' }, async () => {
        const untrack = trackInFlight(job)
        try {
          const ctx = { db: sqliteDb(db), jobId: id, tenantId: job.user_id, attempt: job.attempts, cap: scanCapConfig(), accountLimits: null }
          await runWithScanSpend(ctx, () => runHermesDiscovery({ query, offer }, { apiKey: 'test-only', maxUsd: malformed ? 0.11 : 0.14, readPage: stub.readPage }))
        } finally { untrack() }
        if (malformed) {
          db.prepare('UPDATE scan_jobs SET claimed_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - STALE_RUNNING_S - 1, id)
          reapStaleJobs(db)
        } else assert.equal(handedBack, 1)
        assert.equal(stub.calls.length, 1)
        const hold = scan.calls().find(call => call.status === 'kept')
        assert.ok(hold && hold.reserve_usd > 0)
        assert.equal(hold.actual_usd, null)
        if (malformed) {
          const reason = hold.reason
          assert.ok(reason !== null && reason.startsWith(DISCOVERY_MODEL_REASON))
          assert.ok(Math.abs(Number(reason.slice(DISCOVERY_MODEL_REASON.length)) - estimateUsd) < 0.00001)
        } else assert.equal(hold.reason, 'interrupted_kept')
        const reclaimed = claimKeyedJob(db, id)
        assert.ok(reclaimed)
        await runJob(db, reclaimed, scan.deps)
        const resumed = stub.calls.slice(1).map(call => call.kind)
        console.log(JSON.stringify({ funding, kept_cash_usd: hold.reserve_usd, prior_model_usd: malformed ? estimateUsd : hold.reserve_usd, reclaimed_steps: resumed }))
        assert.ok(resumed.includes('buyer_candidates'), 'the next discovery step fits after prior model usage is counted once')
        assert.equal(scan.row().spent, hold.reserve_usd, 'the cash ledger still holds the full reservation')
      })
    } finally { globalThis.fetch = realFetch; scan.db.close() }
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
      assert.equal(windows.length, 2)
      for (const row of windows) {
        const amounts = [Number(row.reserved_usd), Number(row.reported_usd)]
        if (mode === 'subscription') assert.deepEqual(amounts, [0, 0])
        else assert.ok(amounts.every(amount => Math.abs(amount - expected) < 0.00001))
      }
    })
  })
}

bothEngines('#2726 a verified subscription answer with a dated model alias still consumes the paired run model limit', async ({ db }) => {
  const run = new SpendGuard(0.02)
  const account = new PooledGuard(sharedPool(db, tenant, { day: 1 }), { trackPending: true })
  const provider = guardProvider(inAccount({ db, tenantId: tenant, limits: null }, subscriptionProvider), [run, account], undefined, undefined, true)
  const estimate = 0.012
  const fetchImpl: typeof fetch = async url => String(url).endsWith('/health')
    ? Response.json(CONTRACT)
    : Response.json({ model: 'claude-sonnet-4-5-2025-09-29', response: 'A rewritten draft', usage: costing(estimate) })
  await withEnv({ DAZL_MODEL_ACCESS: 'subscription', DAZL_HERMES_SEARCH: '1' }, async () => {
    assert.equal(await provider.complete!('', 'Draft a response', fetchImpl, 600), 'A rewritten draft')
    assert.ok(Math.abs(run.reservedUsd - estimate) < 0.00001)
    const rows = await poolRows(db, tenant)
    assert.deepEqual(rows.map(row => [Number(row.reserved_usd), Number(row.reported_usd)]), [[0, 0]])
    await assert.rejects(() => provider.complete!('', 'Polish the draft', fetchImpl, 600),
      (error: unknown) => error instanceof SpendRefused && error.reason === 'over_limit')
  })
})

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

for (const [label, usage] of [
  ['malformed optional cache usage', { ...costing(0.01), cache_creation_input_tokens: '50000' }],
  ['missing usage', undefined],
  ['placeholder zero usage', { input_tokens: 0, output_tokens: 0 }],
] as const) bothEngines(`#2726 ${label} keeps the subscription wording hold`, async ({ db }) => {
  const ctx = await scan(db)
  const fetchImpl: typeof fetch = async url => String(url).endsWith('/health')
    ? Response.json(CONTRACT)
    : Response.json({ model: CONTRACT.model, response: 'Draft reply', usage })
  await withEnv({ DAZL_MODEL_ACCESS: 'subscription', DAZL_HERMES_SEARCH: '1' }, () => runWithScanSpend(ctx, async () => {
    await assert.rejects(() => subscriptionProvider.completeDetailed!('', 'Draft a response', fetchImpl, 600), /subscription_link_usage_unknown/)
    const [call] = await scanSpendCalls(db, jobId, tenant)
    assert.deepEqual([call.status, call.actual_usd], ['kept', null])
    assert.ok(call.reserve_usd > 0)
    await assert.rejects(() => reserveScanSpend('clay.lookup', () => price),
      (error: unknown) => error instanceof SpendRefused && error.reason === 'accounting_uncertain')
  }))
})
