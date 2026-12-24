// The model provider refused a question for its rate limit, and the gateway passed that on with proof that nothing ran. Only then is
// the question free in dazl's ledger. A 429 with no proof keeps its estimate there, as before, and nothing is ever sent again.
// #2124: either way the failed search is not charged to the person.
import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT, gatewayEnv, scanOf, withEnv, world, type ModelCall } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { subscriptionProvider } = await import('../lib/llm/subscription-provider.ts')
const { runWithScanSpend, scanCapConfig, spendAttemptRejected } = await import('../lib/scan/spend-cap.ts')
const { ProviderError } = await import('../lib/llm/provider.ts')
const { scanOutcome, outcomeOwnCopy } = await import('../lib/scan/scan-outcome.ts')
const { outcomeInputs } = await import('../lib/scan/progress.ts')
const limited = (extra: Record<string, unknown> = { retry_after_s: 1800 }) => Response.json({ error: 'provider_rate_limited', ...extra }, { status: 429 })
const unproven = () => Response.json({ error: 'completion_unavailable' }, { status: 429 })

async function search(onModel: (call: ModelCall) => Response | void) {
  const previous = globalThis.fetch, w = world({ companies: 4, onModel })
  globalThis.fetch = w.fetch as typeof fetch
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', SITECRAWL_ENABLED: '0' }, async () => {
      const scan = await scanOf(w)
      const result = await runJob(scan.db, scan.job, scan.deps)
      const cost = (scan.db.prepare('SELECT spend_cap_reserved_usd AS usd FROM scan_jobs WHERE id = ?').get(scan.job.id) as { usd: number }).usd
      const saved = scan.db.prepare('SELECT report FROM scan_run_report WHERE job_id = ?').get(scan.job.id) as { report: string } | undefined
      const report = saved ? JSON.parse(saved.report) : null
      // The saved-lead count changes the words (#2124): a stopped search that kept leads drops the sentence saying nothing was concluded.
      const saved_leads = scan.leads().length
      const outcome = scanOutcome({ id: scan.job.id, status: 'failed', error: scan.row().error, spend_usd: cost, lead_count: saved_leads, ...outcomeInputs(report, [], 'failed') } as never)
      const shown = (await scan.shown() as unknown as { outcome: { label: string; detail?: string } }).outcome
      assert.deepEqual([shown.label, shown.detail], [outcome.label, outcome.detail], 'the search page says the same')
      return { result, scan, w, cost, report, outcome }
    })
  } finally { globalThis.fetch = previous }
}

test('a proven limit at the start of a search costs nothing, and the person is told so with the time to try again', async () => {
  const from = Math.floor(Date.now() / 1000)
  const { result, scan, w, cost, report, outcome } = await search(() => limited())
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, 'provider_rate_limited')
  assert.equal(new Set(w.calls.map(c => c.kind)).size, w.calls.length, 'no question is sent twice')
  assert.ok(scan.calls().length > 0 && scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
  assert.equal(cost, 0)
  assert.equal(report.stop.provider_refusal, 'service')
  assert.ok(report.stop.retry_at >= from + 1800 && report.stop.retry_at <= from + 1860)
  assert.match(outcome.label, /busy/i)
  assert.match(outcomeOwnCopy(outcome)!, /not charged.*Try again after \d\d:\d\d UTC on \d+ \w+\.$/)
})

test('with no time known the person is only told to try again later', async () => {
  for (const extra of [{}, { retry_after_s: -5 }, { retry_after_s: 'soon' }, { retry_after_s: 1e12 }]) {
    const { cost, report, outcome } = await search(() => limited(extra))
    assert.equal(cost, 0)
    assert.equal(report.stop.retry_at, undefined)
    assert.match(outcomeOwnCopy(outcome)!, /not charged.*Try again later\.$/)
  }
})

for (const [name, answer] of [
  ['the old gateway\'s 429', unproven],
  ['a limit word beside usage', () => limited({ usage: { input_tokens: 5 } })],
  ['a bare 429', () => new Response('', { status: 429 })],
] as const) test(`control: ${name} is never settled at $0`, async () => {
  const { scan, cost, outcome } = await search(() => answer())
  assert.equal(scan.row().error, 'provider_rate_limited')
  assert.ok(scan.calls().length > 0 && scan.calls().every(c => c.status === 'kept' && c.actual_usd === null))
  assert.ok(cost > 0)
  assert.match(outcome.detail!, /because of its rate limit\. dazl did not retry it by itself\. dazl didn't charge you for this search\./)
})

test('control: one unproven refusal beside a proven one keeps its estimate, and the search does not read as never run', async () => {
  const { scan, cost, outcome } = await search(call => call.kind === 'buyer_venues' ? unproven() : limited())
  assert.deepEqual([...new Set(scan.calls().map(c => c.status))].sort(), ['kept', 'settled'])
  assert.ok(cost > 0)
  assert.doesNotMatch(`${outcome.label} ${outcome.detail}`, /did not run/i)
})

test('#2124 a proven limit after paid steps frees only the refused question in the ledger, and the person is not charged', async () => {
  const { scan, w, cost, outcome } = await search(call => { if (call.company === 'Buyer 1 Offices') return limited() })
  assert.equal(scan.row().error, 'provider_rate_limited')
  assert.equal(w.calls.filter(c => c.company === 'Buyer 1 Offices').length, 1)
  assert.equal(scan.calls().filter(c => c.actual_usd === 0).length, 1)
  assert.ok(scan.calls().some(c => c.actual_usd! > 0) && cost > 0)
  assert.match(outcome.detail!, /stopped early\. dazl didn't charge you for this search\./)
  assert.deepEqual(outcome.next, { text: 'Try again', href: '/app/leads', rerun: true })
})

test('the other steps of a search free a proven refusal too, and stop the attempt', async () => {
  const w = world({ companies: 1 })
  await withEnv({ DAZL_HERMES_SEARCH: '1' }, async () => {
    for (const [answer, status] of [[limited, 'settled'], [unproven, 'kept']] as const) {
      const scan = await scanOf(w)
      let sent = 0
      const f = (async (input: unknown) => new URL(String(input)).pathname === '/health' ? Response.json({ ...CONTRACT, subscription_auth: true }) : (sent++, answer())) as typeof fetch
      await runWithScanSpend({ db: scan.db, jobId: scan.job.id, tenantId: scan.job.user_id, attempt: scan.job.attempts, cap: scanCapConfig({}), accountLimits: null }, async () => {
        await assert.rejects(subscriptionProvider.complete!('', 'question', f), (e: unknown) => e instanceof ProviderError && e.charge === 'rejected' && e.status === 429)
        assert.equal(spendAttemptRejected(), 429)
      })
      assert.equal(sent, 1)
      assert.deepEqual(scan.calls().map(c => c.status), [status])
    }
  })
})

test('only a recorded cost of zero reads as a search that did not run', () => {
  const say = (spend_usd: unknown) => scanOutcome({ id: 'x', status: 'failed', error: 'provider_rate_limited', provider_refusal: 'service', spend_usd } as never).detail!
  for (const free of [0, '0', 2.7e-17]) assert.match(say(free), /this search did not run\. You were not charged and nothing was used from your allowance/)
  for (const unknown of [undefined, null, '', true, NaN, -1, 0.01, '0.01']) assert.match(say(unknown), /the search stopped early\. dazl didn't charge you/)
})
