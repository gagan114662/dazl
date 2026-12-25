// #2706: a search could stay "running" for hours with no progress. Its attempt was alive and renewed its claim at every step, so
// the stale-claim reaper never ended it, and no time limit is set by default. A search that saves no lead and changes nothing on
// its live company list for an hour now ends as stopped: it keeps the leads it saved and says it was stopped for making no
// progress. Real searches (the in-process search service, model gateway and pages of test/helpers/search-budget-world.ts) on a
// clock the test moves: the hour passes while one company's research is under way.
import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT, gatewayEnv, scanOf, withEnv, world, type ModelCall } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'
import type { ScanFailureEvent } from '../lib/scan/failure-report.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { retrySearchBody } = await import('../lib/scan/retry-same-search.ts')
const { setScanFailureReporter, resetScanFailureReports } = await import('../lib/scan/failure-report.ts')

const MINUTE = 60_000

// The search, with `step` run on each model request against the job's clock (ms) before it is answered. Research is one company
// at a time, so the companies before the one the hour passes on are confirmed and saved first.
async function search(twoTurns: string | null, step: (call: ModelCall, clock: { ms: number }) => void) {
  const clock = { ms: Date.UTC(2026, 11, 25, 14) }
  const w = world({ companies: 6, twoTurns: company => company === twoTurns, onModel: call => { step(call, clock) } })
  const previous = globalThis.fetch
  globalThis.fetch = async (input, init) => new URL(String(input)).pathname === '/health' ? Response.json(CONTRACT) : w.fetch(input, init)
  const reported: ScanFailureEvent[] = []
  resetScanFailureReports()
  const restore = setScanFailureReporter(e => { reported.push(e) })
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', SITECRAWL_ENABLED: '0' }, async () => {
      const scan = await scanOf(w)
      const result = await runJob(scan.db, scan.job, { ...scan.deps, clock: () => clock.ms })
      return { result, scan, w, reported }
    })
  } finally { globalThis.fetch = previous; restore() }
}
const hourPassesOn = (company: string) => (call: ModelCall, clock: { ms: number }) => {
  if (call.kind === 'buyer_research_turn' && call.company === company && call.turn === 1) clock.ms += 61 * MINUTE
}

test('#2706 a search with no progress for an hour ends as stopped, keeps the leads it saved and says so', async () => {
  const { scan, w, reported } = await search('Buyer 2 Offices', hourPassesOn('Buyer 2 Offices'))
  assert.deepEqual([scan.row().status, scan.row().error], ['done', 'stalled'])
  assert.deepEqual(scan.leads().map(l => l.company), ['Buyer 0 Offices', 'Buyer 1 Offices'])
  const last = w.calls.at(-1)!
  assert.deepEqual([last.company, last.turn], ['Buyer 2 Offices', 1], 'no request after the hour without progress')
  const shown = await scan.shown()
  assert.deepEqual([shown.status, shown.lead_count, shown.outcome.kind, shown.outcome.label], ['done', 2, 'leads', 'Stopped - no progress for 1 hour - 2 leads kept'])
  assert.equal(shown.outcome.partial, 'This search made no progress for 1 hour, so dazl stopped it - the result may be incomplete.')
  assert.deepEqual(reported.map(e => [e.code, e.job]), [['stalled', scan.id]], 'reported once as a fault')
})

test('#2706 a search stopped for no progress before any lead says so and can be run again', async () => {
  const { scan, reported } = await search('Buyer 0 Offices', hourPassesOn('Buyer 0 Offices'))
  assert.deepEqual([scan.row().status, scan.row().error, scan.leads().length], ['failed', 'stalled', 0])
  const shown = await scan.shown()
  assert.deepEqual([shown.status, shown.lead_count, shown.outcome.kind, shown.outcome.label], ['failed', 0, 'stopped', 'Stopped - no progress for 1 hour'])
  assert.equal(shown.outcome.detail, "This search made no progress for 1 hour, so dazl stopped it. dazl didn't charge you for this search. Nothing was concluded about whether leads exist.")
  assert.equal((await retrySearchBody(scan.db, scan.job.user_id, scan.id))?.query, 'bakery Oakville', 'the same search can run again')
  assert.deepEqual(reported.map(e => e.code), ['stalled'])
})

test('#2706 a search that keeps making progress is not stopped, however long it runs', async () => {
  // 40 minutes pass on every company's research: four hours in all, never an hour without a company checked or a lead saved.
  const { result, scan, w, reported } = await search(null, (call, clock) => { if (call.kind === 'buyer_research_turn') clock.ms += 40 * MINUTE })
  assert.equal(result, 'done')
  assert.deepEqual([scan.row().status, scan.row().error], ['done', null])
  assert.deepEqual(scan.leads().map(l => l.company), w.companies)
  assert.deepEqual(reported, [])
})
