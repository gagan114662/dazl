// #2326. Initial operator thresholds, in seconds. One interactive admission
// contributes once, even after reclaims. A fresh job gets its full target
// window before affecting alerts. No per-job or per-tenant output.
import type { Db } from '../db/client.ts'
import { enrichState } from '../scan/enrichment.ts'

const SHOWN_S = 120
const READY_S = 300
const DAY = 86400
const MIN_VOLUME = 20

// This is the only query in the health path. It uses the partial acceptance
// index, needs no join and returns only a fixed state to the public endpoint.
export async function searchHealth(db: Db, now: number) {
  const counts = await db.get<{ eligible: number; viewed: number; shown: number; ready: number }>(`
    SELECT count(*) AS eligible, count(search_viewed_at) AS viewed,
      count(CASE WHEN search_shown_at BETWEEN search_accepted_at AND search_accepted_at + ? THEN 1 END) AS shown,
      count(CASE WHEN search_ready_at BETWEEN search_accepted_at AND search_accepted_at + ? THEN 1 END) AS ready
      FROM scan_jobs WHERE search_accepted_at BETWEEN ? AND ?`, [SHOWN_S, READY_S, now - DAY, now - READY_S])
  if (!counts) throw new Error('search_counts_unavailable')
  const n = Number(counts.eligible)
  const state = n < MIN_VOLUME ? 'low_volume'
    : Number(counts.viewed) < n / 2 ? 'missing_views'
    : Number(counts.shown) < n / 2 ? 'slow_or_empty'
    : Number(counts.ready) < n / 10 ? 'low_ready' : 'ok'
  return { state, eligible: n, viewed: Number(counts.viewed), shown_in_120s: Number(counts.shown), ready_in_300s: Number(counts.ready) }
}

type Time = number | string | null
type Row = {
  accepted: number; claimed: Time; saved: Time; viewed: Time; shown: Time; ready: Time; departed: Time
  status: string; attempts: number; finished: Time; enriching: Time; enriched: Time
  stopped: number; timeout: number; incomplete: number; first_call: Time; first_settled: Time; calls: number
}
function distribution(seconds: number[], accepted: number, target: number | null = null) {
  seconds.sort((a, b) => a - b)
  const at = (p: number) => seconds[Math.ceil(seconds.length * p) - 1] ?? null
  const within = target === null ? null : seconds.filter(s => s <= target).length
  return {
    n: seconds.length, missing: accepted - seconds.length,
    p50_s: at(.5), p95_s: at(.95), p99_s: at(.99),
    ...(within === null ? {} : { target_s: target, within, fraction_of_accepted: accepted ? within / accepted : null }),
  }
}

