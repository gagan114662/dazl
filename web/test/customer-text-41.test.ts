// GetFoolish/dazl-qa#41 (launch walk on production, 2026-12-08), defect 3: the results page told a new customer
//   "This result is partial. search:claude_discover (the spending limit left no room for a second search) - the result may be incomplete."
// "search:claude_discover" is the id the run is recorded under. A scan's outcome was built by joining those ids straight into its
// sentences (failed, partial, unavailable and evidence sources alike), and the notice, Home, Campaigns, the first-run message and the
// play email all repeat the outcome's words.
// The rule: every such text passes through lib/customer-text.ts. This file fails when an internal identifier reaches one of them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { INTERNAL_IDENTIFIER, customerSource, customerText } from '../lib/customer-text.ts'
import { scanOutcome, outcomeOwnCopy, type ScanRecord } from '../lib/scan/scan-outcome.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { doneNotice } from '../lib/scan/done-notice.ts'
import { first5Of } from '../lib/scan/first5.ts'
import { composePlayRunMail } from '../lib/play-mail.ts'
import { providerIssueText } from '../lib/scan/provider-issue-text.ts'
import { runStatusOf } from '../lib/run-status.ts'
import { sourceName } from '../lib/source-progress-copy.ts'

// The pattern from the issue, written independently of the code under test: a kind:name step id, a claude_ engine name, a provider's name.
const LEAK = /\b[a-z][a-z0-9_]*:[a-z][a-z0-9_-]*|[a-z0-9]_[a-z0-9]|claude_|tinyfish|sec-edgar/i
const clean = (text: string | null | undefined, where: string) => {
  if (text == null) return
  assert.doesNotMatch(text.replace(/https?:\/\/\S+/g, ''), LEAK, `${where}: ${text}`)   // a link's own address is not a sentence
  assert.doesNotMatch(text, INTERNAL_IDENTIFIER, `${where}: ${text}`)
}
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

// ids this code has never seen: kinds the review of PR #2190 found passing a fixed list, and one invented here on every run
const INVENTED = `q${Math.random().toString(36).slice(2, 8).replace(/[0-9]/g, 'x')}:z${Math.random().toString(36).slice(2, 8).replace(/[0-9]/g, 'y')}_new`
const UNSEEN = ['ats:lever (timeout)', 'signals:sec-edgar', 'ats:greenhouse', 'zzz:never_seen_kind', INVENTED]
const RAW_SOURCES = [...UNSEEN, 'search:claude_discover', 'search:tinyfish', 'search:tinyfish (2 of 3 search attempts failed)', 'search:news', 'adapter:jobboards (3 of 4 requests failed)', 'adapter:careers', 'search:brand_new_engine', 'adapter:some_new_board (rate-limited by the provider, asked to slow down)', 'enrich:apollo']
const WALK_PARTIAL = 'search:claude_discover (the spending limit left no room for a second search)'

test('the walk\'s notice: the run\'s own report, through the outcome, to the words above the results', () => {
  const inputs = outcomeInputs({ discover: { stop: 'end_turn', searches: 5, returned: 3, shown: 3, cut_short: ['second_pass_no_room'] } }, [{ collector: 'search:claude_discover', status: 'ok', candidate_count: 3, verified_count: 2, review_count: 1, evidence_count: null }] as never, 'done')
  assert.deepEqual(inputs.partial_sources, [WALK_PARTIAL], 'the recorded cause keeps its id: it is data')
  const outcome = scanOutcome({ id: 'j', status: 'done', error: null, candidates: 3, verified: 2, needs_review: 1, dropped: 0, lead_count: 3, ...inputs })
  const notice = doneNotice({ status: 'done', error: null, lead_count: 3, outcome })
  assert.equal(notice?.label, 'This result is partial')
  assert.equal(notice?.detail, 'Finding leads and checking their proof (the spending limit left no room for a second search) - the result may be incomplete.')
  clean(outcome.partial, 'outcome.partial'); clean(outcome.detail, 'outcome.detail'); clean(outcome.label, 'outcome.label')
})

