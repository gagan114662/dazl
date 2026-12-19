// CodeRabbit on #2227: when a search stops on an error after the company-picking step ran, the run report's error path
// (lib/scan/runner.ts, the 'Research stopped before buyer results could be confirmed' report) dropped discover.sorting, so the
// counts were missing exactly when a run needs explaining. Here the answer that names the companies uses the whole budget up:
// the scan fails as the spending-limit stop, and its report still says how many companies were proposed and passed on.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')

const SETTINGS = { DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1' }

// #1910: a search that runs out of room after picking companies now ends finished, with what it has (test/scan-ends-at-budget.test.ts),
// so the error here is a request the provider refused: the first company's research is answered 403, which still stops a search.
test('a search that stops on an error after picking companies keeps the picking counts in its report', async () => {
  const real = globalThis.fetch
  const w = world({ companies: 6, usage: () => costing(0.003), onModel: call => call.kind === 'buyer_research_turn' ? new Response('{}', { status: 403 }) : undefined })
  globalThis.fetch = w.fetch
  try {
    await withEnv(SETTINGS, async () => {
      const scan = await scanOf(w)
      assert.equal(await runJob(scan.db, scan.job, scan.deps), 'failed')
      const discover = scan.report().discover as { stop?: string; sorting?: { batches: number; proposed: number; accepted: number } } | undefined
      assert.equal(discover?.stop, 'error')
      assert.ok(discover?.sorting, `the error report carries the company-picking counts: ${JSON.stringify(discover)}`)
      assert.ok(discover.sorting.batches >= 1)
      assert.ok(discover.sorting.proposed >= 1)
    })
  } finally { globalThis.fetch = real }
})
