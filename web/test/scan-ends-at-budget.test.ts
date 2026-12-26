// A search that reaches its own spending limit, as a real scan job (lib/scan/runner.ts): the job finishes done, the leads it
// had stored while it ran are still there, and its report names the limit as the reason it stopped. With nothing confirmed
// before the limit it finishes the same way (#1910): done and partial, never failed. Only a search whose first question the
// limit refuses could not start, and fails as the limit stop.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, scanOf, withEnv, world, type Scan } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'
import { until } from './helpers/until.ts'
import { accountLimits } from '../lib/llm/spend-pool.ts'
import { reserveScanSpend, runWithAccountSpend, unitCostUsd } from '../lib/scan/spend-cap.ts'

publicDns()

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
      // nothing was asked of the model after the refusal. The refusal was the search's own budget, and it is on the ledger (#1910)
      assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company), ['Buyer 0 Offices', 'Buyer 1 Offices', 'Buyer 2 Offices'])
      assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_same_places'), [])
      assert.deepEqual(scan.calls().filter(c => c.status !== 'settled').map(c => [c.kind, c.status, c.reason, c.actual_usd]), [['llm.anthropic', 'refused', 'scan_spend_cap', null]], 'every call that was sent is settled; the one refused is recorded with its reason')
      assert.equal(row.refusals, 0, 'the ledger\'s own cap refused nothing')
      assert.ok(row.spent <= 0.8, `spent ${row.spent} of a budget of 0.80`)
      // what the person reads: a finished search with leads, and that it is partial because it reached its limit
      const shown = await scan.shown()
      assert.equal(shown.outcome.kind, 'leads')
      assert.match(shown.outcome.partial ?? '', /reached its spending limit/)
      assert.deepEqual(doneNotice(shown), { kind: 'partial', label: 'This result is partial', detail: shown.outcome.partial })
    })
  } finally { globalThis.fetch = real }
})

