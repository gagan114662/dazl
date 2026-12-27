import test from 'node:test'
import assert from 'node:assert/strict'
import { searchCapByUser } from '../lib/scan/search-cap.ts'
import { costing, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

gatewayEnv()
publicDns()
const { runJob } = await import('../lib/scan/runner.ts')

test('a named account gets its own per-search ceiling; nobody else does', () => {
  const env = { DAZL_SEARCH_CAP_USD_BY_USER: 'acct-qa:15, acct-b:5' }
  assert.equal(searchCapByUser('acct-qa', env), 15)
  assert.equal(searchCapByUser('acct-b', env), 5)
  assert.equal(searchCapByUser('acct-other', env), null)
  assert.equal(searchCapByUser('acct-qa', {}), null)
})

test('a wildcard, a missing, zero, negative, non-numeric or absurd amount never lifts anything', () => {
  for (const v of ['*:15', 'acct-qa', 'acct-qa:', 'acct-qa:0', 'acct-qa:-3', 'acct-qa:lots', 'acct-qa:1000', 'acct-qa:15:extra', 'acct-qa:Infinity'])
    assert.equal(searchCapByUser('acct-qa', { DAZL_SEARCH_CAP_USD_BY_USER: v }), null, v)
  assert.equal(searchCapByUser('*', { DAZL_SEARCH_CAP_USD_BY_USER: '*:15' }), null)
})

// Preserve the two operator controls checked by the original per-account search-cap regression.
for (const [name, account, unlimited, admitted] of [
  ['refuses before dispatch when the named ceiling is too low', 'acct-named', 'acct-other', false],
  ['does not apply the named ceiling to another account', 'acct-ordinary', 'acct-other', true],
  ['lets the named unlimited account dispatch despite the finite ceiling', 'acct-named', 'acct-named', true],
] as const) {
  test(`the search ${name}`, async () => {
    const w = world({ companies: 1 })
    const scan = await scanOf(w, account)
    const fetchBefore = globalThis.fetch
    globalThis.fetch = w.fetch
    try {
      // The named ceiling cannot fit the first question's reservation; the default cash cap can.
      await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_MODEL_ACCESS: 'subscription', DAZL_SCAN_CAP_CAD: '1.50',
        DAZL_SCAN_CAP_FX_CAD_PER_USD: '1.50', DAZL_SEARCH_CAP_USD_BY_USER: 'acct-named:0.08', DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: unlimited },
      () => runJob(scan.db, scan.job, scan.deps))
      assert.equal(w.calls.some(call => call.kind === 'buyer_venues'), admitted)
      if (admitted) assert.ok(scan.calls().some(call => call.kind === 'llm.anthropic' && call.status === 'settled'))
      else {
        assert.equal(w.calls.length, 0)
        assert.ok(scan.calls().some(call => call.kind === 'llm.anthropic' && call.status === 'refused' && call.reason === 'scan_spend_cap'))
      }
    } finally { globalThis.fetch = fetchBefore; scan.db.close() }
  })
}

// The per-account override replaces the ordinary ceiling in both directions; it is not a second, lower cap.
test('a higher named ceiling admits the research turn the ordinary ceiling refuses', async () => {
  for (const [account, admitsResearch] of [['acct-ordinary', false], ['acct-named', true]] as const) {
    const w = world({ companies: 1, usage: call => costing(call.kind === 'buyer_candidates' ? 0.75 : 0.003) })
    const scan = await scanOf(w, account)
    const fetchBefore = globalThis.fetch
    globalThis.fetch = w.fetch
    try {
      // CAD 1.50 reserves USD 1.00: the next worst-case hold fits USD 0.95 but not the ordinary USD 0.80 model ceiling.
      const result = await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_MODEL_ACCESS: 'subscription', DAZL_SCAN_CAP_CAD: '1.50',
        DAZL_SCAN_CAP_FX_CAD_PER_USD: '1.50', DAZL_SEARCH_CAP_USD_BY_USER: 'acct-named:0.95',
        DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: undefined, DAZL_SEARCH_RESEARCH_PARALLEL: '1' },
      () => runJob(scan.db, scan.job, scan.deps))
      assert.equal(result, 'done', account)
      assert.equal(w.calls.filter(call => call.kind === 'buyer_candidates').length, 1, account)
      assert.equal(w.calls.filter(call => call.kind === 'buyer_research_turn').length, Number(admitsResearch), account)
      const refusals = scan.calls().filter(call => call.status === 'refused')
      assert.deepEqual(refusals.map(call => [call.kind, call.reason]), admitsResearch ? [] : [['llm.anthropic', 'scan_spend_cap']], account)
      assert.equal(scan.row().refusals, 0, 'the transport cash cap did not refuse either scan')
    } finally { globalThis.fetch = fetchBefore; scan.db.close() }
  }
})
