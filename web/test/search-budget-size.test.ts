// A search can end at its company limit before it reaches its spending limit.
// Exercise each limit independently using the same costs and account settings.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, scanOf, withEnv, world, type World } from './helpers/search-budget-world.ts'
import type { DiscoverResult } from '../lib/discover/agent.ts'
gatewayEnv()
const { runJob, searchReserveUsd } = await import('../lib/scan/runner.ts')

// Every company's research is one question at ten cents, a little under the worst case the ledger holds for it (US$0.1075).
const TURN_USD = 0.10, WORST_CASE_USD = 0.11
const research = (companies: number): World => world({ companies, usage: call => call.kind === 'buyer_research_turn' ? costing(TURN_USD) : costing(0.003) })
const SEARCH = { DAZL_HERMES_SEARCH: '1', DAZL_SEARCH_RESEARCH_PARALLEL: '1' }
const TRIAL_COMPANIES = 16

async function spentBy(w: World, settings: Record<string, string | undefined>, account = 'acct-ordinary', setUp?: Parameters<typeof scanOf>[2]) {
  const real = globalThis.fetch
  globalThis.fetch = w.fetch
  try {
    return await withEnv({ ...SEARCH, ...settings }, async () => {
      const scan = await scanOf(w, account, setUp)
      const result = await runJob(scan.db, scan.job, scan.deps)
      const researched = w.calls.filter(c => c.kind === 'buyer_research_turn').length
      const settled = scan.calls().filter(c => c.kind === 'llm.anthropic' && c.status === 'settled').reduce((sum, c) => sum + (c.actual_usd ?? 0), 0)
      return { scan, result, researched, settled, row: scan.row(), report: scan.report() }
    })
  } finally { globalThis.fetch = real }
}
// What the search may spend of what is set aside for it, as lib/scan/runner.ts runDiscoverLane works it out: 80% of it (US$100 at the very most).
const budgetOf = (reserveUsd: number) => Math.round(Math.min(100, reserveUsd * 0.8) * 1e6) / 1e6

test('what is set aside and what may be spent: the whole per-search cap and 80% of it for a search the account pays for (31.25 / 25, 12.5 / 10), 1.5 / 1.2 at most for a free trial, as before', () => {
  const user = { funded_by: 'user' }, trial = { funded_by: 'trial' }
  // a search the account pays for itself is set aside whatever its per-search cap is set to: US$31.25 gives the owner's US$25, US$12.50 gives US$10
  assert.equal(searchReserveUsd(user, 31.25, false, true), 31.25); assert.equal(budgetOf(31.25), 25)
  assert.equal(searchReserveUsd(user, 12.5, false, true), 12.5); assert.equal(budgetOf(12.5), 10)
  // and never more than the ledger's own ceiling
  assert.equal(searchReserveUsd(user, 500, false, true), 125); assert.equal(budgetOf(125), 100)
  // with less room it is set aside the room it has: the ledger at its default (US$3.33), a request that set its own limit of US$2
  assert.equal(searchReserveUsd(user, 3.3333, false, true), 3.33); assert.equal(searchReserveUsd(user, 2, false, true), 2)
  // a free trial: US$1.50 at most, whatever its reserve is set to; with a smaller reserve, that reserve. The numbers it had before.
  assert.equal(searchReserveUsd(trial, 12.5, false, true), 1.5); assert.equal(budgetOf(1.5), 1.2)
  assert.equal(searchReserveUsd(trial, 5, false, true), 1.5)
  assert.equal(searchReserveUsd(trial, 0.75, false, true), 0.75); assert.equal(budgetOf(0.75), 0.6)
  assert.equal(searchReserveUsd(trial, 0.3, false, true), 0.3)
  // only funded_by 'user' is the account paying: anything else keeps the US$1.50
  assert.equal(searchReserveUsd({}, 12.5, false, true), 1.5); assert.equal(searchReserveUsd({ funded_by: 'other' }, 12.5, false, true), 1.5)
  // the built-in finder reserves its whole run at once and keeps US$1.50 for either kind; the lead engine keeps its US$3
  assert.equal(searchReserveUsd(user, 12.5, false, false), 1.5); assert.equal(searchReserveUsd(trial, 12.5, false, false), 1.5)
  assert.equal(searchReserveUsd(user, 12.5, true, true), 3); assert.equal(searchReserveUsd(user, 12.5, true, false), 3)
})

// The search ended because the next question no longer fitted: it had spent no more than its budget, and less than one question short of it.
const endedAt = (settled: number, budget: number) => { assert.ok(settled <= budget + 1e-9, `spent ${settled}, over its budget of ${budget}`); assert.ok(settled > budget - WORST_CASE_USD - TURN_USD, `spent ${settled}, well short of its budget of ${budget}`) }

