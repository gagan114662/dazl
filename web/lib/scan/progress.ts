// Live per-source progress and the four honest ways a scan can end, derived only from what the job recorded (scan_source_runs rows, the run report). Pure functions; the status
// route serves the result so the UX can poll it while a scan runs.
//   per source:  { source, status, candidates, accepted, review, rejected }   null = not known yet (never a fabricated zero)
//   outcome:     failed (which source), rejected (counts per reason), zero-match (the sources returned nothing), or yielded N leads (see scan-outcome.ts)
export type SourceStatus = 'running' | 'ok' | 'empty' | 'failed' | 'skipped' | 'unavailable' | 'partial' | 'no_candidates'   // no_candidates: it returned evidence but none of it was extracted as a candidate (not "found nothing"); partial: it answered, but some of its requests or entries failed - never ok, never an empty result; unavailable: the source gave nothing usable (no results, or switched off) - NOT proof that it failed
export type SourceState = 'queued' | 'running' | 'done' | 'failed'
export interface SourceProgress { source: string; state: SourceState; status: SourceStatus; note: string | null; candidates: number | null; accepted: number | null; review: number | null; rejected: number | null }
export interface SourceRunRow { collector?: unknown; status?: unknown; evidence_count?: unknown; candidate_count?: unknown; verified_count?: unknown; review_count?: unknown }

const FAILED = /^(?:error|timeout|failed|auth|quota|rate_limited|upstream)/i   // 'unavailable' is deliberately not here: the runner also records it for a search that returned no results or a source that is off
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

export function sourceStatusOf(raw: string, jobRunning: boolean): SourceStatus {
  if (raw === 'started') return jobRunning ? 'running' : 'failed'   // a source that never reported by the end of the scan did not complete
  if (/^limited/i.test(raw)) return 'failed'   // the provider answered "slow down" (rate-limited): this scan did not get the source's answer - a failure for this scan, never ok, never a clean empty result
  if (FAILED.test(raw)) return 'failed'
  if (/^skipped/i.test(raw)) return 'skipped'
  if (raw === 'unavailable') return 'unavailable'
  if (/^partial/i.test(raw)) return 'partial'
  if (raw === 'no_candidates') return 'no_candidates'
  if (raw === 'empty') return 'empty'
  return 'ok'
}

// The four states the UI shows. A source only gets a row once it starts, so 'queued' means a row that says so; a source with no row yet is simply not listed (never invented).
export const stateOf = (raw: string, status: SourceStatus): SourceState => (/^(?:queued|pending)$/i.test(raw) ? 'queued' : status === 'running' ? 'running' : status === 'failed' ? 'failed' : 'done')

