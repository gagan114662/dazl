import type { Db } from '../db/client.ts'
import { readHasKey } from '../llm/key-store.ts'
import { COUNTED_SCAN_SQL } from '../plans.ts'
import { recordedJobCostUsd, SUBSCRIPTION_TRIAL_DEBIT_SQL } from '../scan/job-cost.ts'
import { effectiveStatus } from '../scan/enrichment.ts'
import { monthStartSeconds } from './pro-allowance.ts'
import { freeSearchUse, proAllowanceFor, type LedgerRow } from './trial-budget.ts'

// #2340: Settings > Plan's "What used your searches": every search the workspace started this UTC month, what it did to the
// counts and what was recorded for it. Read-only, tenant-scoped (every member of the workspace reads it, as the Leads history).
// Each fact comes from the record its counter already reads, never a second rule:
//   - a Dazl-paid search (funded_by 'trial': a free search, or a Pro plan's included search) is used, given back or still
//     settling by its reservation (trial-budget.ts freeSearchUse, the rule the free-search count uses). Which count it drew on
//     follows admission: on a Pro plan a search started by hand is an included search (POST /api/scan admits it with
//     includedPlan), and any other Dazl-paid search is admitted by the free rules yet still counts toward the month's
//     included searches (proMonthLedger counts every Dazl-paid search). No search records the plan it ran under, so a plan
//     change during the month is read as the current plan;
//   - any other search counts toward the plan's monthly count by COUNTED_SCAN_SQL (lib/plans.ts, the quota's own predicate);
//   - its recorded cost is the job's one cost (job-cost.ts, #1517), and paid steps that never reported a cost are the per-call
//     ledger's 'reserved' rows, counted the way the Leads history counts them;
//   - its limit is the most the cap ledger lets it reserve (spend_cap_usd), lowered to a free search's own reserve.
export type SearchStart = 'you' | 'recurring' | 'import'
export type SearchUse = 'free_used' | 'free_given_back' | 'free_settling' | 'counted' | 'not_counted' | 'unknown'
// The Dazl-paid count a search drew on (null when the workspace's own connection paid).
export type DrawsOn = 'free' | 'included' | 'free_and_included' | null
export interface MonthSearch {
  id: string; at: number; started: SearchStart; status: string; error: string | null; use: SearchUse; paid_by_dazl: boolean
  draws_on: DrawsOn; cost_usd: number | null; unsettled_steps: number; unsettled_usd: number; limit_usd: number | null
}
// allowance: which count the month's reset matters to. 'own' = a workspace with its own provider connection, whose searches
// run on it whatever the plan (POST /api/scan funds by dazl only without one), so the monthly count; 'included' = a Pro plan
// with included searches; 'free' = free searches only, which are per account and never start again.
export interface SearchesThisMonth { since: number; resets_at: number; allowance: 'included' | 'own' | 'free'; searches: MonthSearch[]; more: boolean }

// A month holds at most this many rows on the page; `more` says the month has older ones beyond them.
export const MONTH_SEARCHES_LIMIT = 200

const num = (v: unknown): number | null => { const n = typeof v === 'string' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : null }
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 't'

export function nextMonthStartSeconds(nowS: number): number {
  const d = new Date(nowS * 1000)
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000)
}

type JobRow = {
  id: string; created_at: number | string; status: string; error: string | null; funded_by: string | null; csv_domain: string | null; watch_id: string | null
  monitor_run: unknown; counted: unknown; attempts: number | string | null; candidates: number | string | null
  enrich_started_at: number | null; enrich_finished_at: number | null
  spend_reserved_usd: number | string | null; spend_cap_reserved_usd: number | string | null; spend_cap_usd: number | string | null; subscription_trial_usd: number | null
}