test('an ordinary account, with the per-search ledger set to US$12.50: the search is given US$10 (12.5 * 0.8)', async () => {
  // DAZL_SCAN_CAP_CAD 18.75 is US$12.50 a search on the ledger. The account's day limit is set above one search, so it is not what stops this one.
  const r = await spentBy(research(110), { DAZL_SCAN_CAP_CAD: '18.75', DAZL_OWNER_DAY_MAX_USD: '50' })
  assert.equal(r.result, 'done')
  endedAt(r.settled, 10)
  assert.deepEqual([r.row.status, r.row.error, r.row.verified], ['done', null, r.researched], 'every company it paid to check is a stored lead')
  assert.deepEqual(r.report.stop, { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' })
  assert.equal(r.report.discover?.budget, 'full')
  assert.ok(r.row.spent <= 12.5 && r.row.refusals === 0, 'inside the ledger\'s ceiling, which refused nothing')
})

const largeSearch = { DAZL_SCAN_CAP_CAD: '46.875', DAZL_OWNER_DAY_MAX_USD: '100', DAZL_SEARCH_ACCEPTED_STOP: '290' }

test('the default 150 confirmed companies end a search while there is still money left', async () => {
  const r = await spentBy(research(290), { ...largeSearch, DAZL_SEARCH_CONFIRMED_STOP: undefined })
  assert.equal(r.result, 'done')
  assert.deepEqual([r.researched, r.row.verified, r.scan.leads().length], [150, 150, 150])
  assert.ok(r.settled >= 150 * TURN_USD - 0.01 && r.settled < 25 && r.row.refusals === 0)
  assert.ok(r.scan.calls().every(c => c.status === 'settled' && c.actual_usd !== null))
  assert.equal(r.report.stop ?? null, null)
})

test('an ordinary account, with the per-search ledger set to US$31.25 (CAD 46.875): the search is given the owner\'s US$25', async () => {
  // At ten cents per company the budget can cover more than 150 companies.
  // Leave enough room for the spending limit to be the first one reached.
  const r = await spentBy(research(290), { ...largeSearch, DAZL_SEARCH_CONFIRMED_STOP: '290' })
  assert.equal(r.result, 'done')
  endedAt(r.settled, 25)
  assert.ok(r.researched > 150 && r.researched < 290)
  assert.equal(r.scan.leads().length, r.researched)
  // #1910: the question the search's own budget refused is on the ledger with its reason; every question that was sent is settled
  assert.ok(r.scan.calls().every(c => c.status === 'refused' ? c.reason === 'scan_spend_cap' && c.actual_usd === null : c.status === 'settled' && c.actual_usd !== null))
  assert.deepEqual([r.row.status, r.row.error, r.row.verified], ['done', null, r.researched], 'every company it paid to check is a stored lead')
  assert.deepEqual(r.report.stop, { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' })
  assert.ok(r.row.spent <= 31.25 && r.row.refusals === 0, 'inside the ledger\'s cap, which refused nothing')
})

test('an ordinary account on a ledger left at its default (CAD 5, US$3.33): the search is given 80% of that room, US$2.66', async () => {
  const r = await spentBy(research(40), { DAZL_OWNER_DAY_MAX_USD: '50' })
  assert.equal(r.result, 'done')
  endedAt(r.settled, 3.33 * 0.8)
  assert.equal(r.report.discover?.budget, 'full', 'US$3.33 of room is still a full run, as it was')
})

test('a free scan held to its reserve keeps exactly the budget that reserve gave it: US$0.60 of US$0.75', async () => {
  const trial = { DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture-operator', DAZL_TRIAL_SCAN_RESERVE_USD: '0.75', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '5', DAZL_TRIAL_GLOBAL_DAILY_USD: '10', DAZL_SCAN_CAP_CAD: '18.75' }
  const r = await spentBy(world({ companies: 30, usage: call => call.kind === 'buyer_research_turn' ? costing(0.03) : costing(0.003) }), trial, 'acct-free',
    (db, id) => { db.prepare("UPDATE scan_jobs SET funded_by = 'trial' WHERE id = ?").run(id) })
  assert.ok(r.settled <= 0.6 && r.settled > 0.6 - WORST_CASE_USD - 0.03, `spent ${r.settled} of a budget of 0.60`)
  // the count a US$0.60 budget paid for before this change, measured on the commit before it
  assert.equal(r.researched, TRIAL_COMPANIES)
  assert.equal(r.report.discover?.budget, 'small')
})

test('an account the operator named keeps the budget named for it, whatever is set aside for others', async () => {
  const r = await spentBy(research(40), { DAZL_SEARCH_CAP_USD_BY_USER: 'acct-named:2', DAZL_SCAN_CAP_CAD: '18.75', DAZL_OWNER_DAY_MAX_USD: '50' }, 'acct-named')
  assert.equal(r.result, 'done')
  endedAt(r.settled, 2)
})

test('the built-in finder still reserves US$1.50 for its run, with the ledger at its ceiling too', async () => {
  // Its whole run is one reservation made before it starts; no such reservation may pass US$3.50, and the account's day limit counts it in full.
  const canned: DiscoverResult = { leads: [], seen: [], usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 }, stop: 'end_turn', model: 'claude-opus-5-5', note: null }
  await withEnv({ DAZL_HERMES_SEARCH: undefined, DAZL_SCAN_CAP_CAD: '18.75' }, async () => {
    const scan = await scanOf(world({ companies: 0 }))
    await runJob(scan.db, scan.job, { ...scan.deps, fetchImpl: async () => new Response(null, { status: 403 }), discoverImpl: async () => canned, enrichImpl: null })
    assert.deepEqual(scan.calls().filter(c => c.kind === 'llm.anthropic.web_search').map(c => [c.status, c.reserve_usd]), [['settled', 1.5]])
    assert.equal(scan.report().discover?.budget, 'full')
  })
})