test('no scan outcome names a step by its id, whatever failed, answered in part, was unavailable or returned evidence', () => {
  // every error the outcome knows (read from its own switch), plus none and an unknown one
  const errors = [...new Set([...src('lib/scan/scan-outcome.ts').matchAll(/case '([a-z_]+)':/g)].map(m => m[1])), null, 'some_new_error']
  assert.ok(errors.length > 15, `errors read from the source (${errors.length})`)
  const counts: Partial<ScanRecord>[] = [{ candidates: 0, verified: 0, needs_review: 0, dropped: 0, lead_count: 0 }, { candidates: 6, verified: 2, needs_review: 1, dropped: 3, lead_count: 3 }, { candidates: 4, verified: 0, needs_review: 0, dropped: 4, lead_count: 0 }, {}]
  const sources: Partial<ScanRecord>[] = [
    { failed_sources: RAW_SOURCES }, { partial_sources: [WALK_PARTIAL, ...RAW_SOURCES] }, { unknown_sources: RAW_SOURCES.map(s => s.split(' ')[0]) },
    { evidence_sources: RAW_SOURCES.map(s => ({ source: s.split(' ')[0], evidence: 4 })) },
    { failed_sources: ['search:tinyfish'], partial_sources: [WALK_PARTIAL], unknown_sources: ['adapter:careers'], evidence_sources: [{ source: 'search:news', evidence: 2 }], reject_reasons: { 'review:quote_unconfirmed': 2, 'dropped:no_event_evidence': 1 } },
  ]
  let seen = 0, named = 0
  for (const status of ['failed', 'done', 'cancelled']) for (const error of errors) for (const c of counts) for (const s of sources) {
    const job = { id: 'j', status, error, ...c, ...s } as ScanRecord
    const o = scanOutcome(job)
    for (const [k, v] of [['label', o.label], ['detail', o.detail], ['partial', o.partial], ['next', o.next?.text]] as const) clean(v, `${status}/${error} ${k}`)
    clean(outcomeOwnCopy(o), `${status}/${error} own copy`)
    const run = runStatusOf(job)
    for (const v of [run.label, run.detail, run.partial, run.tag]) clean(v, `${status}/${error} run status`)
    seen++
    if (/Web search|Job postings|Finding leads/.test(`${o.label} ${o.detail ?? ''}`)) named++
  }
  assert.ok(seen > 500, `outcomes checked (${seen})`)
  assert.ok(named > 50, `the sources are still named, in words (${named})`)
})