export async function searchesThisMonth(db: Db, tenantId: string, nowS = Math.floor(Date.now() / 1000), env: Record<string, string | undefined> = process.env): Promise<SearchesThisMonth> {
  const since = monthStartSeconds(nowS)
  const jobs = await db.all<JobRow>(
    `SELECT j.id, j.created_at, j.status, j.error, j.funded_by, j.csv_domain, j.watch_id, j.attempts, j.candidates, j.enrich_started_at, j.enrich_finished_at,
            j.spend_reserved_usd, j.spend_cap_reserved_usd, j.spend_cap_usd, ${SUBSCRIPTION_TRIAL_DEBIT_SQL} AS subscription_trial_usd,
            EXISTS (SELECT 1 FROM monitor_runs m WHERE m.job_id = j.id) AS monitor_run,
            CASE WHEN ${COUNTED_SCAN_SQL} THEN 1 ELSE 0 END AS counted
     FROM scan_jobs j
     WHERE j.user_id = ? AND j.created_at >= ?
     ORDER BY j.created_at DESC, j.insert_seq DESC LIMIT ?`, [tenantId, since, MONTH_SEARCHES_LIMIT + 1])
  const page = jobs.slice(0, MONTH_SEARCHES_LIMIT)
  const ids = page.map(j => j.id)
  const holes = ids.map(() => '?').join(',')
  const reservations = new Map<string, { reserve_usd: number | string; settled_at: number | null; settled_attempt: number | null; given_back_at: number | null; kind: string | null }>()
  const unsettled = new Map<string, { n: number; usd: number }>()
  if (ids.length) {
    for (const r of await db.all<{ job_id: string; reserve_usd: number | string; settled_at: number | null; settled_attempt: number | null; given_back_at: number | null; kind: string | null }>(
      `SELECT job_id, reserve_usd, settled_at, settled_attempt, given_back_at, kind FROM trial_reservations WHERE tenant_id = ? AND kind = 'scan' AND job_id IN (${holes})`, [tenantId, ...ids])) reservations.set(r.job_id, r)
    for (const r of await db.all<{ id: string; n: number | string; usd: number | string | null }>(
      `SELECT c.scan_job_id AS id, COUNT(*) AS n, SUM(c.reserve_usd) AS usd FROM scan_spend_calls c
       WHERE c.user_id = ? AND c.status = 'reserved' AND c.reserve_usd > 0 AND c.scan_job_id IN (${holes}) GROUP BY c.scan_job_id`, [tenantId, ...ids])) unsettled.set(r.id, { n: Number(r.n), usd: num(r.usd) ?? 0 })
  }
  const pro = await proAllowanceFor(db, tenantId, env)
  const allowance = await readHasKey(db, tenantId, env) ? 'own' : pro ? 'included' : 'free'
  const searches = page.map((j): MonthSearch => {
    const trial = j.funded_by === 'trial'
    const r = trial ? reservations.get(j.id) : undefined
    const use: SearchUse = trial
      ? r ? ({ used: 'free_used', given_back: 'free_given_back', settling: 'free_settling' } as const)[freeSearchUse({ ...r, tenant_id: tenantId, reserve_usd: Number(r.reserve_usd), day: 0, status: j.status, error: j.error, candidates: num(j.candidates), attempts: num(j.attempts), spend_reserved_usd: num(j.spend_reserved_usd), spend_cap_reserved_usd: j.spend_cap_reserved_usd } satisfies LedgerRow)] : 'unknown'
      : truthy(j.counted) ? 'counted' : 'not_counted'
    const limits = [num(j.spend_cap_usd), r ? num(r.reserve_usd) : null].filter((v): v is number => v !== null && v > 0)
    const held = unsettled.get(j.id)
    const started: SearchStart = j.csv_domain ? 'import' : j.watch_id || truthy(j.monitor_run) ? 'recurring' : 'you'
    return {
      id: j.id, at: Number(j.created_at), started,
      status: effectiveStatus({ status: j.status, enrich_started_at: num(j.enrich_started_at), enrich_finished_at: num(j.enrich_finished_at) }, nowS), error: j.error,
      use, paid_by_dazl: trial, draws_on: !trial ? null : !pro ? 'free' : started === 'you' ? 'included' : 'free_and_included', cost_usd: recordedJobCostUsd(j.spend_reserved_usd, j.spend_cap_reserved_usd, j.subscription_trial_usd),
      unsettled_steps: held?.n ?? 0, unsettled_usd: held?.usd ?? 0, limit_usd: limits.length ? Math.min(...limits) : null,
    }
  })
  return { since, resets_at: nextMonthStartSeconds(nowS), allowance, searches, more: jobs.length > MONTH_SEARCHES_LIMIT }
}
