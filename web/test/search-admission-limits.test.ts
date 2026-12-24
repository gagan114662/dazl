import test from 'node:test'
import assert from 'node:assert/strict'
import { gatewayEnv, world, withEnv } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')

// The founder comparison admitted 17 companies despite a limit of eight.
// Count starts and progress events as well as the final result. Trimming
// completed leads cannot prevent the requests that exceeded the limit.
for (const [accepted, confirmed, parallel] of [[8, 12, 3], [8, 2, 4], [4, 1, 1]]) {
  test(`#2249 company research respects accepted=${accepted}, confirmed=${confirmed}, parallel=${parallel}`, async () => {
    const network = globalThis.fetch
    const w = world({ companies: 17, holdMs: 2 })
    let found = 0
    try {
      globalThis.fetch = w.fetch
      const results = await withEnv({
        DAZL_SEARCH_ACCEPTED_STOP: String(accepted), DAZL_SEARCH_CONFIRMED_STOP: String(confirmed),
        DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel),
      }, () => runWithoutAccountSpend('test', () => runHermesDiscovery(
        { query: 'bakery Oakville', offer: 'Office bakery catering' },
        { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage, onDiscoveryProgress: p => {
          found = Math.max(found, (p as { found?: number }).found ?? 0)
        } },
      )))
      const expected = Math.min(accepted, confirmed)
      const starts = w.calls.filter(c => c.kind === 'buyer_research_turn' && c.turn === 1)
      assert.equal(starts.length, expected, 'do not start extra research even in the same batch')
      assert.equal(found, expected, 'only announce admitted companies')
      assert.equal(results.leads.length, expected, 'keep every confirmed result')
    } finally { globalThis.fetch = network }
  })
}

test('#2249 an unsuccessful check frees the confirmation slot for a later company', async () => {
  const network = globalThis.fetch
  let miss = true
  const w = world({ companies: 6, onModel: call => {
    if (miss && call.kind === 'buyer_research_turn') {
      miss = false
      return Response.json({
        text: JSON.stringify({ action: 'finish', record: { status: 'not_found' } }), model: 'claude-sonnet-4-6',
        usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      })
    }
  } })
  try {
    globalThis.fetch = w.fetch
    const results = await withEnv({ DAZL_SEARCH_ACCEPTED_STOP: '4', DAZL_SEARCH_CONFIRMED_STOP: '1' },
      () => runWithoutAccountSpend('test', () => runHermesDiscovery(
        { query: 'bakery Oakville', offer: 'Office bakery catering' },
        { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage },
      )))
    const starts = w.calls.filter(c => c.kind === 'buyer_research_turn' && c.turn === 1)
    assert.equal(starts.length, 2)
    assert.equal(results.leads.filter(l => l.proof === 'confirmed').length, 1)
  } finally { globalThis.fetch = network }
})