test('the first-run message, the play email and the provider line say it in words too', () => {
  const outcome = scanOutcome({ id: 'j', status: 'failed', error: 'budget_stopped', candidates: 0, verified: 0, needs_review: 0, dropped: 0, lead_count: 0 })
  const f5 = first5Of({ status: 'failed', leads: [], outcome, progress: [{ source: 'search:tinyfish', state: 'failed', status: 'failed', note: null, candidates: null, accepted: null, review: null, rejected: null }, { source: 'search:brand_new_engine', state: 'failed', status: 'failed', note: null, candidates: null, accepted: null, review: null, rejected: null }] as never })
  clean((f5 as { message?: string }).message, 'first5 message')
  assert.match((f5 as { message?: string }).message ?? '', /^Failed - Web search, Web search had an error/)
  const mail = composePlayRunMail({ userId: 'u', to: 'a@example.com', jobId: 'j', query: 'dental clinics opening', total: 1, leads: [{ company: 'Larkmoor Dental', signal: 'opening a clinic' }], base: 'https://dazl.example', partial: [WALK_PARTIAL] })
  clean(mail.text, 'play email'); clean(mail.subject, 'play email subject')
  assert.match(mail.text, /This run's result is partial: Finding leads and checking their proof \(the spending limit left no room for a second search\)/)
  for (const status of ['auth', 'rate_limited', 'upstream', 'timeout', 'budget_exhausted', 'circuit_open', 'key_rejected', 'uncertain'] as const)
    for (const connector of ['enrich:apollo', 'enrich:pdl', 'enrich:some_new_vendor', 'search:tinyfish'])
      clean(providerIssueText({ connector, status, lookups_affected: 2, latest_at: 1 } as never), `provider issue ${connector}/${status}`)
  assert.match(providerIssueText({ connector: 'enrich:apollo', status: 'upstream', lookups_affected: 1, latest_at: 1 } as never), /^Apollo returned an error/)
})

test('the source table shows names, not ids', () => {
  const page = src('app/app/leads/source-metrics.tsx')
  assert.doesNotMatch(page, />\{r\.collector\}</, 'the recorded id is not printed as the row\'s name')
  assert.match(page, /customerSource\(r\.collector\)/)
})

test('customerText: ids become words, a new id is said by its kind and never echoed, and ordinary text is left alone', () => {
  assert.equal(customerSource('search:claude_discover'), 'Finding leads and checking their proof')
  assert.equal(customerSource('search:tinyfish'), 'Web search')
  assert.equal(customerSource('adapter:jobboards'), 'Job postings')
  assert.equal(customerSource('search:brand_new_engine'), 'Web search')
  assert.equal(customerSource('adapter:some_new_board'), 'Another public source')
  assert.equal(customerSource('enrich:pdl'), 'People Data Labs')
  assert.equal(customerSource('enrich:some_new_vendor'), 'Another contact provider')
  assert.equal(customerText('It stopped in search:claude_discover.'), 'It stopped in Finding leads and checking their proof.', 'the sentence keeps its full stop')
  assert.equal(customerText('search:tinyfish (2 of 3 search attempts failed); adapter:careers'), 'Web search (2 of 3 search attempts failed); Company careers pages')
  assert.equal(customerText('ended in claude_discover, then TinyFish'), 'ended in the lead search, then web search')
  for (const s of ['Stopped early: this free scan reached its spending limit.', 'Read it at https://news.example/a?b=c:d at 10:30', 'Partial: Web search (rate-limited by the provider) - the result may be incomplete.', 'Claude Web Search did not start', 'mailto:dana@example.com'])
    assert.equal(customerText(s), s)
  const once = customerText(`Failed - ${RAW_SOURCES.join(', ')} had an error`)
  clean(once, 'all raw sources'); assert.equal(customerText(once), once, 'idempotent')
})

test('review of PR #2190: an id of a kind this code has never seen is not shown, in a sentence or on a progress row', () => {
  const o = scanOutcome({ id: 'j', status: 'failed', error: 'source_error', candidates: 0, verified: 0, needs_review: 0, dropped: 0, lead_count: 0, failed_sources: ['ats:lever (timeout)', 'signals:sec-edgar', INVENTED] } as ScanRecord)
  assert.equal(o.label, 'Failed - A job board (timeout), A public record source, A step of the search had an error')
  for (const id of UNSEEN) { clean(customerText(`Failed - ${id} had an error`), id); clean(customerSource(id.split(' ')[0]), id); clean(sourceName(id.split(' ')[0]), `progress row ${id}`) }
  assert.equal(sourceName('search:claude_discover_v2'), 'Web search', 'it used to read "Claude discover v2"')
  assert.equal(sourceName('adapter:jobboards'), 'Job postings')
  assert.equal(customerText('stopped: accounting_uncertain after sec-edgar'), 'stopped: accounting uncertain after a public record source')
  // the progress list prints its note through the same function, and the first-run rows name sources with sourceName
  assert.match(src('app/app/leads/source-progress.tsx'), /customerText\(p\.note\)/)
  assert.doesNotMatch(src('app/app/leads/source-progress.tsx'), /\[counts, p\.note\]/)
  assert.match(src('app/app/first-run.tsx'), /\{sourceName\(x\.source\)\}/)
  assert.match(src('lib/source-progress-copy.ts'), /sourceName = \(source: string\): string => customerSource\(source\)/)
})

// ---- second review of PR #2190: its probes, kept as written ----
const HOSTILE = /claude|tinyfish|anthropic|openai|edgar|serper|exa\b|firecrawl|[a-z]+:[a-z]|_|<|ECONN|TypeError|\.ts\b/i
const HOSTILE_IDS = ['search:claude_discover_v2', 'zzz:qqq', 'ats:lever', 'review:claude_discover', 'dropped:tinyfish_timeout', 'review:tinyfish', 'SEARCH:TINYFISH', 'search:tinyfish.', 'search::tinyfish', 'search:tinyfish:v2', 'search:tinyfish/v2', 'a:b', 'engine:anthropic-claude-3', 'x-y:z', 'search:Claude_Discover', 'adapter:<img src=x onerror=alert(1)>', 'enrich:__proto__', '__proto__:x', 'constructor:x', 'search:constructor', 'kind:toString', 'claude_discover', 'tinyfish', 'claude-discover', 'claude discover', 'Claude', 'search claude', 'searchːtinyfish', 'search：tinyfish', 'search: tinyfish', 'search:\ttinyfish', '1search:tinyfish', 'search:1tinyfish', 'search:tinyfish_', 'search:tinyfish-', 'enrich:serper', 'anthropic', 'openai', 'exa', 'firecrawl', 'adapter:sec-edgar', 'sec edgar', 'SEC-EDGAR', 'secedgar', 'review:<b>x</b>', 'review:claude-discover', 'dropped:search:tinyfish', 'search:tinyfish@x', 'https://x.com/search:tinyfish', 'x=search:tinyfish', '(search:tinyfish)', '"search:tinyfish"', 'search:tinyfish,adapter:rss', 'scan:claudeDiscover', 'claudeDiscover', 'ClaudeDiscover', 'search.claude_discover', 'search/claude_discover', 'search:claude_discover.v2', 'search:tiny.fish', 'lead-engine', 'lead_engine', 'via: lead_engine']

test('a FIELD that carries a step id comes out in this file\'s own words, whatever is in it: any prefix, any shape, no provider or vendor name', () => {
  for (const id of HOSTILE_IDS) for (const [how, out] of [['customerSource', customerSource(id)], ['sourceName', sourceName(id)]] as const) {
    assert.doesNotMatch(out, HOSTILE, `${how}(${JSON.stringify(id)}) -> ${out}`)
    assert.doesNotMatch(out, INTERNAL_IDENTIFIER, `${how}(${JSON.stringify(id)}) -> ${out}`)
  }
  assert.equal(customerSource('review:claude_discover'), 'the lead search')
  assert.equal(customerSource('review:tinyfish'), 'web search')
  assert.equal(customerSource('dropped:tinyfish_timeout'), 'web search timeout')
  assert.equal(customerSource('review:quote_unconfirmed'), 'quote unconfirmed', 'a reason key keeps its own words')
  assert.equal(customerSource('search:tinyfish:v2'), 'Web search')
  assert.equal(customerSource('search:claude_discover.v2'), 'Finding leads and checking their proof')
  for (const status of ['error', 'auth', 'rate_limited']) assert.doesNotMatch(providerIssueText({ connector: 'enrich:claude_people', status, lookups_affected: 2 } as never), HOSTILE)
  // a source list's entries are fields: an id of a kind never seen, with no underscore to give it away, is still named before the sentence is built
  const o = scanOutcome({ id: 'j', status: 'failed', error: 'source_error', candidates: 0, verified: 0, needs_review: 0, dropped: 0, lead_count: 0, failed_sources: ['zzz:qqq', 'a:b (timeout)', 'search:tinyfish:v2', 'SEARCH:TINYFISH'] } as ScanRecord)
  assert.equal(o.label, 'Failed - A step of the search, A step of the search (timeout), Web search, Web search had an error')
})

test('a SENTENCE keeps names and ordinary words: only what has the grammar of a step id is replaced', () => {
  for (const s of ['Re:Vision Ltd had no results', 'note:this is fine', 'Acme e:commerce at 10:30', 'ask jane_doe@acme.com or see https://acme.com/a_b?c_d=e_f', 'Open https://x.com/search:tinyfish', 'Re:Vision Ltd (search: none)'])
    assert.equal(customerText(s), s)
  assert.equal(customerText('Partial: search:claude_discover (the spending limit left no room for a second search)'), 'Partial: Finding leads and checking their proof (the spending limit left no room for a second search)')
  assert.equal(customerText('search:news (network) had an error'), 'News articles (network) had an error')
  assert.equal(customerText('It stopped in search:tinyfish:v2.'), 'It stopped in Web search.', 'the whole id goes, further parts included')
  assert.equal(customerText('held as review:claude_discover and review:tinyfish'), 'held as the lead search and web search')
  assert.equal(customerText('Failed - search:tinyfish_v2 had an error'), 'Failed - Web search had an error')
})

test('long hostile input is answered at once', () => {
  for (const s of ['a_'.repeat(100000), 'search:' + 'a-'.repeat(100000), 'a'.repeat(200000) + ':b', 'x:y '.repeat(50000), ('a'.repeat(50) + ':').repeat(20000), 'a-'.repeat(50000) + '_b']) {
    const t = Date.now(); customerText(s); customerSource(s)
    assert.ok(Date.now() - t < 2000, `${s.slice(0, 12)}... took ${Date.now() - t} ms`)
  }
})
