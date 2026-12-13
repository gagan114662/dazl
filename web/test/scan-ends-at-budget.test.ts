// A search that reaches its own spending limit, as a real scan job (lib/scan/runner.ts): the job finishes done, the leads it
// had stored while it ran are still there, and its report names the limit as the reason it stopped. With nothing confirmed
// before the limit, it ends as the budget stop the person is already told about in plain words.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, scanOf, withEnv, world, type Scan } from './helpers/search-budget-world.ts'
gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { doneNotice } = await import('../lib/scan/done-notice.ts')
const { plainRun, SPEND_LIMIT } = await import('../lib/plain-problem.ts')
const { runStatus } = await import('../lib/run-status.ts')

// The scan's ledger cap is US$1.00 (CAD 1.50 at 1.50), so this search is given US$0.80 whatever a search with more room gets.
const SETTINGS = { DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1' }

test('a scan whose search reaches its budget finishes done, with the leads it stored on the way and the limit named in its report', async () => {
  const real = globalThis.fetch
  let scan!: Scan
  const storedOnTheWay: { id: string; company: string }[] = []
  // The third company is confirmed on its first turn with nobody named yet, and that turn's answer uses the budget up.
  const w = world({ companies: 6, twoTurns: c => c === 'Buyer 2 Offices', usage: call => call.company === 'Buyer 2 Offices' ? costing(0.75) : costing(0.003),
    onModel: call => { if (call.company === 'Buyer 2 Offices') storedOnTheWay.push(...scan.leads()) } })
  globalThis.fetch = w.fetch
  try {
    await withEnv(SETTINGS, async () => {
      scan = await scanOf(w)
      assert.equal(await runJob(scan.db, scan.job, scan.deps), 'done')
      const row = scan.row()
      assert.deepEqual([row.status, row.error, row.verified, row.needs_review, row.candidates], ['done', null, 3, 0, 3])
      assert.deepEqual(scan.leads().map(l => l.company), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'])
      // the two stored while the search ran are the same rows at the end
      assert.deepEqual(storedOnTheWay.map(l => l.company), ['Buyer 0 Offices', 'Buyer 1 Offices'])
      for (const early of storedOnTheWay) assert.ok(scan.leads().some(l => l.id === early.id), `${early.company} is still the row stored during the search`)
      const report = scan.report()
      assert.deepEqual(report.stop, { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' }, 'the report names the limit that stopped it')
      assert.equal(report.discover?.stop, 'end_turn')
      assert.equal(report.discover?.note, 'The search stopped at its spending limit after checking 3 companies. 3 more it had found were not checked.')
      assert.deepEqual(report.discover?.cut_short, ['spend_limit'])
      // nothing was asked of the model after the refusal, and the refusal was the search's own: the ledger refused nothing
      assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'])
      assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_same_places'), [])
      assert.deepEqual(scan.calls().filter(c => c.status !== 'settled'), [], 'every call on the ledger was sent and settled')
      assert.ok(row.spent <= 0.8, `spent ${row.spent} of a budget of 0.80`)
      // what the person reads: a finished search with leads, and that it is partial because it reached its limit
      const shown = await scan.shown()
      assert.equal(shown.outcome.kind, 'leads')
      assert.match(shown.outcome.partial ?? '', /reached its spending limit/)
      assert.deepEqual(doneNotice(shown), { kind: 'partial', label: 'This result is partial', detail: shown.outcome.partial })
    })
  } finally { globalThis.fetch = real }
})

test('a scan whose search reaches its budget before any company is confirmed ends as a spending-limit stop, in plain words', async () => {
  const real = globalThis.fetch
  // The answer that names the companies uses the budget up: no company's research is ever asked for.
  const w = world({ companies: 6, usage: call => call.kind === 'buyer_candidates' ? costing(0.75) : costing(0.003) })
  globalThis.fetch = w.fetch
  try {
    await withEnv(SETTINGS, async () => {
      const scan = await scanOf(w)
      assert.equal(await runJob(scan.db, scan.job, scan.deps), 'failed')
      const row = scan.row()
      assert.deepEqual([row.status, row.error], ['failed', 'spend_refused'])
      assert.deepEqual(scan.leads(), [])
      assert.deepEqual(scan.report().stop, { code: 'spend_refused', spend_refusal_reason: 'scan_spend_cap' })
      assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn'), [])
      const shown = await scan.shown()
      assert.equal(shown.outcome.spend_limit, true)
      assert.equal(plainRun(runStatus(shown.outcome as never, 0)).label, SPEND_LIMIT, 'never an unexplained failure')
    })
  } finally { globalThis.fetch = real }
})
