// What is NOT the search's own budget still ends a scan the way it always did, with companies already confirmed or not: the
// person stopping it, another worker taking the job over, a paid step whose cost is not known, a credential the provider
// rejects, and the account's own day or month limit. Each happens here while the third company is being researched, with two
// companies already stored, so a search that kept its leads and finished done would show.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, scanOf, withEnv, world, type ModelCall, type Scan } from './helpers/search-budget-world.ts'
gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { reserveScanSpend, runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { cancelJob } = await import('../lib/scan/store.ts')

const SETTINGS = { DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1' }
const third = (call: ModelCall) => call.company === 'Buyer 2 Offices'
const researched = (calls: ModelCall[]) => calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company)

// Runs one scan in which `happens` takes place as the third company's first research turn arrives.
async function scanWhere(happens: (scan: Scan, call: ModelCall) => Response | void | Promise<Response | void>, settings: Record<string, string> = {}) {
  const real = globalThis.fetch
  let scan!: Scan
  const stored: string[] = []
  const w = world({ companies: 6, onModel: call => { if (!third(call)) return; stored.push(...scan.leads().map(l => l.company)); return happens(scan, call) } })
  globalThis.fetch = w.fetch
  try {
    return await withEnv({ ...SETTINGS, ...settings }, async () => {
      scan = await scanOf(w)
      const result = await runJob(scan.db, scan.job, scan.deps)
      assert.deepEqual(stored, ['Buyer 0 Offices', 'Buyer 1 Offices'], 'two companies were confirmed and stored before it happened')
      return { scan, result, w, shown: await scan.shown() }
    })
  } finally { globalThis.fetch = real }
}

test('an abort: a stopped search returns nothing, whatever it had confirmed', async () => {
  const real = globalThis.fetch
  const stop = new AbortController(), confirmed: string[] = []
  const w = world({ companies: 6, onModel: call => { if (third(call)) stop.abort() } })
  globalThis.fetch = w.fetch
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, { apiKey: 'fixture', maxUsd: 1, signal: stop.signal, readPage: w.readPage, onLeadVerified: l => { confirmed.push(l.company) } }))
    assert.deepEqual(confirmed, ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'], 'the answer already on its way was still read')
    assert.equal(r.stop, 'error'); assert.equal(r.failure?.name, 'AbortError'); assert.deepEqual(r.leads, [])
    assert.deepEqual(researched(w.calls), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'], 'no company was started after the stop')
  } finally { globalThis.fetch = real }
})

test('the person stops the scan while it runs: the run ends without finishing the job, which stays as the stop left it', async () => {
  const { scan, result, w } = await scanWhere(scan => { cancelJob(scan.db, 'acct-ordinary', scan.id) })
  assert.equal(result, 'failed')
  const row = scan.row()
  // a stopped search with stored leads keeps them and says it was stopped: that is the stop's own rule (lib/scan/store.ts), and the run wrote nothing over it
  assert.deepEqual([row.status, row.error, row.verified, row.candidates], ['done', 'stopped_early', null, null])
  assert.equal(scan.report().stop ?? null, null)
  assert.deepEqual(researched(w.calls), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'])
})

test('a lost claim: another worker takes the job over, and this run neither finishes it nor spends on it again', async () => {
  const { scan, result, w } = await scanWhere(scan => { scan.db.prepare('UPDATE scan_jobs SET attempts = attempts + 1 WHERE id = ?').run(scan.id) })
  assert.equal(result, 'failed')
  const row = scan.row()
  assert.deepEqual([row.status, row.error, row.attempts, row.verified], ['running', null, 2, null], 'the job is the new attempt\'s: still running, not finished by the old one')
  assert.deepEqual(researched(w.calls), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'])
  assert.deepEqual(scan.calls().filter(c => c.status === 'reserved'), [], 'nothing of the old attempt is left unsettled')
})

test('accounting_uncertain: a paid step of the attempt may have been billed, so the scan fails and keeps no result', async () => {
  const { scan, result, w, shown } = await scanWhere(async () => { (await reserveScanSpend('render', () => 0.01))!.uncertain() })
  assert.equal(result, 'failed')
  const row = scan.row()
  assert.deepEqual([row.status, row.error, row.verified, row.candidates], ['failed', 'accounting_uncertain', null, null])
  assert.equal(scan.report().stop?.code, 'accounting_uncertain')
  assert.deepEqual(researched(w.calls), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'])
  assert.equal(shown.outcome.label, 'Failed - search:claude_discover had an error; one paid step counted as billed ($0.01)')
})

test('a rejected credential: the provider refuses the request, and the scan fails with that', async () => {
  const { scan, result, w } = await scanWhere(() => Response.json({ error: 'unauthorized' }, { status: 401 }))
  assert.equal(result, 'failed')
  const row = scan.row()
  assert.deepEqual([row.status, row.error, row.verified, row.candidates], ['failed', 'provider_rejected', null, null])
  assert.equal(scan.report().stop?.code, 'provider_rejected')
  assert.deepEqual(researched(w.calls), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'], 'nothing was sent after the refusal')
})

test('owner_pool_limit: the account\'s day limit refuses the next question, and the scan fails as a stop by that limit', async () => {
  // The account may spend US$0.20 today. Two companies at five cents each leave no room for the worst case of the third's first question.
  const real = globalThis.fetch
  const w = world({ companies: 6, usage: call => call.kind === 'buyer_research_turn' ? costing(0.05) : costing(0.003) })
  globalThis.fetch = w.fetch
  try {
    await withEnv({ ...SETTINGS, DAZL_OWNER_DAY_MAX_USD: '0.2' }, async () => {
      const scan = await scanOf(w)
      assert.equal(await runJob(scan.db, scan.job, scan.deps), 'failed')
      const row = scan.row()
      assert.deepEqual([row.status, row.error, row.verified, row.candidates], ['failed', 'budget_stopped', null, null])
      assert.deepEqual(scan.report().stop, { code: 'budget_stopped', spend_refusal_reason: 'owner_pool_limit' })
      assert.deepEqual(scan.calls().filter(c => c.status === 'refused').map(c => c.reason), ['owner_pool_limit'])
      assert.deepEqual(researched(w.calls), ['Buyer 0 Offices', 'Buyer 1 Offices'], 'two companies were researched and confirmed before the limit; the third was never asked about')
      assert.deepEqual(scan.leads().map(l => l.company), ['Buyer 0 Offices', 'Buyer 1 Offices'])
      const shown = await scan.shown()
      assert.equal(shown.outcome.label, 'Stopped by the shared account spending limit - not an empty search')
      assert.equal(shown.outcome.spend_limit, undefined, 'not this search\'s own limit')
    })
  } finally { globalThis.fetch = real }
})