// #1910 (production, 2026-12-19): this used to fail the scan as spend_refused with "This search hit its spending limit. Contact us
// to raise it." and nothing kept. The search ran, so it ends finished and says why it is partial.
test('a scan whose search reaches its budget before any company is confirmed finishes done and partial, with the limit named in plain words', async () => {
  const real = globalThis.fetch
  // The answer that names the companies uses the budget up: no company's research is ever asked for.
  const w = world({ companies: 6, usage: call => call.kind === 'buyer_candidates' ? costing(0.75) : costing(0.003) })
  globalThis.fetch = w.fetch
  try {
    await withEnv(SETTINGS, async () => {
      const scan = await scanOf(w)
      assert.equal(await runJob(scan.db, scan.job, scan.deps), 'done')
      const row = scan.row()
      assert.deepEqual([row.status, row.error, row.verified, row.needs_review, row.candidates], ['done', null, 0, 0, 0])
      assert.deepEqual(scan.leads(), [])
      assert.deepEqual(scan.report().stop, { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' })
      assert.equal(scan.report().discover?.stop, 'end_turn')
      assert.equal(scan.report().discover?.note, 'The search stopped at its spending limit after checking 0 companies. 6 more it had found were not checked.')
      assert.deepEqual(scan.report().discover?.cut_short, ['spend_limit'])
      assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn'), [])
      assert.deepEqual(scan.calls().filter(c => c.status !== 'settled').map(c => [c.status, c.reason]), [['refused', 'scan_spend_cap']], 'the refused question is on the ledger')
      const shown = await scan.shown()
      assert.equal(shown.outcome.kind, 'none_extracted')
      assert.match(shown.outcome.detail ?? '', /^The search reached its spending limit before it finished checking any company it had found\. This does not show that no matching companies exist\./)
      assert.doesNotMatch(shown.outcome.detail ?? '', /rewording|returned no candidates/)
      assert.equal(shown.outcome.spend_limit, undefined)
      assert.notEqual(plainRun(runStatus(shown.outcome as never, 0)).label, SPEND_LIMIT, 'never "contact us to raise it" for a search that ran')
      assert.match(shown.outcome.partial ?? '', /reached its spending limit/)
    })
  } finally { globalThis.fetch = real }
})

// The account's own windows (lib/llm/spend-pool.ts: a day and a month, DAZL_OWNER_DAY_MAX_USD and DAZL_OWNER_MONTH_MAX_USD) count every
// question's worst case. One of them refusing a question in the middle of a search ends it as its budget does, and the note says so.
for (const [window, limits] of [['day', { DAZL_OWNER_DAY_MAX_USD: '0.45', DAZL_OWNER_MONTH_MAX_USD: '50' }], ['month', { DAZL_OWNER_DAY_MAX_USD: '50', DAZL_OWNER_MONTH_MAX_USD: '0.45' }]] as const) {
  test(`the account's ${window} window refusing the next question ends the scan the same way: done, with its leads, and that limit named`, async () => {
    // #2726: a past paid lookup leaves enough account room for the plan and one in-flight research turn, not two.
    const real = globalThis.fetch
    let scan!: Scan
    const w = world({ companies: 6, onModel: async call => {
      if (call.company === 'Buyer 1 Offices') {
        await until(() => scan.calls().some(r => r.reason === 'owner_pool_limit'), 'the next in-flight reservation is refused')
      }
    } })
    globalThis.fetch = w.fetch
    try {
      await withEnv({ ...SETTINGS, ...limits, DAZL_SEARCH_RESEARCH_PARALLEL: '2' }, async () => {
        scan = await scanOf(w)
        const tenantId = scan.job.user_id
        await runWithAccountSpend({ db: scan.db, tenantId, limits: accountLimits(tenantId) }, async () => {
          const hold = await reserveScanSpend('clay.lookup', () => unitCostUsd('clay.lookup', 1))
          assert.ok(hold)
          await hold.settle(hold.usd)
        })
        assert.equal(await runJob(scan.db, scan.job, scan.deps), 'done')
        const row = scan.row()
        assert.deepEqual([row.status, row.error, row.verified, row.needs_review], ['done', null, 2, 0])
        assert.deepEqual(scan.leads().map(l => l.company), ['Buyer 0 Offices', 'Buyer 1 Offices'])
        assert.deepEqual(scan.report().stop, { code: 'budget_stopped', spend_refusal_reason: 'owner_pool_limit' }, 'the report names the account\'s limit, not the search\'s')
        assert.equal(scan.report().discover?.note, 'The search stopped at the account\'s daily or monthly AI limit after checking 2 companies. 4 more it had found were not checked.')
        assert.deepEqual(scan.report().discover?.cut_short, ['account_spend_limit'])
        assert.deepEqual(scan.calls().filter(c => c.status === 'refused').map(c => c.reason), ['owner_pool_limit'], 'one question was refused, and nothing was asked after it')
        assert.ok(scan.calls().filter(c => c.status === 'settled').every(c => c.actual_usd === 0))
        assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company), ['Buyer 0 Offices', 'Buyer 1 Offices'])
        assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_same_places'), [])
        const shown = await scan.shown()
        assert.equal(shown.outcome.kind, 'leads')
        assert.match(shown.outcome.partial ?? '', /the account reached its daily or monthly AI limit/)
        assert.deepEqual(doneNotice(shown), { kind: 'partial', label: 'This result is partial', detail: shown.outcome.partial })
      })
    } finally { globalThis.fetch = real }
  })
  test(`the account's ${window} window refusing the first question, with nothing confirmed, fails the scan as the limit stop it was`, async () => {
    const real = globalThis.fetch
    const w = world({ companies: 6 })
    globalThis.fetch = w.fetch
    try {
      // one cent in that window is less than the worst case of any question
      await withEnv({ ...SETTINGS, ...limits, [window === 'day' ? 'DAZL_OWNER_DAY_MAX_USD' : 'DAZL_OWNER_MONTH_MAX_USD']: '0.01' }, async () => {
        const scan = await scanOf(w)
        assert.equal(await runJob(scan.db, scan.job, scan.deps), 'failed')
        const row = scan.row()
        assert.deepEqual([row.status, row.error], ['failed', 'budget_stopped'])
        assert.deepEqual(scan.report().stop, { code: 'budget_stopped', spend_refusal_reason: 'owner_pool_limit' })
        assert.deepEqual(scan.leads(), [])
        assert.equal((await scan.shown()).outcome.label, 'Stopped by the shared account spending limit - not an empty search')
      })
    } finally { globalThis.fetch = real }
  })
}

