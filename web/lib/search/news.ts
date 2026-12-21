// Free news search: the GDELT Project DOC 2.0 API (https://blog.gdeltproject.org/gdelt-doc-2-0-api-debuts/). A second
// search backend beside TinyFish, so lead finding does not depend on one provider's quota or coverage, and still works
// when TinyFish is off. Global news in 65+ languages, each article with its publisher URL, date and language. GDELT data
// is open for any use, commercial included, with attribution ("GDELT Project"), so evidence from here is labelled so.
// (Bing News RSS was tried first and dropped: its feed terms forbid commercial use.)
//
// Nothing here is business- or place-specific: the queries are the scan's own (already carrying the buyer's place),
// the language filter is the ICP's. The GDELT API documentation asks for modest request rates; the 5.1 s spacing used here is a conservative choice of
// this code, NOT a verified published limit (the primary documentation was not found to state one). Every request in
// this process goes through one shared queue.
import type { SafeGet } from '../sources/types.ts'
import type { SearchHit } from './tinyfish.ts'
import type { Db } from '../db/client.ts'
import { takeTurn, type LimitKey, type Turn } from '../shared/limits.ts'

export const newsEnabled = (env: Record<string, string | undefined> = process.env) => env.NEWS_SEARCH_ENABLED !== '0'
export const NEWS_PER_SCAN = 3
export const NEWS_SOURCE = 'news:gdelt'
// GDELT's terms (https://www.gdeltproject.org/about.html) allow commercial use but require a citation AND a link to
// https://www.gdeltproject.org/ for any use or redistribution. Shown beside every lead GDELT surfaced (leads page, CSV).
// The publisher's article URL is a different attribution and does not replace it.
export const GDELT_URL = 'https://www.gdeltproject.org/'
export const GDELT_ATTRIBUTION = 'Found through the GDELT Project'
const GAP_MS = 5_100

// ISO 639-1 -> GDELT sourcelang name. Unknown codes mean no language filter (never a guess).
const LANG: Record<string, string> = { en: 'english', pt: 'portuguese', es: 'spanish', fr: 'french', de: 'german', it: 'italian', nl: 'dutch', hi: 'hindi', mr: 'marathi', ja: 'japanese', zh: 'chinese', ko: 'korean', ar: 'arabic', pl: 'polish', sv: 'swedish', tr: 'turkish', id: 'indonesian', ru: 'russian', uk: 'ukrainian', ro: 'romanian', cs: 'czech', da: 'danish', fi: 'finnish', no: 'norwegian', he: 'hebrew', th: 'thai', vi: 'vietnamese', ms: 'malay', bn: 'bengali', ta: 'tamil', te: 'telugu', ur: 'urdu', fa: 'persian', el: 'greek', hu: 'hungarian' }
export const gdeltLang = (language?: string) => (language ? LANG[language.toLowerCase()] ?? null : null)

// GDELT query syntax: quoted phrases and OR groups pass through; a language filter is appended when known.
export function newsUrl(query: string, lang: string | null, timespan = '1month'): string {
  const q = `${query.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 240)}${lang ? ` sourcelang:${lang}` : ''}`
  const p = new URLSearchParams({ query: q, mode: 'artlist', format: 'json', maxrecords: '15', timespan, sort: 'datedesc' })
  return `https://api.gdeltproject.org/api/v2/doc/doc?${p}`
}