// #1205: why the job-board source could not use a place, in plain words that name the place and what to change (runner: placeSkipReason).
// "skipped_no_place:<kind>:<text>"; a bare "skipped_no_place" (no place anywhere) still gets a reason.
export function skipNote(raw: string): string | null {
  // #1395: the job boards were not searched because the place in the search could not be read for certain (never another place instead)
  // each reason names its own cause: a spend limit or a failed model call never asks the user to rewrite their place (Qodo, #1527)
  const plan = /^skipped_request_plan(?::([a-z_]+))?$/i.exec(raw)
  if (plan) switch (plan[1]) {
    case 'spend_refused': return 'Job postings were not searched: the spend limit had no room left for this step. Try again later, or raise the limit.'
    case 'error': return 'Job postings were not searched: the model could not read your search just now. Try again.'
    case 'schema': return 'Job postings were not searched: the model\'s reading of your search was incomplete. Try again, or write the city and its country.'
    default: return 'Job postings were not searched: the place in your search could not be read for certain. Try again, or write the city and its country.'
  }
  const m = /^skipped_no_place(?::([a-z]+)(?::(.*))?)?$/i.exec(raw); if (!m) return null
  const t = (m[2] ?? '').trim()
  switch (m[1]) {
    // docs/SPEC.md: the advice names no example city or country; it shows the shape with the person's own words.
    case 'region': return `'${t}' is a region. Job postings need a city, written with its country ('city, country').`
    case 'country': return `'${t}' is a whole country. Job postings need a city in it, written as 'city, ${t}'.`
    case 'province': return `'${t}' is a province. Job postings need a city in it, written as 'city, ${t}'.`
    case 'ambiguous': return `'${t}' could be more than one place. Add its state or country, as '${t}, region'.`
    case 'city': return `Job postings could not place '${t}'. Add its state or country, as '${t}, region'.`
    case 'several': return `Your search names more than one place (${t}). Job postings search one city at a time.`
    default: return 'No place in the search or your profile. Add a city with its country, as \'in city, country\'.'
  }
}
// "partial:1_of_3" -> "1 of 3 requests failed"; "partial:malformed" / a bare "partial" -> some of it could not be read.
// Throttling is named as throttling, never as an unreadable answer: "partial:limited_1_of_3" -> "1 of 3 requests
// rate-limited by the provider"; a bare "limited" / "limited_partial:2_of_3" row (failed overall) gets the same honesty.
export function partialNote(raw: string): string | null {
  const hold = /^partial_hold(?::([a-z_0-9]+))?$/i.exec(raw)
  if (hold) {
    // the source RAN, then a later request was refused: not "skipped", not an outage - and the copy names the ACTUAL hold reason
    const why = hold[1] ?? ''
    if (why === 'over_cap' || why === 'run_budget') return 'stopped by the spending limit after partial results'
    if (why === 'accounting_uncertain') return 'stopped after a request ended without a settled cost; partial results kept'
    // refused BEFORE send: the spend store did not answer, so no reservation was written and nothing was sent (spend-cap.ts)
    if (why === 'ledger_unavailable') return 'stopped because spend accounting could not be written, so the next paid request was not sent; partial results kept'
    if (why === 'provider_rejected' || why === 'key_rejected') return 'stopped after the provider rejected a request; partial results kept'
    return 'stopped by the spend guard after partial results'
  }
  const both = /^partial:(\d+)_of_(\d+)_plus_(\d+)_limited/i.exec(raw)
  if (both) return `${both[1]} of ${both[2]} requests failed and ${both[3]} rate-limited by the provider`
  const lim = /^partial:limited_(\d+)_of_(\d+)/i.exec(raw)
  if (lim) return `${lim[1]} of ${lim[2]} requests rate-limited by the provider`
  if (raw === 'limited') return 'rate-limited by the provider, asked to slow down'
  const lmix = /^limited_partial:(\d+)_of_(\d+)/i.exec(raw)
  if (lmix) return `rate-limited by the provider; ${lmix[1]} of ${lmix[2]} requests also failed`
  const m = /^partial:(\d+)_of_(\d+)/i.exec(raw)
  return m ? `${m[1]} of ${m[2]} requests failed` : /^partial/i.test(raw) ? 'some of its answer could not be read' : null
}
// Key-based web research (search:anthropic / search:openai) is retired (#510): provider.research refuses
// research_unbounded before any request. The runner still records the step (started, then skipped_hold), but that is
// not a source this scan could use, so it is never listed as one (#919). Rows that carry a real answer (ok / empty /
// error / partial, from scans before the retirement) stay, as does a finished scan's unanswered 'started' row (shown
// as failed, never hidden).
const RETIRED_RESEARCH = /^search:(?:anthropic|openai)$/
const neverCalled = (raw: string, running: boolean) => /^skipped/i.test(raw) || (running && /^(?:started|queued|pending)$/i.test(raw))
export const isRetiredResearchRow = (r: SourceRunRow, running: boolean): boolean =>
  RETIRED_RESEARCH.test(String(r.collector ?? '')) && neverCalled(String(r.status ?? ''), running)
export function progressOf(rows: SourceRunRow[], jobStatus: string): SourceProgress[] {
  const running = jobStatus === 'running' || jobStatus === 'pending'
  return (Array.isArray(rows) ? rows : []).filter(r => r && typeof r === 'object' && !isRetiredResearchRow(r, running)).map(r => {
    const candidates = num(r.candidate_count), accepted = num(r.verified_count), review = num(r.review_count)
    const rejected = candidates !== null && accepted !== null && review !== null ? Math.max(0, candidates - accepted - review) : null
    const raw = String(r.status ?? ''), status = sourceStatusOf(raw, running)
    return { source: String(r.collector ?? ''), state: stateOf(raw, status), status, note: partialNote(raw) ?? skipNote(raw) ?? (status === 'no_candidates' ? `${num(r.evidence_count) ?? 'some'} items read, none extracted as candidates` : null), candidates, accepted, review, rejected }
  }).filter(p => p.source)
}

