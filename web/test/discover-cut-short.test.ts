// A discovery run that ended before it had done what it set out to do says so. The run records each way it was cut short
// (lib/discover/run.ts), the scan saves that with its report (lib/scan/runner.ts), and a finished scan that kept some leads
// is described as partial with the cause (lib/scan/progress.ts, lib/scan/scan-outcome.ts) instead of as an ordinary result.
// Stubbed model only; companies are INVENTED. No network, no key, no credits.
import test from 'node:test'
import assert from 'node:assert/strict'
import { runDiscovery } from '../lib/discover/run.ts'
import type { DiscoverResult, DiscoveredLead } from '../lib/discover/agent.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'

const lead = (company: string, o: Partial<DiscoveredLead> = {}): DiscoveredLead => ({ company, domain: null, signal: 'opening a new site', signal_date: '2026-10-14', evidence_url: `https://news.example/${company.toLowerCase().replace(/\W+/g, '-')}`, evidence_quote: `${company} said it is opening a new site.`, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'fits', ...o })
const result = (leads: DiscoveredLead[], usd: number, stop = 'end_turn'): DiscoverResult => ({ leads, seen: leads.map(l => ({ url: l.evidence_url, title: l.company, page_age: null, text: `On 14 October 2026 ${l.company} said it is opening a new site.` })), usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 5, requests: 1, usd }, stop, model: 'm', note: null })
const proofJudge: typeof fetch = async () => Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
const five = ['A Co', 'B Co', 'C Co', 'D Co', 'E Co'].map(n => lead(n))
const deps = (discover: (i: { exclude?: string[] }) => Promise<DiscoverResult>, enrich: null | (() => Promise<never>) = null) => ({ apiKey: 'k', fetch: proofJudge, discover, enrich }) as unknown as Parameters<typeof runDiscovery>[2]

test('a run that found what was asked for and ended on its own is not cut short', async () => {
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 1 }, deps(async () => result(five, 0.3)))
  assert.deepEqual(run.cut_short ?? [], [])
})

test('fewer leads than asked for and no room for a second search: recorded', async () => {
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 0.6 }, deps(async () => result([lead('A Co'), lead('B Co')], 0.4)))
  assert.equal(run.passes, 1)
  assert.deepEqual(run.cut_short, ['second_pass_no_room'])
})

test('a second search refused by the spending limit: recorded, and the first search stands', async () => {
  let n = 0
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 1 }, deps(async () => { if (++n === 2) throw new SpendRefused('cap'); return result([lead('A Co'), lead('B Co')], 0.3) }))
  assert.equal(run.passes, 1)
  assert.deepEqual(run.leads.map(l => l.company), ['A Co', 'B Co'])
  assert.deepEqual(run.cut_short, ['second_pass_refused'])
  assert.notEqual(run.stop, 'accounting_uncertain', 'a refusal before dispatch is clean: nothing was billed')
})

test('the search limit reached with fewer leads than asked for: recorded; with enough leads it is an ordinary end', async () => {
  const short = await runDiscovery({ query: 'q' }, { maxUsd: 1 }, deps(async () => result([lead('A Co')], 0.3, 'search_cap')))
  assert.deepEqual(short.cut_short, ['search_cap_short'])
  const enough = await runDiscovery({ query: 'q' }, { maxUsd: 1 }, deps(async () => result(five, 0.3, 'search_cap')))
  assert.deepEqual(enough.cut_short ?? [], [])
})

test('no money left to look up people for leads that lack them: recorded', async () => {
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 0.31 }, deps(async () => result(five, 0.3), async () => { throw new Error('the people pass must not start') }))
  assert.deepEqual(run.cut_short, ['people_pass_no_room'])
})

test('a people lookup refused by the spending limit: recorded', async () => {
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 1 }, deps(async () => result(five, 0.3), async () => { throw new SpendRefused('cap') }))
  assert.deepEqual(run.cut_short, ['people_pass_refused'])
})

