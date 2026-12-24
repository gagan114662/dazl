// #2124: a search cut off mid-run keeps the companies it had already checked, and one that saved nothing offers the same
// search again. The Leads page said so; Home, the Campaigns list and the campaign page said only "This search hit a problem. Try again".
// A failed search is not charged to the person, so a lost step's cost never blocks the repeat.
import test from 'node:test'
import assert from 'node:assert/strict'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'
import { runStatusOf, campaignStatus } from '../lib/run-status.ts'
import { plainRun, plainCampaign, SEARCH_PROBLEM } from '../lib/plain-problem.ts'
import { journey } from '../lib/journey.ts'
import { CONTRACT, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { retrySearchBody } = await import('../lib/scan/retry-same-search.ts')

const id = 'a'.repeat(24), open = `/app/leads?job_id=${id}`
const job = (error: string, lead_count: number) => ({ id, status: 'failed', error, lead_count, query: 'bakery Oakville', created_at: 1, csv_domain: null, test_only: false, empty_reason: null })
const home = (j: object) => journey({ profile: { sells: 'bread', website: '', buyer: null }, jobs: [j], leads: null, drafts: null } as never)
const listed = (j: object) => plainCampaign(campaignStatus({ id, next: { label: 'x', href: '/y' } }, j as never))

test('an interrupted search with saved leads says how many and opens them, on every screen', () => {
  for (const [error, n, words] of [['accounting_uncertain', 4, '4 leads are saved'], ['timeout', 1, '1 lead is saved'], ['research_interrupted', 2, '2 leads are saved'], ['scan_timeout', 3, '3 leads are saved']] as const) {
    const j = job(error, n), label = `This search ended early. ${words}.`
    const run = plainRun(runStatusOf(j))
    assert.deepEqual([run.label, run.next], [label, { text: 'Review saved leads', href: open }], error)
    const card = listed(j)
    assert.deepEqual([card.run?.label, card.next], [label, { label: 'Review saved leads', href: open }], error)
    const step = home(j)
    assert.deepEqual([step.line, step.action], [label, { label: 'Review saved leads', href: open }], error)
    assert.doesNotMatch(JSON.stringify(scanOutcome(j)), /nothing was saved|Nothing was concluded/i, error)
  }
})

test('a stop with an unknown cost and no leads offers the same search again on every screen', () => {
  for (const error of ['accounting_uncertain', 'accounting_failed']) {
    const j = job(error, 0)
    assert.deepEqual([plainRun(runStatusOf(j)).label, plainRun(runStatusOf(j)).next], [SEARCH_PROBLEM, { text: 'Try again', href: '/app/leads', rerun: true }], error)
    assert.deepEqual(listed(j).next, { label: 'Try again', href: '/app/leads', rerun: true }, error)
    assert.equal(home(j).action?.rerun_job, id, error)
  }
})

test('control: an ordinary failure with nothing saved still offers the same-search rerun', () => {
  const j = job('source_error', 0)
  assert.equal(plainRun(runStatusOf(j)).label, SEARCH_PROBLEM)
  assert.deepEqual(listed(j).next, { label: 'Try again', href: '/app/leads', rerun: true })
  assert.equal(home(j).action?.rerun_job, id)
  assert.equal(scanOutcome(job('no_candidates', 2)).ended_early, undefined, 'a search that ran and extracted nothing was not cut off')
})

test('a real run whose third request loses its answer: the two checked companies stay and are what the customer is sent to', async t => {
  const w = world({ companies: 6, onModel: call => { if (call.company === 'Buyer 2 Offices') throw new TypeError('lost response') } })
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  globalThis.fetch = async (input, init) => new URL(String(input)).pathname === '/health' ? Response.json(CONTRACT)
    : w.fetch(input, init)
  await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', SITECRAWL_ENABLED: '0' }, async () => {
    const scan = await scanOf(w)
    assert.equal(await runJob(scan.db, scan.job, scan.deps), 'failed')
    const status = await scan.shown() as { lead_count: number }
    assert.deepEqual([scan.row().error, status.lead_count], ['accounting_uncertain', 2])
    const again = await retrySearchBody(scan.db, scan.job.user_id, scan.id)
    assert.deepEqual([again?.query, again?.offer], ['bakery Oakville', 'Office bakery catering'], 'the same search can run again')
    const run = plainRun(runStatusOf({ ...scan.row(), id: scan.id, lead_count: status.lead_count } as never))
    assert.deepEqual([run.label, run.next], ['This search ended early. 2 leads are saved.', { text: 'Review saved leads', href: `/app/leads?job_id=${scan.id}` }])
  })
})