// Inputs for scanOutcome() from the run report and the source rows: which sources failed, the per-reason counts of everything rejected, and how many search results came back.
export interface SourceFindings { evidence_sources: { source: string; evidence: number }[]; unknown_sources: string[] }
// Per recorded source (a null evidence or candidate count is UNKNOWN, even on status ok; a queued source is unknown), beyond the search: returned evidence but extracted no candidates (NOT a zero result), or gave nothing usable / was not run (unknown). A source that genuinely
// returned nothing is in neither list. Only search:tinyfish recorded 'unavailable' reads as "no results", and only when the run report shows ITS attempts all succeeded with 0 hits; the news fallback is judged by its own row ('empty' = zero hits, 'unavailable' = no queries or hits without usable page evidence = unknown).
export function sourceFindings(rows: SourceRunRow[], jobStatus: string, searchEmptyOk: boolean): SourceFindings {
  const evidence_sources: SourceFindings['evidence_sources'] = [], unknown_sources: string[] = []
  const rawOf = new Map(rows.map(r => [String(r.collector ?? ''), String(r.status ?? '')]))
  for (const p of progressOf(rows, jobStatus)) {
    const ev = num(rows.find(r => String(r.collector) === p.source)?.evidence_count)
    if (p.status === 'failed' || p.status === 'running') continue
    if (p.status === 'skipped') continue   // deliberately not asked (e.g. no hiring signal in the request): neither evidence nor a zero
    if (p.state === 'queued') { unknown_sources.push(p.source); continue }   // not started: unknown, whatever its counts say
    if (p.status === 'unavailable' && !(searchEmptyOk && p.source === 'search:tinyfish')) { unknown_sources.push(p.source); continue }
    if (p.status === 'unavailable') continue   // TinyFish's own row, cleared by ITS report (a clean 0)
    const cand = p.candidates
    if (cand !== null && cand > 0) continue    // produced candidates: not an empty source
    if (/^partial/i.test(rawOf.get(p.source) ?? '')) { unknown_sources.push(p.source); continue }   // answered, but some of it could not be read (malformed / oversize payload): unknown, never a zero
    if (ev !== null && ev > 0) { evidence_sources.push({ source: p.source, evidence: ev }); continue }   // evidence, no candidates: said by name, never a zero
    // A genuine nothing is stated, not assumed: 'empty', or an explicit 0 evidence AND 0 candidates. A null count (even on status ok) is unknown, never a zero.
    if (p.status === 'empty' || (ev === 0 && cand === 0)) continue
    unknown_sources.push(p.source)
  }
  return { evidence_sources, unknown_sources }
}