// seendate is "20261021T061500Z" and is when GDELT OBSERVED the article, not when the business event happened: it is kept
// as `observed` (context only) and `date` stays null, so the model must take event timing from the fetched page text or
// leave it unknown. Titles come tokenized ("$1 . 5 million"); they are labels, never quoted as evidence.
export function parseGdelt(body: string, max = 15): SearchHit[] { return parseGdeltStrict(body, max) ?? [] }
// A 200 whose body is not the documented shape (invalid HTML / text, an empty object, a missing `articles` array) is a PARSE FAILURE (null), never a search that found nothing.
// Only a JSON object carrying an `articles` array (possibly empty) is a real answer.
// GDELT answers an over-rate caller with a 200 whose body is plain text starting "Please limit requests". It is not
// JSON and not an outage: count it apart from failed requests, stop this scan's remaining queries (more will be
// limited too), and widen the shared spacing so later scans do not keep the provider throttling this server.
export const isGdeltLimit = (body: string): boolean => /^\s*please limit requests/i.test(body)
const LIMITED_GAP_MS = 60_000
// #1157 (prod 2026-11-14: GDELT answered 429 or not at all, and the news stage failed 3 of 3): a request that was throttled
// (HTTP 429 / 503) or got no answer is retried ONCE after RETRY_BACKOFF_MS. If the retry fails too, the provider is down or
// throttling this server: the remaining queries are not sent (each would wait for the same failure), the stage ends with
// what it has, and the run goes on with its other sources. Bounded: at most one extra request and one backoff per scan.
const RETRY_BACKOFF_MS = 8_000
const RETRYABLE = (r: { status: number } | null): boolean => r === null || r.status === 429 || r.status === 503
let learnedGapMs = 0
export function parseGdeltStrict(body: string, max = 15): SearchHit[] | null {
  const d = parseGdeltDetail(body, max)
  return d ? d.hits : null
}
// Entry-level validation: an entry that is not an object, or has no string url / title, is MALFORMED (a null entry never throws). An array whose entries are ALL malformed is a parse
// failure (null) - never a successful zero; some malformed beside valid ones keeps the valid hits and reports `malformed` so the caller marks the result partial. A well-formed entry
// the policy drops (a non-https url) is not malformed.
export function parseGdeltDetail(body: string, max = 15): { hits: SearchHit[]; malformed: number } | null {
  let j: unknown
  try { j = JSON.parse(body) } catch { return null }
  const arts = (j as { articles?: unknown } | null)?.articles
  if (!Array.isArray(arts)) return null
  const out: SearchHit[] = []
  let malformed = 0
  for (const a of arts) {
    const o = a && typeof a === 'object' && !Array.isArray(a) ? a as Record<string, unknown> : null
    if (!o || typeof o.url !== 'string' || typeof o.title !== 'string') { malformed++; continue }
    if (!/^https:\/\/[^\s]{4,480}$/.test(o.url)) continue
    if (out.length >= max) continue
    const d = typeof o.seendate === 'string' ? o.seendate.match(/^(\d{4})(\d{2})(\d{2})T/) : null
    out.push({ url: o.url, title: o.title.replace(/\s+([.,:;!?%)])/g, '$1').replace(/([($])\s+/g, '$1').slice(0, 200), snippet: '', date: null, observed: d ? `${d[1]}-${d[2]}-${d[3]}` : null, via: 'gdelt' })
  }
  if (arts.length > 0 && malformed === arts.length) return null
  return { hits: out, malformed }
}

// One request at a time, at least GAP_MS after the previous one ended (conservative spacing, not a published limit).
// Within this process: the queue below, as before. Across processes and restarts (#1396): given a store, each request
// also takes the source's shared turn (lib/shared/limits.ts) and leaves its gap behind in the store when it ends, so
// two processes never call at once or closer than the gap, and a restarted process waits out what is left of it.
// For one process the turn is always free by the time its own queue has waited, so its spacing is unchanged.
// A turn that cannot be had within NEWS_MAX_WAIT_MS is not waited for any longer: the request is not sent and counts as
// one that got no answer. A store that cannot answer leaves this process on its own queue (said on stderr), as before.
// The widened gap after an over-rate answer stays this process's own knowledge; other processes meet it as the gap
// this process leaves behind, and learn it themselves at their own first over-rate answer.
const NEWS_TURN: LimitKey = { scope: 'news-gdelt' }
export const NEWS_HOLD_MS = 30_000
export const NEWS_MAX_WAIT_MS = 600_000
let last = 0
let chain: Promise<unknown> = Promise.resolve()
export const resetNewsQueue = () => { last = 0; chain = Promise.resolve(); learnedGapMs = 0 }
interface QueueOptions { gapMs: number; sleep: (ms: number) => Promise<void>; clock: () => number; store?: Db; maxWaitMs: number; heartbeat?: boolean; beforeRequest?: () => void | Promise<void> }
function queued<T>(f: () => Promise<T>, o: QueueOptions): Promise<T | null> {
  const run = chain.then(async () => {
    const wait = last + Math.max(o.gapMs, learnedGapMs) - o.clock()
    if (wait > 0) await o.sleep(wait)
    let turn: Turn | null | undefined
    if (o.store) {
      try { turn = await takeTurn(o.store, NEWS_TURN, { holdMs: NEWS_HOLD_MS, maxWaitMs: o.maxWaitMs, clock: o.clock, sleep: o.sleep, heartbeat: o.heartbeat }) }
      catch (e) { console.error('news: shared spacing store unavailable; spacing requests within this process only', e instanceof Error ? e.message.slice(0, 120) : 'error') }
    }
    if (turn === null) return null
    try {
      // A shared turn can wait longer than a scan lease. Renew and fence the attempt after that wait, immediately
      // before the external request, so a reaped/reclaimed attempt never sends stale work.
      await o.beforeRequest?.()
      return await f()
    } finally {
      if (turn) await turn.finish(Math.max(o.gapMs, learnedGapMs)).catch(() => { /* the hold runs out on its own */ })
      last = o.clock()
    }
  })
  chain = run.catch(() => undefined)
  return run
}

