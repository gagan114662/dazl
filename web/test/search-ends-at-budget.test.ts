// A search that reaches its own spending limit has ended, not failed: it starts no new work, lets the research already
// running finish or stop cleanly, asks nothing more of the model, and returns every company it had checked, saying in plain
// words where it stopped. Anything that is not the search's own budget still fails it, exactly as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
process.env.DAZL_SEARCH_RESEARCH_PARALLEL = '1'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { outcomeInputs } = await import('../lib/scan/progress.ts')
const { isShown } = await import('../lib/discover/check.ts')

const input = { query: 'bakery Oakville', offer: 'Office bakery catering' }
const usedUp = costing(0.95)   // one answer that leaves no room for another request under a US$1 budget

test('a search that reaches its budget returns every company it had checked and says where it stopped', async () => {
  const real = globalThis.fetch
  // Six companies, researched one at a time. The third is confirmed on its first turn and still has no person; the answer
  // to that turn uses the budget up, so its second turn and the three companies after it never get a model call.
  const w = world({ companies: 6, twoTurns: c => c === 'Buyer 2 Offices', usage: call => call.company === 'Buyer 2 Offices' ? usedUp : costing(0.003) })
  const streamed: string[] = []
  globalThis.fetch = w.fetch
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage, onLeadVerified: l => { if (l.proof === 'confirmed' && isShown(l)) streamed.push(l.company) } }))
    assert.equal(r.stop, 'end_turn', `ended as a failure: ${r.note}`)
    assert.equal(r.failure, undefined)
    assert.deepEqual(r.leads.map(l => l.company).sort(), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'], 'the companies checked before the limit, and the one cut off after it was confirmed')
    assert.ok(r.leads.every(l => l.proof === 'confirmed' && isShown(l)))
    assert.deepEqual([...new Set(streamed)].sort(), r.leads.map(l => l.company).sort(), 'every lead shown during the search is in the result')
    assert.equal(r.leads.find(l => l.company === 'Buyer 2 Offices')!.contact_research?.reason, 'research_budget_stopped', 'its contact research says why it ended')
    assert.equal(r.leads.find(l => l.company === 'Buyer 0 Offices')!.email, 'dana.ruiz@buyer0.fixture.test', 'a finished company keeps its contact')
    // nothing was asked of the model after the refusal: no later research turn, no new company, no same-place question
    assert.equal(w.calls.filter(c => c.company === 'Buyer 2 Offices').length, 1)
    assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn' && /Buyer [345] /.test(c.company ?? '')), [])
    assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_same_places'), [], 'the same-place question needs a model call: skipped')
    assert.deepEqual(r.budget_stop, { reason: 'scan_spend_cap', checked: 3, unchecked: 3 })
    assert.equal(r.note, 'The search stopped at its spending limit after checking 3 companies. 3 more it had found were not checked.')
    assert.deepEqual(r.cut_short, ['spend_limit'])
    const said = outcomeInputs({ discover: { stop: r.stop, cut_short: r.cut_short } }, [{ collector: 'search:claude_discover', status: 'ok', detail: null }] as never, 'done').partial_sources.join(' ')
    assert.match(said, /reached its spending limit/)
    assert.ok(r.usage.usd <= 1, 'the budget was not passed')
  } finally { globalThis.fetch = real }
})

test('control: the same search with room to finish checks all six, asks the same-place question and carries no such note', async () => {
  const real = globalThis.fetch
  const w = world({ companies: 6, twoTurns: c => c === 'Buyer 2 Offices' })
  globalThis.fetch = w.fetch
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(r.leads.length, 6)
    assert.equal(w.calls.filter(c => c.kind === 'buyer_same_places').length, 1, 'these names are near enough to be asked about, so the skip above is a real one')
    assert.equal(r.budget_stop, undefined); assert.equal(r.cut_short, undefined)
    assert.equal(r.note, 'Buyer research and source verification completed')
  } finally { globalThis.fetch = real }
})

// #1910: it used to throw the refusal here, and the scan failed with nothing saved. Running out of room is where a search ends, not an error.
test('a search that reaches its budget before any company was confirmed ends there too, with nothing to keep and the limit named', async () => {
  const real = globalThis.fetch
  // The answer that names the companies uses the budget up: the first research turn of the first company is refused.
  const w = world({ companies: 6, usage: call => call.kind === 'buyer_candidates' ? usedUp : costing(0.003) })
  const streamed: string[] = []
  globalThis.fetch = w.fetch
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage, onLeadVerified: l => { streamed.push(l.company) } }))
    assert.equal(r.stop, 'end_turn'); assert.equal(r.failure, undefined)
    assert.deepEqual(r.budget_stop, { reason: 'scan_spend_cap', checked: 0, unchecked: 6 })
    assert.equal(r.note, 'The search stopped at its spending limit after checking 0 companies. 6 more it had found were not checked.')
    assert.deepEqual(r.cut_short, ['spend_limit'])
    assert.deepEqual(r.leads, []); assert.deepEqual(streamed, [])
    assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn'), [], 'no research turn was sent')
  } finally { globalThis.fetch = real }
})
