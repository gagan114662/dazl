// On the operator's flat plan every model answer costs a search nothing, so its spending limit never ends it: three benchmark
// cases of 2026-12-22 went on until the run's 100-turn ceiling cut them off, and each ended incomplete. There a search ends on
// its own instead. It admits a company only while that company's research fits its question allowance, finishes every company
// it started, and records no budget stop, so the run reads it as finished.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, withEnv, world } from './helpers/search-budget-world.ts'
gatewayEnv()
const { runHermesDiscovery, QUESTIONS_PER_COMPANY } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { withChatgptTest } = await import('../lib/llm/chatgpt-test.ts')
const { isShown } = await import('../lib/discover/check.ts')

const input = { query: 'bakery Oakville', offer: 'Office bakery catering' }
// Every company is found on every search page, so sourcing never runs dry. Each one's first research turn confirms the company
// without a person and its second finishes it: two questions per company.
const COMPANIES = 60
const companyWorld = (flatPlan: boolean) => world({ companies: COMPANIES, flatPlan, twoTurns: () => true, usage: () => costing(0.001) })
const researched = (w: ReturnType<typeof world>) => new Set(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company!))

test('on the flat plan a search with more companies than its questions allow ends on its own, with every company it started checked', async () => {
  const real = globalThis.fetch
  const w = companyWorld(true)
  globalThis.fetch = w.fetch
  try {
    const r = await withEnv({ DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_FLAT_PLAN_QUESTIONS: '30' }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(r.failure, undefined)
    assert.equal(r.budget_stop, undefined, 'it did not end at a spending limit')
    assert.equal(r.cut_short, undefined)
    assert.equal(r.usage.usd, 0, 'every answer came from the plan')
    const started = researched(w)
    assert.ok(started.size > 0 && started.size < COMPANIES, `${started.size} of ${COMPANIES} companies researched`)
    for (const company of started) assert.equal(w.calls.filter(c => c.company === company).length, 2, `${company} was researched to its end`)
    assert.deepEqual(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).map(l => l.company).sort(), [...started].sort(), 'each company it started is a lead')
    // A company is taken on only while the least a company is taken to ask still fits in 30, however little the companies before
    // it asked: so it stops once fewer than that are left, and it took on its last company with at most 30 minus that answered.
    // That company asks two and one sorting question may follow. The closing same-place question comes after all research.
    const asked = w.calls.filter(c => c.kind !== 'buyer_same_places').length
    assert.ok(asked > 30 - QUESTIONS_PER_COMPANY, `${asked} questions asked: it stopped while a company still fitted`)
    assert.ok(asked <= 30 - QUESTIONS_PER_COMPANY + 2 + 1, `${asked} questions asked: the quick companies lowered what each was taken to ask`)
  } finally { globalThis.fetch = real }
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
