// #2608 (owner's staging search, 2026-12-23): a priced search under a trial's spending limit accepted five companies from its first
// sorting answer, researched two of them at a time, and kept sorting the rest of its pages while the other three waited. Nine more
// sorting answers found one company between them and spent about half the money; both companies being researched were cut off
// before a contact, and the search ended at its limit with five accepted companies never researched. The numbers below are that
// search's own: a sorting answer cost about two cents and a research turn about one, and a researched company asked eight or nine.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, withEnv, world, type ModelCall } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { isShown } = await import('../lib/discover/check.ts')

const input = { query: 'bakery Oakville', offer: 'Office bakery catering' }
const SORTING_USD = 0.02, TURN_USD = 0.009, TURNS = 8
const reply = (value: unknown, usd: number) => Response.json({ text: JSON.stringify(value), model: 'claude-sonnet-4-6', usage: { ...costing(usd), cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
// The first sorting answer accepts its six companies, as the world answers it; every later one finds none. Each company's research
// searches seven times and finishes on its eighth turn.
function spendWorld({ sorting = SORTING_USD, turn = TURN_USD } = {}) {
  let firstSorting: number | null = null
  return world({ companies: 60, holdMs: 5, usage: call => costing(call.kind === 'buyer_candidates' ? sorting : call.kind === 'buyer_research_turn' ? turn : 0.003), onModel: (call: ModelCall) => {
    if (call.kind === 'buyer_candidates') { firstSorting ??= call.n; if (call.n !== firstSorting) return reply({ candidates: [] }, sorting) }
    if (call.kind === 'buyer_research_turn' && call.turn < TURNS) return reply({ action: 'search', queries: [`${call.company} team ${call.turn}`] }, turn)
  } })
}
// five research slots, as staging sets for the operator's own plans (#2607)
async function search(w: ReturnType<typeof spendWorld>, maxUsd = 0.6) {
  const real = globalThis.fetch
  globalThis.fetch = w.fetch
  try {
    return await withEnv({ DAZL_SEARCH_RESEARCH_PARALLEL: '5' }, () => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd, readPage: w.readPage })))
  } finally { globalThis.fetch = real }
}

for (const [name, prices] of [
  ['at the staging search\'s own prices', {}],
  ['when a research turn costs ten times a sorting answer', { sorting: 0.003, turn: 0.03 }],
] as const) {
  test(`a priced search spends its limit on the companies it accepted before sorting more pages, ${name}`, async () => {
    const w = spendWorld(prices)
    const r = await search(w)
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    const turns = w.calls.filter(c => c.kind === 'buyer_research_turn'), started = [...new Set(turns.map(c => c.company!))]
    assert.equal(w.calls.filter(c => c.kind === 'buyer_candidates').length, 1, 'no sorting question was asked while accepted companies needed the money left')
    // only the last company taken on may be cut off by the limit; every one before it is researched to its end and is a lead with a contact
    const finished = started.slice(0, -1), last = started[started.length - 1]
    assert.ok(finished.length >= 1, `${started.length} companies researched`)
    for (const company of finished) assert.equal(turns.filter(c => c.company === company).length, TURNS, `${company} was researched to its end`)
    assert.ok(turns.findIndex(c => c.company === last) > Math.max(...finished.map(f => turns.findLastIndex(c => c.company === f))), 'the last company was taken on only after the others had finished')
    const withContact = r.leads.filter(l => l.proof === 'confirmed' && isShown(l) && l.email).map(l => l.company)
    for (const company of finished) assert.ok(withContact.includes(company), `${company} is a lead with its contact`)
    assert.ok(r.leads.filter(l => l.contact_research?.reason === 'research_budget_stopped').every(l => l.company === last), 'no other research was cut off')
    // the six accepted companies are either researched or counted as not checked, and the words say where the search stopped
    assert.equal(r.budget_stop?.reason, 'scan_spend_cap')
    assert.equal(r.budget_stop!.checked + r.budget_stop!.unchecked, 6)
    assert.deepEqual(r.cut_short, ['spend_limit'])
    assert.ok(r.usage.usd <= 0.6)
  })
}

test('priced research overlaps after one complete company prices its growing prompts', async () => {
  // Startup samples a whole company; a larger finite budget must still permit parallel research afterwards.
  const w = spendWorld()
  await search(w, 2)
  const turns = w.calls.filter(c => c.kind === 'buyer_research_turn'), [first, second, third] = [...new Set(turns.map(c => c.company!))]
  assert.ok(third, 'three companies were researched')
  assert.ok(turns.findIndex(c => c.company === second) > turns.findLastIndex(c => c.company === first), 'the first company finishes before fan-out')
  assert.ok(turns.findIndex(c => c.company === third) < turns.findLastIndex(c => c.company === second), 'subsequent companies overlap')
})

// #2608 independent review: the first cheap answer cannot price every later answer.
test('a cheap first research answer does not leave several admitted companies unfinished', async () => {
  let firstSorting: number | null = null
  let researchTurns = 0
  const w = world({ companies: 60, holdMs: 5, usage: call => costing(call.kind === 'buyer_candidates' ? SORTING_USD : call.kind === 'buyer_research_turn' ? 0.0229 : 0.003), onModel: (call: ModelCall) => {
    if (call.kind === 'buyer_candidates') { firstSorting ??= call.n; if (call.n !== firstSorting) return reply({ candidates: [] }, SORTING_USD) }
    if (call.kind === 'buyer_research_turn') {
      const price = ++researchTurns === 1 ? 0.0025 : 0.0229
      if (call.turn < TURNS) return reply({ action: 'search', queries: [`${call.company} team ${call.turn}`] }, price)
    }
  } })
  const r = await search(w)
  const turns = w.calls.filter(c => c.kind === 'buyer_research_turn')
  const started = [...new Set(turns.map(c => c.company!))]
  const incomplete = started.filter(company => turns.filter(c => c.company === company).length < TURNS)
  assert.ok(incomplete.length <= 1, `${incomplete.length} of ${started.length} companies left unfinished`)
  assert.ok(r.usage.usd <= 0.6)
})

// Independent review: growing prompts make later questions dearer, even after two priced replies.
test('gradually increasing research prices finish companies before using up the search limit', async () => {
  let firstSorting: number | null = null
  const w = world({ companies: 60, holdMs: 5, usage: call => costing(call.kind === 'buyer_candidates' ? SORTING_USD : call.kind === 'buyer_research_turn' ? 0.005 * call.turn : 0.003), onModel: call => {
    if (call.kind === 'buyer_candidates') { firstSorting ??= call.n; if (call.n !== firstSorting) return reply({ candidates: [] }, SORTING_USD) }
    if (call.kind === 'buyer_research_turn' && call.turn < TURNS) return reply({ action: 'search', queries: [`${call.company} team ${call.turn}`] }, 0.005 * call.turn)
  } })
  const r = await search(w)
  const turns = w.calls.filter(c => c.kind === 'buyer_research_turn')
  const started = [...new Set(turns.map(c => c.company!))]
  const finished = started.filter(company => turns.filter(c => c.company === company).length === TURNS)
  assert.ok(finished.length >= 1, `${started.length} started, none finished`)
  assert.ok(started.length - finished.length <= 1, `${started.length - finished.length} companies unfinished`)
  for (const company of finished) assert.ok(r.leads.some(l => l.company === company && l.proof === 'confirmed' && isShown(l) && l.email), `${company} has a proved contact`)
  assert.ok(r.usage.usd <= 0.6)
})
