// Three holes a review of the cut-short change found (PR #2168, F2168-1..3), each closed here with its paired controls.
//   1. The results page showed the partial warning nowhere when a finished scan had leads: its done notice was for a free scan's
//      spending stop only. The page now takes its notice from one function (lib/scan/done-notice.ts) that also reads a partial result.
//   2. A second search that was cut off, paused or declined after an ordinary first search left the run reading as an ordinary end.
//   3. A people lookup the money left could only partly pay for ran on some leads and said nothing about the rest.
// Stubbed model only; companies are INVENTED. No network, no key, no credits.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runDiscovery } from '../lib/discover/run.ts'
import type { DiscoverResult, DiscoveredLead } from '../lib/discover/agent.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'
import { doneNotice } from '../lib/scan/done-notice.ts'

const lead = (company: string, o: Partial<DiscoveredLead> = {}): DiscoveredLead => ({ company, domain: null, signal: 'opening a new site', signal_date: '2026-10-14', evidence_url: `https://news.example/${company.replace(/\W+/g, '-').toLowerCase()}`, evidence_quote: `${company} is opening a new site`, person: null, title: null, email: null, linkedin_url: null, ...o } as DiscoveredLead)
const result = (leads: DiscoveredLead[], usd: number, stop = 'end_turn'): DiscoverResult => ({ leads, seen: leads.map(l => ({ url: l.evidence_url, title: l.company, page_age: null, text: `On 14 October 2026 ${l.company} is opening a new site.` })), usage: { usd, searches: 3, requests: 1 }, stop, model: 'claude-test', note: null } as unknown as DiscoverResult)
const proofJudge: typeof fetch = async () => Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
const five = ['A Co', 'B Co', 'C Co', 'D Co', 'E Co'].map(n => lead(n))
type Enrich = (leads: DiscoveredLead[], o: { maxLeads?: number }) => Promise<unknown>
const deps = (discover: () => Promise<DiscoverResult>, enrich: null | Enrich = null) => ({ apiKey: 'k', fetch: proofJudge, discover, enrich }) as unknown as Parameters<typeof runDiscovery>[2]
const passes = (...results: DiscoverResult[]) => { let n = 0; return async () => results[Math.min(n++, results.length - 1)] }

// ---- 2. every pass's interruption is kept ---------------------------------------------------------------------------------------
for (const stop of ['max_tokens', 'pause_turn', 'refusal', 'unknown']) {
  test(`an ordinary first search, then a second that ended as ${stop}: the run says so`, async () => {
    const run = await runDiscovery({ query: 'q' }, { maxUsd: 2 }, deps(passes(result([lead('A Co')], 0.3), result([lead('B Co')], 0.3, stop))))
    assert.equal(run.passes, 2)
    assert.deepEqual(run.leads.map(l => l.company), ['A Co', 'B Co'], 'what both searches found is kept')
    assert.deepEqual(run.cut_short, [`second_pass_${stop}`])
    const oi = outcomeInputs({ discover: { stop: run.stop, cut_short: run.cut_short } }, [{ collector: 'search:claude_discover', status: 'ok' }], 'done')
    assert.equal(oi.partial_sources.length, 1, 'and a finished scan reads as partial')
    assert.match(oi.partial_sources[0], /second search/)
  })
}

test('a first search that was cut off stays cut off when the second ends on its own', async () => {
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 2 }, deps(passes(result([lead('A Co')], 0.3, 'max_tokens'), result([lead('B Co')], 0.3))))
  assert.equal(run.passes, 2)
  assert.equal(run.stop, 'max_tokens')
  assert.deepEqual(run.cut_short ?? [], [])
})

test('a first search that was cut off is not overwritten by a second that reached the search limit; both are kept', async () => {
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 2 }, deps(passes(result([lead('A Co')], 0.3, 'max_tokens'), result([lead('B Co')], 0.3, 'search_cap'))))
  assert.equal(run.stop, 'max_tokens')
  assert.deepEqual(run.cut_short, ['search_cap_short'])
})