// At most NEWS_PER_SCAN queries. A failed, limited or empty query only means fewer hits.
// Request outcomes are kept apart from the hits: an empty `hits` with failed === attempted is an outage, never a search that found nothing.
// Failure classes, counted per failed request (bounded counts and status codes only - never payloads, URLs or bodies):
// network = the request itself failed (timeout, DNS, reset); http = a non-200 answer (status kept in http_statuses);
// empty_body = 200 with no body; parse = 200 that was not the documented shape or whose every entry was invalid.
export interface NewsFailureClasses { network: number; http: number; empty_body: number; parse: number }
// Every attempted query is exactly one of these: ok (usable hits), empty (a valid answer with nothing in it - a real zero), limited, failed.
export interface NewsQueryClasses { ok: number; empty: number; limited: number; failed: number }
export interface NewsSearchResult { retried?: number; gave_up?: boolean; hits: SearchHit[]; attempted: number; failed: number; limited: number; malformed: number; failure_classes: NewsFailureClasses; http_statuses: Record<string, number>; query_classes: NewsQueryClasses }   // limited: provider said over-rate (stopped early); never an outage   // malformed: invalid entries inside otherwise-valid answers (valid ones are kept; the result is partial)
export async function newsSearch(http: SafeGet, queries: string[], language?: string, opts: { gapMs?: number; sleep?: (ms: number) => Promise<void>; retryBackoffMs?: number; store?: Db; clock?: () => number; maxWaitMs?: number; heartbeat?: boolean; beforeRequest?: () => void | Promise<void> } = {}): Promise<NewsSearchResult> {
  const sleep = opts.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
  const lang = gdeltLang(language)
  const hits: SearchHit[] = []
  const seen = new Set<string>()
  let attempted = 0, failed = 0, malformed = 0, limited = 0
  const failure_classes: NewsFailureClasses = { network: 0, http: 0, empty_body: 0, parse: 0 }
  const http_statuses: Record<string, number> = {}
  const query_classes: NewsQueryClasses = { ok: 0, empty: 0, limited: 0, failed: 0 }
  let retried = 0, gave_up = false
  const queue: QueueOptions = { gapMs: opts.gapMs ?? GAP_MS, sleep, clock: opts.clock ?? Date.now, store: opts.store, maxWaitMs: opts.maxWaitMs ?? NEWS_MAX_WAIT_MS, heartbeat: opts.heartbeat, beforeRequest: opts.beforeRequest }
  // The over-rate answer widens the spacing before this request's turn ends, so the gap it leaves in the store is the wide one.
  const get = (q: string) => queued(async () => {
    const r = await http(newsUrl(q, lang), { accept: 'application/json' }).catch(() => null)
    if (r && r.status === 200 && r.body && isGdeltLimit(r.body)) learnedGapMs = LIMITED_GAP_MS
    return r
  }, queue)
  for (const q of queries.slice(0, NEWS_PER_SCAN)) {
    attempted++
    let r = await get(q)
    if (RETRYABLE(r) && retried === 0) {   // one retry per scan, after a backoff
      retried++
      await sleep(opts.retryBackoffMs ?? RETRY_BACKOFF_MS)
      r = await get(q)
      if (RETRYABLE(r)) gave_up = true
    } else if (RETRYABLE(r)) gave_up = true   // the retry is spent: a second outage means the provider is down for this scan
    if (!r) { failed++; failure_classes.network++; query_classes.failed++; if (gave_up) break; continue }   // the request never got an answer: timeout/DNS/reset - a network failure, not an empty search
    if (r.status !== 200) { failed++; failure_classes.http++; http_statuses[String(r.status)] = (http_statuses[String(r.status)] ?? 0) + 1; query_classes.failed++; if (gave_up) break; continue }
    if (!r.body) { failed++; failure_classes.empty_body++; query_classes.failed++; continue }   // 200 with nothing in it: an empty body is a failed answer, not a zero-result search
    if (isGdeltLimit(r.body)) { limited++; learnedGapMs = LIMITED_GAP_MS; query_classes.limited++; break }
    const parsed = parseGdeltDetail(r.body)
    if (!parsed) { failed++; failure_classes.parse++; query_classes.failed++; continue }   // 200 but malformed (not the documented shape, or every entry invalid): a parse failure, counted with the failed requests
    malformed += parsed.malformed
    for (const h of parsed.hits) if (!seen.has(h.url)) { seen.add(h.url); hits.push(h) }
    if (parsed.hits.length > 0) query_classes.ok++
    else if (parsed.malformed > 0) { failed++; failure_classes.parse++; query_classes.failed++ }   // an answer whose entries were all unusable is a parse failure, not a clean zero
    else query_classes.empty++   // a valid answer with nothing in it: the only real zero-result search
  }
  return { hits, attempted, failed, limited, malformed, failure_classes, http_statuses, query_classes, retried, gave_up }
}
