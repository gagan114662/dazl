// On the operator's flat plan every model answer costs a search nothing, so its spending limit never ends it: three benchmark
// cases of 2026-12-22 went on until the run's 100-turn ceiling cut them off, and each ended incomplete. There a search ends on
// its own instead. It admits a company only while that company's research fits its question allowance, finishes every company
// it started, and records no budget stop, so the run reads it as finished.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, withEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runHermesDiscovery, QUESTIONS_PER_COMPANY } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { withChatgptTest, CODEX_MODEL } = await import('../lib/llm/chatgpt-test.ts')
const { isShown } = await import('../lib/discover/check.ts')
const { searchLimits } = await import('../lib/search/search-limits.ts')

const input = { query: 'bakery Oakville', offer: 'Office bakery catering' }
// Every company is found on every search page, so sourcing never runs dry.
const COMPANIES = 60
const researched = (w: ReturnType<typeof world>) => new Set(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company!))
// Each company's first research turn confirms it without a person and its second finishes it: two questions per company.
const companyWorld = (flatPlan: boolean) => world({ companies: COMPANIES, flatPlan, twoTurns: () => true, usage: () => costing(0.001) })

test('on the flat plan a search with more companies than its questions allow ends on its own, with every company it started checked', async () => {
  const real = globalThis.fetch
  // As measured on the Claude plan (2026-12-22), a company ruled out early asks one question and a researched one about eight. Here
  // the first two companies researched finish on their first turn, as quickly as one ruled out early; every later one searches
  // seven times and finishes on its eighth.
  const order: string[] = []
  const w = world({ companies: COMPANIES, flatPlan: true, holdMs: 5, onModel: call => {
    if (call.kind !== 'buyer_research_turn' || !call.company) return
    if (!order.includes(call.company)) order.push(call.company)
    if (order.indexOf(call.company) >= 2 && call.turn < 8) return Response.json({ text: JSON.stringify({ action: 'search', queries: [`${call.company} team ${call.turn}`] }), model: CODEX_MODEL })
  } })
  globalThis.fetch = w.fetch
  try {
    const r = await withEnv({ DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_FLAT_PLAN_QUESTIONS: '36' }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(r.failure, undefined)
    assert.equal(r.budget_stop, undefined, 'it did not end at a spending limit')
    assert.equal(r.cut_short, undefined)
    assert.equal(r.usage.usd, 0, 'every answer came from the plan')
    const started = researched(w)
    assert.ok(started.size > 2 && started.size < COMPANIES, `${started.size} of ${COMPANIES} companies researched`)
    for (const company of started) assert.equal(w.calls.filter(c => c.company === company).length, order.indexOf(company) < 2 ? 1 : 8, `${company} was researched to its end`)
    assert.deepEqual(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).map(l => l.company).sort(), [...started].sort(), 'each company it started is a lead')
    // Each company is held at no less than eight questions, so the two quick ones never let it take on more than 36 can hold. It stops
    // once a further company's eight no longer fit beside what was answered. The closing same-place question comes after all research.
    const asked = w.calls.filter(c => c.kind !== 'buyer_same_places').length
    assert.ok(asked <= 36, `${asked} questions asked`)
    assert.ok(asked > 36 - QUESTIONS_PER_COMPANY, `${asked} questions asked: it stopped while a company still fitted`)
  } finally { globalThis.fetch = real }
})