const done = { id: 'j1', status: 'done', error: null, candidates: 3, verified: 2, needs_review: 1, dropped: 0, lead_count: 3, search_hits: null, failed_sources: [] as string[], evidence_sources: [] as { source: string; evidence: number }[], unknown_sources: [] as string[] }
const report = (stop: string, cut_short?: string[]) => ({ discover: { stop, note: null, budget: 'full', searches: 9, requests: 2, passes: 1, returned: 3, shown: 2, usd: 0.4, ...(cut_short ? { cut_short } : {}) } })
const rows: Parameters<typeof outcomeInputs>[1] = [{ collector: 'search:claude_discover', status: 'ok' }]
const told = (rep: unknown, status = 'done') => { const oi = outcomeInputs(rep, rows, status); return { oi, outcome: scanOutcome({ ...done, status, ...oi } as Parameters<typeof scanOutcome>[0]) } }

test('a finished scan whose run ended on its own with nothing cut short reads as before', () => {
  const { oi, outcome } = told(report('end_turn'))
  assert.deepEqual(oi.partial_sources, [])
  assert.equal(outcome.kind, 'leads')
  assert.equal(outcome.detail, undefined)
})

test('a finished scan whose answer was cut off says the result is partial, and why', () => {
  const { oi, outcome } = told(report('max_tokens'))
  assert.equal(oi.partial_sources.length, 1)
  assert.equal(outcome.kind, 'leads', 'the leads it kept are still shown')
  assert.match(outcome.detail ?? '', /^Partial: /)
  assert.match(outcome.detail ?? '', /cut off/)
  assert.match(outcome.detail ?? '', /may be incomplete/)
})

test('each way a run was cut short is named in ordinary words, never as a code', () => {
  for (const [stop, cut, words] of [['pause_turn', [], /still working/], ['refusal', [], /declined/], ['unknown', [], /without saying why/],
    ['end_turn', ['second_pass_no_room'], /spending limit.*second search/], ['end_turn', ['second_pass_refused'], /second search.*spending limit/],
    ['search_cap', ['search_cap_short'], /search limit.*fewer/], ['end_turn', ['people_pass_no_room'], /spending limit.*people/], ['end_turn', ['people_pass_refused'], /people.*spending limit/]] as const) {
    const { outcome } = told(report(stop, [...cut]))
    assert.match(outcome.detail ?? '', words, `${stop} ${cut.join(',')}`)
    assert.doesNotMatch(outcome.detail ?? '', /second_pass|people_pass|search_cap|max_tokens|pause_turn/, 'no internal code is shown')
  }
})

test('the search limit alone, with nothing recorded as cut short, is an ordinary end', () => {
  assert.deepEqual(told(report('search_cap')).oi.partial_sources, [])
})

test('several causes are all named, once each', () => {
  const { oi } = told(report('max_tokens', ['second_pass_refused', 'people_pass_no_room', 'second_pass_refused']))
  assert.equal(oi.partial_sources.length, 1)
  assert.equal(oi.partial_sources[0].split(';').length, 3)
})

test('a scan that is still running, or one that failed, is left to its own words', () => {
  assert.deepEqual(told(report('max_tokens'), 'running').oi.partial_sources, [])
  assert.deepEqual(told(report('max_tokens'), 'failed').oi.partial_sources, [])
})

test('an unknown code in a saved report is not shown and does not break the page', () => {
  assert.deepEqual(told(report('end_turn', ['something_new', 42 as unknown as string])).oi.partial_sources, [])
})

test('second search distinguishes a provider rejection from an unknown completion', async () => {
  for (const rejected of [false, true]) {
    let calls = 0
    const run = await runDiscovery({ query: 'q' }, { maxUsd: 1 }, deps(async () => {
      if (++calls === 1) return result([lead('A Co')], 0.3)
      if (rejected) throw { status: 401, error: { error: { type: 'authentication_error' } } }
      return result([], 0.1, 'unknown')
    }))
    assert.equal(calls, 2)
    assert.ok(run.cut_short?.includes('second_pass_unknown'))
    assert.equal(run.providerRefused === true, rejected)
    assert.equal(run.accountingUncertain, false)
  }
})

test('a rejected contact lookup signals a stop without discarding known spend', async () => {
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 1 }, deps(async () => result(five, 0.3), async () => {
    throw { status: 401, error: { error: { type: 'authentication_error' } } }
  }))
  assert.equal(run.providerRefused, true)
  assert.ok(run.usd >= 0.3)
  assert.equal(run.accountingUncertain, false)
})
