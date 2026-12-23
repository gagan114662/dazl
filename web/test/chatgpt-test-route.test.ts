import assert from 'node:assert/strict'
import test from 'node:test'
import { bothEngines } from './helpers/engines.ts'
import { runWithScanSpend, scanCapConfig, scanSpendCalls } from '../lib/scan/spend-cap.ts'
import { chatgptTestUser, onChatgptTest, withChatgptTest } from '../lib/llm/chatgpt-test.ts'

// The operator's own ChatGPT test route (lib/llm/chatgpt-test.ts): only the accounts on DAZL_CHATGPT_TEST_USERS take it, a
// wildcard or a long list turns it off, and inside it every model call asks the link for its Codex transport and costs nothing.
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

test('only the named test accounts take the ChatGPT route', () => {
  const env = { DAZL_CHATGPT_TEST_USERS: ' owner-1 , owner-2 ' }
  assert.equal(chatgptTestUser('owner-1', env), true)
  assert.equal(chatgptTestUser('owner-2', env), true)
  assert.equal(chatgptTestUser('customer', env), false)
  assert.equal(chatgptTestUser('owner-1', {}), false, 'off when unset')
  assert.equal(chatgptTestUser('', { DAZL_CHATGPT_TEST_USERS: ',' }), false)
  assert.equal(chatgptTestUser('owner-1', { DAZL_CHATGPT_TEST_USERS: 'owner-1,*' }), false, 'a wildcard turns it off for everyone')
  assert.equal(chatgptTestUser('a', { DAZL_CHATGPT_TEST_USERS: 'a,b,c,d' }), false, 'more than a few accounts turns it off')
})

test('the route holds only inside the named account\'s run', async () => {
  const old = process.env.DAZL_CHATGPT_TEST_USERS
  process.env.DAZL_CHATGPT_TEST_USERS = 'owner-1'
  try {
    assert.equal(onChatgptTest(), false)
    assert.equal(await withChatgptTest('owner-1', async () => { await new Promise(r => setTimeout(r, 1)); return onChatgptTest() }), true)
    assert.equal(withChatgptTest('customer', () => onChatgptTest()), false)
    assert.equal(onChatgptTest(), false)
  } finally { if (old === undefined) delete process.env.DAZL_CHATGPT_TEST_USERS; else process.env.DAZL_CHATGPT_TEST_USERS = old }
})

test('a test workspace with anyone else in it is off the route', async () => {
  const Database = (await import('better-sqlite3')).default
  const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
  const { soleMember, withChatgptTestIn } = await import('../lib/llm/chatgpt-test.ts')
  const { sqliteDb } = await import('../lib/db/client.ts')
  const raw = new Database(':memory:'); migrateAllSqlite(raw)
  const db = sqliteDb(raw)
  const old = process.env.DAZL_CHATGPT_TEST_USERS
  process.env.DAZL_CHATGPT_TEST_USERS = 'owner-1'
  try {
    for (const id of ['owner-1', 'member-2']) raw.prepare("INSERT INTO users (id, email, password_hash, salt, created_at) VALUES (?, ?, 'x', 'y', 1)").run(id, id + '@fixture.test')
    assert.equal(await soleMember(db, 'owner-1'), true, 'no membership row yet: one person')
    raw.prepare("INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES ('owner-1', 'owner-1', 'owner', 1)").run()
    assert.equal(await withChatgptTestIn(db, 'owner-1', async () => onChatgptTest()), true, 'the owner alone: on')
    raw.prepare("INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES ('owner-1', 'member-2', 'viewer', 2)").run()
    assert.equal(await withChatgptTestIn(db, 'owner-1', async () => onChatgptTest()), false, 'someone invited in: off for the whole workspace')
    assert.equal(await soleMember({ ...db, get: async () => { throw new Error('no table') } }, 'owner-1'), false, 'a failed count is off')
  } finally { if (old === undefined) delete process.env.DAZL_CHATGPT_TEST_USERS; else process.env.DAZL_CHATGPT_TEST_USERS = old }
})