test('on the flat plan the qualify question, asked twice for a company that passes it, still fits every allowance', async () => {
  const real = globalThis.fetch
  // #2609: a company graded a match on the request is asked once more on the offer alone (lib/search/buyer-research-agent.ts
  // qualifyCompany). As measured on the Claude plan (2026-12-22), a researched company asks about eight questions with one qualify
  // question; with the second it asks nine. Here three companies are researched at once; the first two finish on their first research
  // turn and each later one on its seventh, so each later one asks nine. How many companies fit beside the plan's questions differs
  // with the setting, so every setting from 20 to 64 is tried. A low one has room for one company at a time.
  const parallel = 3, together: number[] = []
  for (let allowance = 20; allowance <= 64; allowance += 4) {
    const order: string[] = []
    const qualified: string[] = []
    const w = world({ companies: COMPANIES, flatPlan: true, holdMs: 5, onModel: call => {
      if (call.kind !== 'buyer_research_turn' || !call.company) return
      if (!order.includes(call.company)) order.push(call.company)
      if (order.indexOf(call.company) >= 2 && call.turn < 7) return Response.json({ text: JSON.stringify({ action: 'search', queries: [`${call.company} team ${call.turn}`] }), model: CODEX_MODEL })
    } })
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const u = new URL(String(input))
      if (u.pathname === '/health') return Response.json({ ...await (await w.fetch(input, init)).json(), qualify: 'v1' })
      const body = u.hostname === 'hermes.fixture.test' ? JSON.parse(String(init?.body)) as { response_kind?: string; prompt?: string } : null
      if (body?.response_kind !== 'buyer_qualify') return w.fetch(input, init)
      const doc = w.docs.find(d => body.prompt!.includes(d.snippet))!
      qualified.push(doc.title)
      await new Promise(resolve => setTimeout(resolve, 5))
      return Response.json({ text: JSON.stringify({ sells: 'office services', sells_to: null, verdict: 'MATCH', score: 95, deciding_quote: doc.snippet }), model: CODEX_MODEL })
    }) as typeof fetch
    try {
      const r = await withEnv({ DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_FLAT_PLAN_QUESTIONS: String(allowance), DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel) }, () =>
        withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
      assert.equal(r.stop, 'end_turn', r.note ?? '')
      assert.equal(r.qualify, 'on')
      assert.equal(r.budget_stop, undefined)
      assert.equal(r.usage.usd, 0, 'every answer came from the plan')
      const started = researched(w)
      assert.ok(started.size > 2 && started.size < COMPANIES, `${started.size} of ${COMPANIES} companies researched`)
      assert.ok(w.companiesInFlight.peak <= parallel, `${w.companiesInFlight.peak} companies researched at once, beyond ${parallel}`)
      together.push(w.companiesInFlight.peak)
      for (const company of started) {
        assert.equal(qualified.filter(c => c === company).length, 2, `${company} was asked on the request and on the offer alone`)
        assert.equal(w.calls.filter(c => c.company === company).length, order.indexOf(company) < 2 ? 1 : 7, `${company} was researched to its end`)
      }
      assert.deepEqual(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).map(l => l.company).sort(), [...started].sort(), 'each company it started is a lead')
      const asked = w.calls.filter(c => c.kind !== 'buyer_same_places').length + qualified.length
      assert.ok(asked <= allowance, `${asked} questions asked of ${allowance}`)
      assert.ok(asked > allowance - (QUESTIONS_PER_COMPANY + 1), `${asked} questions asked of ${allowance}: it stopped while a company still fitted`)
    } finally { globalThis.fetch = real }
  }
  assert.equal(Math.max(...together), parallel, `companies researched at once, by allowance from 20: ${together.join(', ')}`)
})

test('on the flat plan an allowance the plan and the first sorting already used still lets the search research a company', async () => {
  const real = globalThis.fetch
  const w = companyWorld(true)
  globalThis.fetch = w.fetch
  try {
    // 10 is the lowest setting: the plan, the venue question and the first sorting leave 7, less than the 8 a company is taken to ask
    // before any has finished.
    const r = await withEnv({ DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_FLAT_PLAN_QUESTIONS: '10' }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    const started = researched(w)
    assert.ok(started.size >= 1, 'a company was researched')
    assert.deepEqual(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).map(l => l.company).sort(), [...started].sort())
    assert.ok(w.calls.filter(c => c.kind !== 'buyer_same_places').length <= 10, 'still within the allowance')
  } finally { globalThis.fetch = real }
})

test('on the flat plan sorting that finds no company still ends at the allowance', async () => {
  const real = globalThis.fetch
  // 300 pages, none of which names a buyer: without an end, the search would ask a sorting question for every six of them.
  const w = world({ companies: 300, flatPlan: true, onModel: call => {
    if (call.kind === 'buyer_candidates') return Response.json({ text: JSON.stringify({ candidates: [] }), model: CODEX_MODEL })
  } })
  globalThis.fetch = w.fetch
  try {
    const r = await withEnv({ DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_FLAT_PLAN_QUESTIONS: '36' }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.deepEqual(researched(w), new Set())
    assert.ok(w.calls.length <= 36, `${w.calls.length} questions asked`)
  } finally { globalThis.fetch = real }
})

test('on the flat plan the first company found is researched even when the question that found it spent the allowance', async () => {
  const real = globalThis.fetch
  // Every sorting answer before the allowance's last question finds no buyer; the one that spends it finds six. Dropping them would
  // end the search as if no buyer had been found.
  const w = world({ companies: 300, flatPlan: true, onModel: call => {
    if (call.kind === 'buyer_candidates' && call.n < 36) return Response.json({ text: JSON.stringify({ candidates: [] }), model: CODEX_MODEL })
  } })
  globalThis.fetch = w.fetch
  try {
    const r = await withEnv({ DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_FLAT_PLAN_QUESTIONS: '36' }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    const found = w.calls.find(c => c.kind === 'buyer_candidates' && c.n >= 36)
    assert.equal(found?.n, 36, 'the sorting answer that found buyers was the allowance\'s last question')
    assert.equal(researched(w).size, 1, 'one company was researched')
    assert.deepEqual(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).map(l => l.company), [...researched(w)])
  } finally { globalThis.fetch = real }
})

test('control: the same search on a priced key has no question allowance and researches every company it found', async () => {
  const real = globalThis.fetch
  const w = companyWorld(false)
  globalThis.fetch = w.fetch
  try {
    const r = await withEnv({ DAZL_SEARCH_FLAT_PLAN_QUESTIONS: '30' }, () =>
      runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage })))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(r.budget_stop, undefined)
    assert.equal(researched(w).size, COMPANIES)
    assert.equal(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).length, COMPANIES)
  } finally { globalThis.fetch = real }
})

test('without a set allowance a flat-plan search is not capped: the benchmark number never limits a customer', () => {
  const env = { DAZL_CHATGPT_TEST_USERS: 'private' }
  assert.equal(searchLimits(env).flatPlanQuestions, Infinity)
})