// Operator-only. One row per accepted search joined to its latest attempt's
// outcome and all attempts' spend receipts. Read only booleans from private
// reports. A reservation is not proof of dispatch or a successful response.
export async function searchExperience(db: Db, now = Math.floor(Date.now() / 1000)) {
  const discovery = db.kind === 'sqlite'
    ? `CASE WHEN json_valid(r.report) THEN CASE
        WHEN EXISTS (SELECT 1 FROM json_each(r.report, '$.discover.cut_short') WHERE value = 'engine_deadline') THEN 2
        WHEN json_array_length(r.report, '$.discover.cut_short') > 0
          OR json_extract(r.report, '$.discover.stop') IN ('max_tokens','pause_turn','refusal','unknown') THEN 1 ELSE 0 END ELSE 0 END`
    : `CASE WHEN (r.report::jsonb #> '{discover,cut_short}') @> '["engine_deadline"]'::jsonb THEN 2
        WHEN jsonb_array_length(r.report::jsonb #> '{discover,cut_short}') > 0
          OR r.report::jsonb #>> '{discover,stop}' IN ('max_tokens','pause_turn','refusal','unknown') THEN 1 ELSE 0 END`
  const rows = await db.all<Row>(`
    SELECT search_accepted_at AS accepted, search_claimed_at AS claimed, search_saved_at AS saved,
      search_viewed_at AS viewed, search_shown_at AS shown, search_ready_at AS ready, search_left_at AS departed,
      status, attempts, finished_at AS finished, enrich_started_at AS enriching, enrich_finished_at AS enriched,
      CASE WHEN error IN ('cancelled','stopped_early') THEN 1 ELSE 0 END AS stopped,
      CASE WHEN error IN ('timeout','scan_timeout') OR cut = 2 THEN 1 ELSE 0 END AS timeout,
      CASE WHEN cut > 0 OR error IS NOT NULL OR EXISTS (SELECT 1 FROM scan_source_runs s
        WHERE s.job_id = j.id AND s.attempt = j.attempts AND s.status LIKE 'partial%') THEN 1 ELSE 0 END AS incomplete,
      (SELECT min(c.created_at) FROM scan_spend_calls c WHERE c.user_id = j.user_id AND c.scan_job_id = j.id AND c.status <> 'refused') AS first_call,
      (SELECT min(c.settled_at) FROM scan_spend_calls c WHERE c.user_id = j.user_id AND c.scan_job_id = j.id AND c.status = 'settled') AS first_settled,
      (SELECT count(*) FROM scan_spend_calls c WHERE c.user_id = j.user_id AND c.scan_job_id = j.id AND c.status = 'settled') AS calls
      FROM (SELECT b.id, b.user_id, b.status, b.error, b.attempts, b.finished_at, b.enrich_started_at, b.enrich_finished_at,
        b.search_accepted_at, b.search_claimed_at, b.search_saved_at, b.search_viewed_at, b.search_shown_at,
        b.search_ready_at, b.search_left_at, ${discovery} AS cut FROM scan_jobs b
        LEFT JOIN scan_run_report r ON r.job_id = b.id AND r.attempt = b.attempts
        WHERE b.search_accepted_at BETWEEN ? AND ?) j`, [now - DAY, now])

  const samples = { claim: [] as number[], first_reservation: [] as number[], first_settlement: [] as number[],
    saved: [] as number[], shown: [] as number[], ready: [] as number[], terminal: [] as number[] }
  const totals = { accepted: rows.length, active: 0, done: 0, failed: 0, stopped: 0, timed_out: 0, partial: 0,
    empty: 0, saved_unshown: 0, missing_view: 0, left: 0, left_before_shown: 0, retried: 0, settled_calls: 0,
    empty_after_settlement: 0 }
  for (const r of rows) {
    const sample = (key: keyof typeof samples, at: Time) => {
      if (at !== null && Number(at) >= Number(r.accepted) && Number(at) <= now) samples[key].push(Number(at) - Number(r.accepted))
    }
    const stage = enrichState({ status: r.status, enrich_started_at: Number(r.enriching), enrich_finished_at: Number(r.enriched) }, now)
    const terminal = stage !== 'running' && (r.status === 'done' || r.status === 'failed')
    const saved = r.saved !== null
    // A pending job may pass through running solely to honour the status
    // transition constraint on cancellation. Do not count that as queue service.
    if (!r.stopped || saved || r.first_call !== null) sample('claim', r.claimed)
    sample('first_reservation', r.first_call)
    sample('first_settlement', r.first_settled)
    sample('saved', r.saved)
    sample('shown', r.shown)
    sample('ready', r.ready)
    totals.settled_calls += Number(r.calls)
    if (r.attempts > 1) totals.retried++
    if (r.viewed === null) totals.missing_view++
    if (r.departed !== null) {
      totals.left++
      if (r.shown === null || Number(r.departed) < Number(r.shown)) totals.left_before_shown++
    }
    if (saved && r.shown === null) totals.saved_unshown++
    if (!terminal) { totals.active++; continue }
    if (stage !== 'interrupted' && r.finished !== null) sample('terminal', Math.max(Number(r.finished), Number(r.enriched)))
    if (r.status === 'failed') totals.failed++
    else {
      totals.done++
      if (!saved) { totals.empty++; if (r.calls > 0) totals.empty_after_settlement++ }
    }
    if (r.stopped) totals.stopped++
    if (r.timeout) totals.timed_out++
    if (saved && (r.incomplete || r.status === 'failed' || stage === 'interrupted')) totals.partial++
  }
  return { window_s: DAY, ...totals, milestones: {
    first_claim: distribution(samples.claim, rows.length), first_reservation: distribution(samples.first_reservation, rows.length),
    first_settlement: distribution(samples.first_settlement, rows.length), first_saved: distribution(samples.saved, rows.length),
    first_shown: distribution(samples.shown, rows.length, SHOWN_S), first_ready: distribution(samples.ready, rows.length, READY_S),
    terminal: distribution(samples.terminal, rows.length),
  }, alert: await searchHealth(db, now) }
}