const plan = { seller_category: 'bread seller', buyer_types: ['offices'], buyer_contacts: ['Office manager'], location: 'Toronto', search_queries: ['office catering buyers in Toronto'], buyer_kind: 'organisations', request_queries: [] }
const evidence = 'https://offices.fixture.test/catering', quote = 'Northstar Offices orders breakfast catering for its Toronto office.'
const record = { canonical_company: 'Northstar Offices', domain: 'offices.fixture.test', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: evidence, email: 'dana.ruiz@offices.fixture.test', email_source_url: evidence, evidence_url: evidence, evidence_quote: quote, signal: quote, why: 'Breakfast catering for its office.', located_in: 'Toronto', area: 'in_named_place', competitive_relation: 'end_buyer', status: 'complete' }
const answer = (body: { response_kind: string; prompt: string }): unknown => {
  switch (body.response_kind) {
    case 'buyer_company_plan': return plan
    case 'buyer_venues': return { venues: [] }
    case 'buyer_candidates': return { candidates: [{ company: 'Northstar Offices', evidence_url: evidence, signal: quote, buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' }] }
    case 'buyer_research_turn': return body.prompt.includes("action:'search'") ? { action: 'finish', record } : record
    default: throw new Error('unexpected model question ' + body.response_kind)
  }
}
for (const mode of ['test-account', 'customer', 'route-off-on-gateway', 'codex-asked-claude-answered', 'both-plans'] as const) {
  bothEngines(`ChatGPT test route: ${mode}`, async ({ db }) => {
    const user = mode === 'customer' ? 'c'.repeat(32) : 'f'.repeat(32)
    const old = process.env.DAZL_CHATGPT_TEST_USERS
    process.env.DAZL_CHATGPT_TEST_USERS = 'f'.repeat(32)
    await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,?,?,'running',1)", [mode, user, 'Seller', 'food', 'Toronto'])
    const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true, codex_test: mode !== 'route-off-on-gateway', plan_handover: mode === 'both-plans' }
    const realFetch = globalThis.fetch
    const transports: (string | undefined)[] = []
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/health') return Response.json(contract)
      const body = JSON.parse(String(init?.body))
      if (url.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, [{ title: 'Northstar Offices', url: evidence, snippet: quote }]])))
      transports.push(body.transport)
      const codex = body.transport === 'codex' && mode !== 'codex-asked-claude-answered'
      return Response.json({ model: codex ? 'chatgpt-codex' : 'claude-sonnet-4-6', usage: codex ? { input_tokens: 0, output_tokens: 0 } : { input_tokens: 100, output_tokens: 20 }, response: JSON.stringify(answer(body)) })
    }
    try {
      const result = await withChatgptTest(user, () => runWithScanSpend({ db, jobId: mode, tenantId: user, attempt: 1, cap: scanCapConfig({}), accountLimits: null, requestMaxUsd: 1 }, () => runHermesDiscovery({ query: 'bread seller Toronto' }, { readPage: async url => url === evidence ? { url, title: 'Northstar Offices', text: 'Northstar Offices. Dana Ruiz, Office Manager. dana.ruiz@offices.fixture.test. ' + quote, page_age: null } : null, apiKey: 'HERMES_FIXTURE', maxUsd: 1 })))
      const rows = await scanSpendCalls(db, mode, user)
      if (mode === 'route-off-on-gateway') {
        assert.equal(result.stop, 'error')
        assert.deepEqual(transports, [], 'nothing is sent when the gateway has no Codex transport, and never to Claude instead')
        assert.equal(result.failure?.message, 'chatgpt_test_unavailable')
        return
      }
      assert.equal(result.stop, 'end_turn', result.note ?? '')
      assert.deepEqual(result.leads.map(l => l.company), ['Northstar Offices'])
      assert.ok(transports.length >= 4)
      if (mode === 'both-plans') {
        assert.ok(transports.every(t => t === 'plans'), 'a gateway that hands over between the plans is asked for both, Claude first')
        assert.ok(rows.every(r => r.status === 'settled'), 'a Claude answer is priced, so nothing is left uncertain')
      } else if (mode === 'codex-asked-claude-answered') {
        assert.ok(transports.every(t => t === 'codex'))
        assert.ok(rows.every(r => r.status === 'settled' && (r.actual_usd ?? 0) > 0), 'an answer from any other model is priced, never free')
      } else if (mode === 'test-account') {
        assert.ok(transports.every(t => t === 'codex'), 'every model call of the test account asks for Codex')
        assert.ok(rows.every(r => r.status === 'settled' && r.actual_usd === 0), 'a Codex answer costs the search nothing')
      } else {
        assert.ok(transports.every(t => t === undefined), 'a customer\'s search never takes the test route')
        assert.ok(rows.every(r => r.status === 'settled' && (r.actual_usd ?? 0) > 0))
      }
    } finally {
      globalThis.fetch = realFetch
      if (old === undefined) delete process.env.DAZL_CHATGPT_TEST_USERS; else process.env.DAZL_CHATGPT_TEST_USERS = old
    }
  })
}

