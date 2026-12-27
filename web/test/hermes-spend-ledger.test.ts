import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { modelCostUsd, runWithScanSpend, scanCapConfig, scanSpendCalls } from '../lib/scan/spend-cap.ts'
import { publicDns } from './helpers/public-dns.ts'
import { TraceRecorder } from '../lib/evals/trace.ts'
import { withTraceSteps } from '../lib/evals/steps.ts'

publicDns()

process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.DAZL_GATEWAY_OUTAGE_WAIT_MS = '0' // these tests count every request to the gateway; waiting for a restart has its own (test/gateway-restart-2124.test.ts)
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const gatewayContract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const tenant = 'f'.repeat(32)
const plan = { seller_category: 'bread seller', buyer_types: ['offices'], buyer_contacts: ['Office manager'], location: 'Toronto', search_queries: ['office catering buyers in Toronto'], buyer_kind: 'organisations', request_queries: [] }
const evidence = 'https://offices.fixture.test/catering', quote = 'Northstar Offices orders breakfast catering for its Toronto office.'
const record = { canonical_company: 'Northstar Offices', domain: 'offices.fixture.test', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: evidence, email: 'dana.ruiz@offices.fixture.test', email_source_url: evidence, evidence_url: evidence, evidence_quote: quote, signal: quote, why: 'Breakfast catering for its office.', located_in: 'Toronto', area: 'in_named_place', competitive_relation: 'end_buyer', status: 'complete' }
// The gateway's answer for each kind of question the search asks (response_kind, as test/native-buyer-agent.test.ts scripts it).
const answer = (body: { response_kind: string; prompt: string }): unknown => {
  switch (body.response_kind) {
    case 'buyer_company_plan': return plan
    case 'buyer_venues': return { venues: [] }
    case 'buyer_candidates': return { candidates: [{ company: 'Northstar Offices', evidence_url: evidence, signal: quote, buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' }] }
    case 'buyer_research_turn': return body.prompt.includes("action:'search'") ? { action: 'finish', record } : record
    default: throw new Error('unexpected model question ' + body.response_kind)
  }
}
for (const mode of ['invalid-plan', 'abort', 'plan-budget'] as const) {
  bothEngines(`Hermes joins the slower venue call before returning a planning error: ${mode}`, async ({ db }) => {
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [mode, tenant, 'Seller', 'food', 'Toronto'])
    const realFetch = globalThis.fetch, controller = new AbortController()
    const calls: string[] = []
    let venueFinished = false
    globalThis.fetch = async (input, init) => {
      if (new URL(String(input)).pathname === '/health') return Response.json(gatewayContract)
      const { response_kind: kind } = JSON.parse(String(init?.body))
      calls.push(kind)
      if (kind === 'buyer_venues') {
        // The shorter company response has time to fail validation while the other reservation is still open.
        await new Promise<void>(resolve => setImmediate(resolve))
        venueFinished = true
      }
      if (mode === 'abort') {
        controller.abort()
        throw controller.signal.reason
      }
      return Response.json({ model: gatewayContract.model, usage: { prompt_tokens: 100, completion_tokens: 20 },
        response: JSON.stringify(kind === 'buyer_venues' ? { venues: [] } : { ...plan, search_queries: [] }) })
    }
    try {
      // A ceiling between the two prompt sizes admits the venue question but refuses the longer company question.
      const maxUsd = mode === 'plan-budget' ? modelCostUsd(gatewayContract.model, 'x'.repeat(4096 + 3200), 4096) : 1
      const result = await runWithScanSpend({ db, jobId: mode, tenantId: tenant, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: 1 },
        () => runHermesDiscovery({ query: 'bread seller Toronto' }, { apiKey: 'HERMES_FIXTURE', maxUsd, signal: controller.signal }))
      assert.equal(venueFinished, true, 'no in-flight dispatch when the search returns')
      assert.equal(result.stop, 'error')
      assert.deepEqual(calls.sort(), mode === 'plan-budget' ? ['buyer_venues'] : ['buyer_company_plan', 'buyer_venues'])
      const ledger = await scanSpendCalls(db, mode, tenant), rows = ledger.filter(row => row.status !== 'refused')
      assert.equal(rows.length, calls.length)
      // #1910: the question the search's own budget refused is a row too, with its reason and what it would have set aside; nothing was sent for it
      assert.deepEqual(ledger.filter(row => row.status === 'refused').map(row => [row.kind, row.reason, row.actual_usd, row.reserve_usd > 0]), mode === 'plan-budget' ? [['llm.anthropic', 'scan_spend_cap', null, true]] : [])
      if (mode === 'abort') {
        assert.equal(result.failure?.message, 'accounting_uncertain')
        assert.ok(rows.every(row => row.status === 'kept' && row.actual_usd === null && row.reserve_usd > 0))
      } else {
        if (mode === 'invalid-plan') assert.equal(result.failure?.message, 'buyer_intent_unresolved')
        else assert.equal((result.failure as { reason?: string }).reason, 'scan_spend_cap')
        assert.ok(rows.every(row => row.status === 'settled' && row.actual_usd === 0))
        assert.equal(result.requests, calls.length)
        assert.equal(result.usd, calls.length * 0.0006)
      }
    } finally { globalThis.fetch = realFetch }
  })
}
for (const mode of ['repair-settled', 'repair-write-failure', 'venue-refused'] as const) {
  bothEngines(`#2249 planner correction accounts for every question before continuing: ${mode}`, async ({ db }) => {
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [mode, tenant, 'Seller', 'food', 'Toronto'])
    const original = globalThis.fetch
    let plans = 0, venues = 0, searches = 0
    const observed = Object.create(db) as typeof db
    observed.tx = async (body, isolation) => {
      if (mode === 'repair-write-failure' && plans === 2) throw new Error('settlement unavailable')
      return db.tx(body, isolation)
    }
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/health') return Response.json(gatewayContract)
      if (url.hostname === 'search.fixture.test') { searches++; return Response.json({}) }
      const { response_kind: kind } = JSON.parse(String(init?.body))
      if (kind === 'buyer_venues') venues++
      else if (kind === 'buyer_company_plan') plans++
      if (mode === 'repair-write-failure' && plans === 2) return Response.json({ error: 'invalid_completion' }, { status: 400 })
      return Response.json({ model: gatewayContract.model, usage: { prompt_tokens: 100, completion_tokens: 20 },
        stop_reason: mode === 'venue-refused' && kind === 'buyer_venues' ? 'refusal' : 'end_turn',
        response: JSON.stringify(kind === 'buyer_venues' ? { venues: [] } : { ...plan, search_queries: [] }) })
    }
    try {
      const result = await runWithScanSpend({ db: observed, jobId: mode, tenantId: tenant, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: 1 },
        () => runHermesDiscovery({ query: 'Offices hiring a new director in Toronto', offer: 'Breakfast catering' }, { apiKey: 'fixture' }))
      const rows = await scanSpendCalls(db, mode, tenant)
      assert.equal(venues, 1)
      assert.equal(plans, mode === 'venue-refused' ? 1 : 2)
      assert.equal(searches, 0)
      assert.equal(rows.length, venues + plans)
      assert.equal(rows.filter(row => row.status === 'reserved' && row.actual_usd === null).length, mode === 'repair-write-failure' ? 1 : 0)
      assert.equal(rows.filter(row => row.status === 'settled' && row.actual_usd === 0).length, mode === 'repair-settled' ? 3 : mode === 'venue-refused' ? 1 : 2)
      assert.equal(rows.filter(row => row.status === 'kept' && row.actual_usd === null).length, mode === 'venue-refused' ? 1 : 0)
      assert.equal(result.usd, mode === 'repair-settled' ? 0.0018 : 0.0012)
      assert.equal(result.failure?.message, mode === 'repair-write-failure' ? 'accounting_uncertain' : mode === 'venue-refused' ? 'provider_rejected' : 'buyer_intent_unresolved')
    } finally { globalThis.fetch = original }
  })
}
for (const mode of ['funded', 'no-room', 'discovery-ceiling', 'unknown-usage', 'transport-uncertain'] as const) {
  bothEngines(`#2726 Hermes model ledger: ${mode}`, async ({ db }) => {
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [mode, tenant, 'Seller', 'food', 'Toronto'])
    const realFetch = globalThis.fetch
    // 16a2b0b6: the plan is asked as two questions at once (buyer_company_plan and buyer_venues), and later steps may ask
    // several questions in parallel, so more than one reservation can be open at a dispatch. The invariant still holds per
    // dispatch: each one finds its OWN reserved row, still open and not claimed by another dispatch, whose amount is this
    // request's worst case (lib/search/hermes-search.ts analyze reserves modelCostUsd(MODEL, prompt + 4096 chars, 4096)).
    let modelCalls = 0, searchCalls = 0
    const claimed = new Set<string>(), kinds: string[] = [], problems: string[] = []
    // The paired dispatches have both entered fetch before either one fails.
    // Hold both simulated replies until both asynchronous ledger reads finish.
    // Otherwise a late PG read can observe the other call's later settlement.
    let releasePair!: () => void
    const pairRead = new Promise<void>(resolve => { releasePair = resolve })
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/health') return Response.json(gatewayContract)
      const body = JSON.parse(String(init?.body))
      if (url.hostname === 'search.fixture.test') { searchCalls++; return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, [{ title: 'Northstar Offices', url: evidence, snippet: quote }]]))) }
      assert.equal(url.hostname, 'hermes.fixture.test', 'no other host is asked')
      const rows = await scanSpendCalls(db, mode, tenant)
      const worst = modelCostUsd('claude-sonnet-4-6', body.prompt + 'x'.repeat(4096), 4096)
      const own = rows.find(r => r.status === 'reserved' && !claimed.has(r.id) && Math.abs(r.reserve_usd - worst) < 1e-12)
      // Recorded, not thrown: a throw here would reach the search as a lost connection and could hide the breach.
      if (!own) problems.push(`${body.response_kind}: sent without its own durable reservation`)
      else claimed.add(own.id)
      if (rows.some(r => r.status === 'kept' || r.reason === 'maybe_billed')) problems.push(`${body.response_kind}: sent after billing became uncertain`)
      modelCalls++
      kinds.push(body.response_kind)
      if (mode === 'unknown-usage' || mode === 'transport-uncertain') {
        if (modelCalls === 2) releasePair()
        await pairRead
      }
      if (mode === 'transport-uncertain') throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset after dispatch'), { code: 'ECONNRESET' }) })
      const usage = mode === 'unknown-usage' ? {} : { usage: { prompt_tokens: 100, completion_tokens: 20 } }
      return Response.json({ model: 'claude-sonnet-4-6', ...usage, response: JSON.stringify(answer(body)) })
    }
    try {
      const trace = new TraceRecorder()
      const result = await runWithScanSpend({ db, jobId: mode, tenantId: tenant, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: mode === 'no-room' ? 0.000001 : 1 }, () => withTraceSteps(trace, () => runHermesDiscovery({ query: 'bread seller Toronto' }, { readPage:async url=>url===evidence?{url,title:'Northstar Offices',text:'Northstar Offices. Dana Ruiz, Office Manager. dana.ruiz@offices.fixture.test. '+quote,page_age:null}:null, apiKey: 'HERMES_FIXTURE', maxUsd: mode === 'discovery-ceiling' ? 0.000001 : 1 })))
      const rows = await scanSpendCalls(db, mode, tenant)
      assert.deepEqual(problems, [], 'every model dispatch is preceded by its own durable reservation')
      assert.equal(claimed.size, modelCalls, 'each dispatch has its own ledger row, independent of equal-timestamp ordering')
      if (mode === 'funded') {
        assert.equal(result.stop, 'end_turn', result.note ?? '')
        // The questions one funded search asks today: the plan as two questions at once (16a2b0b6), the classification of the
        // evidence, then the company's research (the agent is on unless DAZL_BUYER_RESEARCH_AGENT=0): its fit-and-area question
        // (facb3cb6) and one research turn that finishes with the record.
        assert.deepEqual([...kinds].sort(), ['buyer_candidates', 'buyer_company_plan', 'buyer_research_turn', 'buyer_research_turn', 'buyer_venues'])
        assert.equal(modelCalls, 5)
        // the plan's three queries and the eleven lanes its one kind of buyer gets (expandBuyerQueries, #2608), less the plain lane
        // the plan asked already: thirteen queries asked in batches of three, then the one look for a dated sign of the shown lead,
        // whose proof prints no day (#2250); its only result is that same proof page
        assert.equal(searchCalls, 6, 'the planned and expanded discovery queries and the dated-sign look all run')
        assert.deepEqual(result.leads.map(l => l.company), ['Northstar Offices'])
        assert.equal(rows.length, modelCalls, 'one ledger row per dispatch, and no row without a dispatch')
        assert.ok(rows.every(r => r.status === 'settled' && r.actual_usd === 0))
        assert.equal(result.usage.requests, modelCalls)
        assert.equal(result.usage.usd, modelCalls * 0.0006)
        assert.deepEqual(trace.spans.filter(span => span.kind === 'model_call').map(span => span.cost_usd), Array(modelCalls).fill(0.0006))
      } else if ((mode === 'no-room' || mode === 'discovery-ceiling')) {
        assert.equal(modelCalls, 0)
        assert.equal(searchCalls, 0)
        assert.equal(result.stop, 'error')
      } else {
        // The plan's two questions are sent at once (16a2b0b6), both before either answer is known; nothing follows them
        // (the dispatch check above refuses any send after a call is held as uncertain).
        assert.deepEqual([...kinds].sort(), ['buyer_company_plan', 'buyer_venues'], 'unknown billing must stop before another call')
        assert.equal(searchCalls, 0)
        assert.equal(result.stop, 'error')
        assert.equal(rows.length, 2)
        for (const row of rows) {
          if (mode === 'transport-uncertain') assert.deepEqual([row.status, row.reason], ['reserved', 'maybe_billed'])
          else assert.equal(row.status, 'kept')
          assert.ok(row.reserve_usd > 0)
          assert.equal(row.actual_usd, null)
        }
        if (mode === 'transport-uncertain') assert.equal(result.failure?.message, 'accounting_uncertain')
      }
    } finally { globalThis.fetch = realFetch }
  })
}