test('two ordinary searches, and an ordinary first with a second at the search limit, read as they did', async () => {
  const plain = await runDiscovery({ query: 'q' }, { maxUsd: 2 }, deps(passes(result([lead('A Co')], 0.3), result([lead('B Co')], 0.3))))
  assert.equal(plain.stop, 'end_turn')
  assert.deepEqual(plain.cut_short ?? [], [])
  const capped = await runDiscovery({ query: 'q' }, { maxUsd: 2 }, deps(passes(result([lead('A Co')], 0.3), result([lead('B Co')], 0.3, 'search_cap'))))
  assert.equal(capped.stop, 'search_cap')
  assert.deepEqual(capped.cut_short, ['search_cap_short'])
})

// ---- 3. a people lookup the money left could only partly pay for ------------------------------------------------------------------
const lookup = (seen: { asked: number; max?: number }): Enrich => async (leads, o) => { seen.asked = leads.length; seen.max = o.maxLeads; return { leads: [], usage: { usd: 0, searches: 0, requests: 0 }, seen: [], enriched: 0 } }

test('no room at all: nothing is looked up, and that is recorded (as before)', async () => {
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 0.31 }, deps(async () => result(five, 0.3), async () => { throw new Error('the people pass must not start') }))
  assert.deepEqual(run.cut_short, ['people_pass_no_room'])
})

test('room for some of the leads only: those are looked up, and the rest are recorded as not looked up for lack of money', async () => {
  const seen = { asked: 0 } as { asked: number; max?: number }
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 0.4 }, deps(async () => result(five, 0.3), lookup(seen)))   // 0.10 left: two leads at 0.045
  assert.equal(seen.asked, 5)
  assert.equal(seen.max, 2)
  assert.deepEqual(run.cut_short, ['people_pass_partial_room'])
  const oi = outcomeInputs({ discover: { stop: run.stop, cut_short: run.cut_short } }, [{ collector: 'search:claude_discover', status: 'ok' }], 'done')
  assert.match(oi.partial_sources[0] ?? '', /only some/)
})

test('room for every lead: nothing is recorded', async () => {
  const seen = { asked: 0 } as { asked: number; max?: number }
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 2 }, deps(async () => result(five, 0.3), lookup(seen)))
  // docs/SPEC.md rule 3: the pass's limit scales with the leads found (here the five that need it); it was a fixed 12.
  assert.equal(seen.max, 5, 'every lead that needs it, not a fixed number and not a number set by the money left')
  assert.deepEqual(run.cut_short ?? [], [])
  assert.equal(run.people_not_looked_up, undefined)
})

test("the profile's own limit on lookups is a setting, not a spending refusal, and the leads it leaves are said", async () => {
  const seen = { asked: 0 } as { asked: number; max?: number }
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 2, enrichLeads: 2 }, deps(async () => result(five, 0.3), lookup(seen)))
  assert.equal(seen.max, 2)
  // docs/SPEC.md rule 3 ("None silently drop leads"): the three leads the limit leaves are recorded as not looked up yet, under
  // their own cause (not a spending refusal); this used to record nothing.
  assert.deepEqual(run.cut_short, ['people_pass_capped'])
  assert.equal(run.people_not_looked_up, 3)
  const oi = outcomeInputs({ discover: { stop: run.stop, cut_short: run.cut_short, people_not_looked_up: run.people_not_looked_up } }, [{ collector: 'search:claude_discover', status: 'ok' }], 'done')
  assert.match(oi.partial_sources[0] ?? '', /only some of the leads, as this search's own limit allows/)
  assert.match(oi.partial_sources[0] ?? '', /3 more leads not researched for people and contacts yet/)
  assert.doesNotMatch(oi.partial_sources[0] ?? '', /spending limit/)
})