test('several questions in flight at once: what they have set aside never makes the ledger refuse one; the scan ends at its own budget, done with its leads', async () => {
  // Six companies are researched at once, and each question holds its worst case (about eleven cents) on the ledger while it is out. The
  // ledger's cap is US$1.00 and the search's budget US$0.80. #1910: the search counts what its questions in flight have set aside and
  // waits for an answer when the next one does not fit beside them, so the ledger is never asked for more than it has (it used to
  // refuse one, over_cap, with half the budget unspent) and the search goes on to its own budget.
  const real = globalThis.fetch
  const w = world({ companies: 30, usage: call => call.kind === 'buyer_research_turn' ? costing(0.05) : costing(0.003) })
  globalThis.fetch = w.fetch
  try {
    await withEnv({ ...SETTINGS, DAZL_SEARCH_RESEARCH_PARALLEL: '6' }, async () => {
      const scan = await scanOf(w)
      assert.equal(await runJob(scan.db, scan.job, scan.deps), 'done')
      const row = scan.row(), refused = scan.calls().filter(c => c.status === 'refused').map(c => c.reason)
      assert.ok(refused.length > 0 && refused.every(r => r === 'scan_spend_cap'), `only the search's own budget refused a question: ${JSON.stringify(refused)}`)
      assert.ok(refused.length <= 2, `one row for each step the limit refused, not one for each of the six companies in flight: ${refused.length}`)
      assert.equal(row.refusals, 0, 'the ledger\'s cap refused nothing')
      assert.deepEqual([row.status, row.error], ['done', null])
      assert.deepEqual(scan.report().stop, { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' })
      // Each fixture page refers to one company. Classification and research are separate requests.
      const paidFor = [...new Set(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company))].sort()
      assert.ok(paidFor.length >= 13, `${paidFor.length} companies were researched: all that US$0.80 pays for at five cents each`)
      assert.deepEqual(scan.leads().map(l => l.company), paidFor)
      assert.equal(row.verified, paidFor.length)
      const unclassified = w.docs.filter(d => !w.classifiedUrls.has(d.url)).length
      const unchecked = w.docs.filter(d => w.classifiedUrls.has(d.url) && !paidFor.includes(d.title)).length
      const uncheckedText = unchecked ? ` ${unchecked} more it had found ${unchecked === 1 ? 'was' : 'were'} not checked.` : ''
      const unreadText = unclassified ? ` ${unclassified} ${unclassified === 1 ? 'page' : 'pages'} it had found ${unclassified === 1 ? 'was' : 'were'} not read.` : ''
      assert.equal(scan.report().discover?.note, `The search stopped at its spending limit after checking ${paidFor.length} companies.${uncheckedText}${unreadText}`)
      const settled = scan.calls().filter(c => c.status === 'settled').reduce((sum, c) => sum + (c.actual_usd ?? 0), 0)
      assert.ok(settled <= 0.8 + 1e-9 && row.spent <= 0.8 + 1e-9, `the search stayed inside its budget: ${settled}`)
      assert.deepEqual(scan.calls().filter(c => c.status === 'reserved'), [], 'nothing is left held')
    })
  } finally { globalThis.fetch = real }
})