test('the scan\'s other model steps take the route too, and only for the test account', async () => {
  const { subscriptionProvider } = await import('../lib/llm/subscription-provider.ts')
  const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
  const old = { ...process.env }
  Object.assign(process.env, { HERMES_GATEWAY_URL: 'http://127.0.0.1:48911/api/hermes/analyze', DAZL_HERMES_GATEWAY_TOKEN: 'link-token', DAZL_HERMES_SEARCH: '1', DAZL_CHATGPT_TEST_USERS: 'owner-1' })
  const sent: Record<string, unknown>[] = []
  let codexOnGateway = true
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/health')) return Response.json({ completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, subscription_auth: true, codex_test: codexOnGateway })
    sent.push(JSON.parse(String(init?.body)))
    return Response.json({ response: 'ok', model: 'chatgpt-codex', usage: { input_tokens: 0, output_tokens: 0 } })
  }) as unknown as typeof fetch
  try {
    const complete = subscriptionProvider.complete!
    await withChatgptTest('owner-1', () => runWithoutAccountSpend('test', () => complete('', 'fixture', fetchImpl, 100)))
    await withChatgptTest('customer', () => runWithoutAccountSpend('test', () => complete('', 'fixture', fetchImpl, 100)))
    assert.deepEqual(sent.map(b => b.transport), ['codex', undefined])
    codexOnGateway = false
    await assert.rejects(withChatgptTest('owner-1', () => runWithoutAccountSpend('test', () => complete('', 'fixture', fetchImpl, 100))))
    assert.equal(sent.length, 2, 'nothing is sent when the gateway has no Codex transport')
  } finally { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old) }
})

test('a Codex answer leaves the owner\'s day and month at zero on the route, and is unpriced off it', async () => {
  const Database = (await import('better-sqlite3')).default
  const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
  const { sqliteDb } = await import('../lib/db/client.ts')
  const { ownerGuarded } = await import('../lib/llm/owner-guard.ts')
  const { poolRows } = await import('../lib/llm/spend-pool.ts')
  const { completionCost } = await import('../lib/llm/spend-pricing.ts')
  const zero = { input_tokens: 0, output_tokens: 0 }
  assert.deepEqual(withChatgptTest('owner-1', () => completionCost('chatgpt-codex', zero)), { unknown: 'unpriced_model' }, 'not on the test list: unpriced')
  const old = { ...process.env }
  Object.assign(process.env, { DAZL_CHATGPT_TEST_USERS: 'owner-1', DAZL_RUN_MAX_USD_USERS: 'owner-1:0.05,customer:0.05' })
  try {
    assert.deepEqual(withChatgptTest('owner-1', () => completionCost('chatgpt-codex', zero)), { usd: 0 })
    assert.deepEqual(completionCost('chatgpt-codex', zero), { unknown: 'unpriced_model' }, 'outside the route the name is not a price')
    const fake = { research: async () => ({ text: '', citedUrls: [] }), configuredModel: () => 'claude-sonnet-4-6', completeDetailed: async () => ({ text: 'ok', model: 'chatgpt-codex', usage: zero }) }
    for (const owner of ['owner-1', 'customer']) {
      const raw = new Database(':memory:'); migrateAllSqlite(raw); const db = sqliteDb(raw)
      const p = ownerGuarded(db, owner, fake as never)
      const call = () => withChatgptTest(owner, () => p.completeDetailed!('', 'fixture prompt', fetch, 100))
      await call()
      if (owner === 'owner-1') {
        for (let i = 0; i < 4; i++) await call()
        const r = await poolRows(db, owner)
        assert.ok(r.filter(x => !x.period.startsWith('p:')).every(x => x.reserved_usd === 0 && x.reported_usd === 0), 'five free answers leave the windows at zero')
      } else await assert.rejects(call(), 'an unpriced answer off the route still spends the day, as before')
    }
  } finally { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old) }
})