// How a discovery run that was cut short is described to the person. The run's own end states (lib/discover/agent.ts) that mean it
// did not finish its answer; 'end_turn' and a search limit reached with enough leads are ordinary ends and say nothing.
const DISCOVER_STOP_WORDS: Record<string, string> = Object.assign(Object.create(null), {
  max_tokens: 'its answer was cut off before it finished',
  pause_turn: 'it was still working when its turn limit was reached',
  refusal: 'the model declined part of the request',
  unknown: 'it ended without saying why',
})
// The ways lib/discover/run.ts records a run stopping short of what it set out to do.
const DISCOVER_CUT_SHORT_WORDS: Record<string, string> = Object.assign(Object.create(null), {
  second_pass_no_room: 'the spending limit left no room for a second search',
  second_pass_refused: 'a second search was refused by the spending limit',
  second_pass_max_tokens: "a second search's answer was cut off before it finished",
  second_pass_pause_turn: 'a second search was still working when its turn limit was reached',
  second_pass_refusal: 'the model declined part of a second search',
  second_pass_unknown: 'a second search ended without saying why',
  search_cap_short: 'it reached its search limit with fewer leads than asked for',
  people_pass_no_room: 'the spending limit left no room to look up people and contacts',
  people_pass_partial_room: 'the spending limit left room to look up people and contacts for only some of the leads',
  people_pass_capped: "people and contacts were looked up for only some of the leads, as this search's own limit allows",
  people_pass_refused: 'looking up people and contacts was refused by the spending limit',
  engine_incomplete: 'the research was cut short before it finished',
  engine_stopped: 'the search was stopped before it finished',
  engine_deadline: 'the search ran out of time and was stopped',
  engine_spend_limit: 'the search reached its spending limit and was stopped',
  companies_unchecked: 'some companies could not be checked, so the search finished with the leads it had',
  spend_limit: 'the search reached its spending limit, so it finished with the companies it had already checked',
  account_spend_limit: "the account reached its daily or monthly AI limit, so the search finished with the companies it had already checked",
  markets_unsearched: 'not every country named in the request was searched',
})
export function outcomeInputs(report: unknown, rows: SourceRunRow[], jobStatus: string): { failed_sources: string[]; reject_reasons: Record<string, number> | null; search_hits: number | null; partial_sources: string[]; stop_refusal_reason: string | null; provider_refusal?: 'service' | 'own_key' | 'own_key_credit' | 'request'; retry_at?: number; discovery_answered?: true; empty_reason?: string; stop_room?: { left_usd: number; needed_usd: number } } & SourceFindings {
  const rep = (report && typeof report === 'object' ? report : {}) as { discover?: { stop?: string; searches?: number; requests?: number; returned?: number; shown?: number; cut_short?: unknown; people_not_looked_up?: unknown } | null; funnel?: { review_reasons?: Record<string, number>; drop_reasons?: Record<string, number> }; search?: { hits_unique_urls?: number | null; hits_raw?: number | null; ok?: number | null; attempted?: number | null } | null; stop?: { code?: string | null; spend_refusal_reason?: string | null; room?: { left_usd?: unknown; needed_usd?: unknown } | null; retry_at?: unknown } | null }
  const partial = new Map(rows.map(r => [String(r.collector ?? ''), /^error_partial:(\d+)_of_(\d+)/.exec(String(r.status ?? ''))] as const))
  const failed = progressOf(rows, jobStatus).filter(p => p.status === 'failed').map(p => { const m = partial.get(p.source); return m ? `${p.source} (${m[1]} of ${m[2]} requests failed)` : p.note ? `${p.source} (${p.note})` : p.source })
  const search = rep.search ?? null
  // The report's `search` block describes the TinyFish search ONLY (the news fallback has its own row), so it speaks for that source alone. ANY failed attempt (1 of 3 succeeded) is a
  // named failure of that source: the empty result is then not proof of anything.
  const attempted = typeof search?.attempted === 'number' ? search.attempted : 0, ok = typeof search?.ok === 'number' ? search.ok : null
  if (attempted > 0 && ok !== null && ok < attempted && !failed.some(f => f.startsWith('search:tinyfish'))) failed.push(ok === 0 ? 'search:tinyfish' : `search:tinyfish (${attempted - ok} of ${attempted} search attempts failed)`)
  const reasons: Record<string, number> = {}
  for (const [k, v] of Object.entries(rep.funnel?.review_reasons ?? {})) if (typeof v === 'number' && v > 0) reasons[`review:${k}`] = v
  for (const [k, v] of Object.entries(rep.funnel?.drop_reasons ?? {})) if (typeof v === 'number' && v > 0) reasons[`dropped:${k}`] = v
  const hits = typeof search?.hits_unique_urls === 'number' ? search.hits_unique_urls : typeof search?.hits_raw === 'number' ? search.hits_raw : null
  const searchEmptyOk = attempted > 0 && ok === attempted && hits === 0   // a clean zero from TinyFish: clears TinyFish's own 'unavailable' row, no other source's
  const partial_sources = progressOf(rows, jobStatus).filter(p => p.status === 'partial').map(p => `${p.source} (${p.note})`)
  // A finished discovery run that ended before it had done what it set out to do is partial, and says why in ordinary words. Only
  // causes this code knows are shown: an unrecognised value in a saved report adds nothing and breaks nothing.
  const cutShort = jobStatus === 'done' && rep.discover ? [
    ...(typeof rep.discover.stop === 'string' && DISCOVER_STOP_WORDS[rep.discover.stop] ? [DISCOVER_STOP_WORDS[rep.discover.stop]] : []),
    ...[...new Set(Array.isArray(rep.discover.cut_short) ? rep.discover.cut_short : [])].flatMap(c => typeof c === 'string' && DISCOVER_CUT_SHORT_WORDS[c] ? [DISCOVER_CUT_SHORT_WORDS[c]] : []),
  ] : []
  // docs/SPEC.md rule 3: how many leads the people pass did not reach is said with the cause, never left out.
  const notLookedUp = rep.discover?.people_not_looked_up
  if (cutShort.length && typeof notLookedUp === 'number' && Number.isSafeInteger(notLookedUp) && notLookedUp > 0) cutShort.push(`${notLookedUp} more lead${notLookedUp === 1 ? '' : 's'} not researched for people and contacts yet`)
  if (cutShort.length) partial_sources.push(`search:claude_discover (${cutShort.join('; ')})`)
  // The stop block's exact refusal reason (null when not recorded): a legacy budget_stopped row must render neutrally.
  const stop_refusal_reason = rep.stop?.spend_refusal_reason ?? null
  // GetFoolish/dazl-qa#48: what the person can do about a refusal the provider proved (runner.ts; the words are RefusalKind in
  // lib/llm/provider-refusal.ts, repeated here because this file imports nothing). An unknown word in a saved report is ignored.
  const pr = (rep.stop as { provider_refusal?: unknown } | null | undefined)?.provider_refusal
  const provider_refusal = pr === 'service' || pr === 'own_key' || pr === 'own_key_credit' || pr === 'request' ? pr : null
  const retry_at = rep.stop?.retry_at
  // #1435: a search that did not start because too little budget was left records what was left and the least a search needs.
  // Present only when recorded, so every other outcome's inputs are exactly what they were.
  const r = rep.stop?.room, amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
  const stop_room = r && amount(r.left_usd) && amount(r.needed_usd) ? { left_usd: r.left_usd, needed_usd: r.needed_usd } : null
  const findings = sourceFindings(rows, jobStatus, searchEmptyOk)
  // Discovery records searches in its report, rather than in the source row's evidence count.
  const discover = rep.discover
  const searches = discover?.searches
  const discoverySource = 'search:claude_discover'
  const searchedWithoutCandidates = jobStatus === 'done' && discover?.stop === 'end_turn' &&
    discover.returned === 0 && discover.shown === 0 && typeof searches === 'number' &&
    Number.isSafeInteger(searches) && searches > 0 &&
    rows.some(row => row.collector === discoverySource && row.status === 'ok')
  if (searchedWithoutCandidates) findings.unknown_sources = findings.unknown_sources.filter(source => source !== discoverySource)
  return { failed_sources: failed, partial_sources, reject_reasons: Object.keys(reasons).length ? reasons : null, search_hits: hits, stop_refusal_reason,
    ...(stop_room ? { stop_room } : {}),
    ...(provider_refusal ? { provider_refusal } : {}),
    ...(amount(retry_at) ? { retry_at } : {}),
    ...(provider_refusal === 'service' && (discover?.requests ?? 0) > 0 ? { discovery_answered: true as const } : {}),
    // #1910: a search its spending limit ended before any company's check was finished did not come back empty: it stopped. Rewording is not the remedy.
    ...(searchedWithoutCandidates ? { empty_reason: rep.stop?.code === 'budget_stopped'
      ? 'The search reached its spending limit before it finished checking any company it had found. This does not show that no matching companies exist. A narrower request costs less to search.'
      : `Discovery ran ${searches} web ${searches === 1 ? 'search' : 'searches'} but returned no candidates. Try rewording the request with a clear buyer and one sign they need your service.` } : {}),
    ...findings }
}

// #1157 line 2: what the running page says about when the scan last made progress. A scan that has been quiet for 90 s
// says so plainly instead of an open-ended "Still running". It promises no retry or timing: a stuck scan may be retried
// or ended with a clear result, depending on attempts and the spend state (1157-F2). null = nothing recorded.
export const QUIET_AFTER_S = 90
export function lastActivityNote(nowS: number, lastAt: number | null | undefined): { text: string; quiet: boolean } | null {
  if (lastAt == null || !Number.isFinite(lastAt)) return null
  const ago = Math.max(0, Math.floor(nowS - lastAt))
  const when = ago < 60 ? `${ago} s ago` : `${Math.floor(ago / 60)} min ago`
  return ago >= QUIET_AFTER_S
    ? { text: `No new activity for ${Math.floor(ago / 60) >= 1 ? `${Math.floor(ago / 60)} min` : `${ago} s`}. If it stays stuck, dazl will retry it or stop it and tell you what happened.`, quiet: true }
    : { text: `Last activity ${when}`, quiet: false }
}