// ---- 1. the results page's own notice -------------------------------------------------------------------------------------------
const done = { id: 'j1', status: 'done', error: null, candidates: 3, verified: 2, needs_review: 1, dropped: 0, lead_count: 3, search_hits: null, failed_sources: [] as string[], evidence_sources: [] as { source: string; evidence: number }[], unknown_sources: [] as string[] }
const rows: Parameters<typeof outcomeInputs>[1] = [{ collector: 'search:claude_discover', status: 'ok' }]
// What the status route sends the page for a saved report: the same projection it uses (outcomeInputs -> scanOutcome).
const statusFor = (discover: Record<string, unknown>, over: Record<string, unknown> = {}) => {
  const oi = outcomeInputs({ discover: { note: null, budget: 'full', searches: 9, requests: 2, passes: 1, returned: 3, shown: 2, usd: 0.4, ...discover } }, rows, 'done')
  const scan = { ...done, ...oi, ...over }
  return { status: scan.status, error: scan.error, lead_count: scan.lead_count, outcome: scanOutcome(scan as Parameters<typeof scanOutcome>[0]) }
}

test('a finished scan with leads whose run was cut short: the page shows a notice saying the result is partial and why', () => {
  const notice = doneNotice(statusFor({ stop: 'max_tokens' }))
  assert.ok(notice, 'a notice is shown')
  assert.equal(notice.kind, 'partial')
  assert.match(notice.label, /partial/i)
  assert.match(notice.detail ?? '', /cut off/)
  assert.match(notice.detail ?? '', /may be incomplete/)
  const later = doneNotice(statusFor({ stop: 'end_turn', cut_short: ['second_pass_max_tokens', 'people_pass_partial_room'] }))
  assert.match(later?.detail ?? '', /second search/)
  assert.match(later?.detail ?? '', /only some/)
})

test('a finished scan that ended on its own shows no notice', () => {
  assert.equal(doneNotice(statusFor({ stop: 'end_turn' })), null)
})

test('a scan that is not finished, or failed, shows no done notice whatever its report says', () => {
  for (const status of ['running', 'enriching', 'failed']) assert.equal(doneNotice({ ...statusFor({ stop: 'max_tokens' }), status }), null, status)
})

test("a free scan's spending stop keeps its own words", () => {
  const notice = doneNotice({ status: 'done', error: 'trial_budget_reached', lead_count: 2, outcome: { kind: 'stopped', label: 'Stopped early: this free scan reached its spending limit.', detail: 'They are in your review list.' } })
  assert.deepEqual(notice, { kind: 'trial_stop', label: 'Stopped early: this free scan reached its spending limit.', detail: 'They are in your review list.' })
})

test('a malformed status is no notice, never a crash', () => {
  for (const s of [null, undefined, {}, { status: 'done' }, { status: 'done', outcome: 'x' }, { status: 'done', outcome: { detail: 7 } }]) assert.equal(doneNotice(s as never), null)
})

test('the results page takes its done notice from that function, sets it on every status read, and renders it for the open scan', () => {
  const page = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
  assert.match(page, /import \{ doneNotice[^}]*\} from '@\/lib\/scan\/done-notice'/)
  assert.match(page, /setDoneNotice\(doneNotice\(s\)\)/, 'set from each status read, so a new scan or state replaces or clears it')
  assert.match(page, /jobId && status === 'done' && !awaitingResults && doneNote && /, 'rendered only for the finished scan after its result read')
  // the markup moved into the component the page mounts, which test/scan-done-notice-render-27.test.ts renders
  assert.match(page, /<ScanDoneNotice notice=\{doneNote\} \/>/)
  assert.match(readFileSync(new URL('../app/app/leads/scan-done-notice.tsx', import.meta.url), 'utf8'), /data-testid=\{notice\.kind === 'partial' \? 'partial-result' : 'trial-stop'\}/)
  assert.doesNotMatch(page, /setTrialStop\(/, 'the old trial-only state is gone, not left beside the new one')
})