test('a run with its own max_usd: successive Codex answers leave the job guard at zero on the route, and an unpriced answer off it spends the rest', async () => {
  const { SpendGuard, guardProvider } = await import('../lib/llm/spend-guard.ts')
  const zero = { input_tokens: 0, output_tokens: 0 }
  const fake = { research: async () => ({ text: '', citedUrls: [] }), configuredModel: () => 'claude-sonnet-4-6', completeDetailed: async () => ({ text: 'ok', model: 'chatgpt-codex', usage: zero }) }
  const old = { ...process.env }
  Object.assign(process.env, { DAZL_CHATGPT_TEST_USERS: 'owner-1' })
  try {
    // as the runner builds it for a job with max_usd: new SpendGuard(max, already reserved), settled after each call
    const guard = new SpendGuard(0.05, 0)
    const p = guardProvider(fake as never, guard, undefined, undefined, true)
    await withChatgptTest('owner-1', async () => { for (let i = 0; i < 6; i++) await p.completeDetailed!('', 'fixture prompt', fetch, 100) })
    assert.equal(guard.reservedUsd, 0, 'six free answers leave the job spend at zero')
    assert.equal(guard.refused, false)
    assert.equal(guard.calls, 6)
    const other = new SpendGuard(0.05, 0)
    const q = guardProvider(fake as never, other, undefined, undefined, true)
    await withChatgptTest('customer', () => q.completeDetailed!('', 'fixture prompt', fetch, 100))
    await assert.rejects(withChatgptTest('customer', () => q.completeDetailed!('', 'fixture prompt', fetch, 100)), 'off the route the unpriced answer used up the job budget')
  } finally { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old) }
})

test('with the lead engine switched on, a test account\'s scan never goes to it, and an ordinary account\'s still does', async () => {
  const Database = (await import('better-sqlite3')).default
  const { randomBytes } = await import('node:crypto')
  const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
  const { saveKey } = await import('../lib/llm/key-store.ts')
  const { createQueryJob } = await import('../lib/scan/store.ts')
  const { claimKeyedJob, runJob } = await import('../lib/scan/runner.ts')
  const { cfg, engine, record, viewMeasured } = await import('./helpers/lead-engine-fixture.ts')
  const old = { ...process.env }
  try {
    for (const [owner, onList] of [['owner-1', true], ['T', false]] as const) {
      process.env.DAZL_CHATGPT_TEST_USERS = 'owner-1'
      const master = randomBytes(32)
      process.env.DAZL_MASTER_KEY = master.toString('base64')
      const db = new Database(':memory:'); migrateAllSqlite(db)
      saveKey(db, owner, 'anthropic', 'sk-ant-test', master)
      const id = createQueryJob(db, owner, { query: 'Dental groups in a city opening a new clinic', seller: 'Clinic fit-out contractor' }) as string
      const e = engine({ views: [viewMeasured({ leads: [record()] })] })
      let builtIn = 0
      await runJob(db, claimKeyedJob(db, id)!, { master, discover: true, enrichImpl: null, fetchImpl: e.fetchImpl, leadEngine: cfg, leadEngineSleep: async () => {},
        discoverImpl: async () => { builtIn++; return { leads: [], seen: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.05 }, stop: 'end_turn', model: 'm', note: null } } })
      if (onList) { assert.equal(e.calls.length, 0, 'the test account never asks the engine'); assert.ok(builtIn >= 1) }
      else { assert.ok(e.calls.length >= 1, 'an ordinary account keeps engine routing'); assert.equal(builtIn, 0) }
    }
  } finally { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old) }
})

// Intent (brief, 2026-12-21): a test account uses the Claude plan first and the ChatGPT plan at its limit. The app asks the link
// for both plans only when the link says it has the handover; an older link keeps the Codex-only route.
test('a test account asks for both plans when the link has the handover, and for Codex alone when it does not', async () => {
  const { subscriptionProvider } = await import('../lib/llm/subscription-provider.ts')
  const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
  const old = { ...process.env }
  Object.assign(process.env, { HERMES_GATEWAY_URL: 'http://127.0.0.1:48911/api/hermes/analyze', DAZL_HERMES_GATEWAY_TOKEN: 'link-token', DAZL_HERMES_SEARCH: '1', DAZL_CHATGPT_TEST_USERS: 'owner-1' })
  const sent: Record<string, unknown>[] = []
  let handover = true
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/health')) return Response.json({ completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, subscription_auth: true, codex_test: true, plan_handover: handover })
    sent.push(JSON.parse(String(init?.body)))
    return Response.json({ response: 'ok', model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 5 } })
  }) as unknown as typeof fetch
  try {
    const complete = subscriptionProvider.complete!
    await withChatgptTest('owner-1', () => runWithoutAccountSpend('test', () => complete('', 'fixture', fetchImpl, 100)))
    handover = false
    await withChatgptTest('owner-1', () => runWithoutAccountSpend('test', () => complete('', 'fixture', fetchImpl, 100)))
    await withChatgptTest('customer', () => runWithoutAccountSpend('test', () => complete('', 'fixture', fetchImpl, 100)))
    assert.deepEqual(sent.map(b => b.transport), ['plans', 'codex', undefined])
  } finally { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old) }
})
