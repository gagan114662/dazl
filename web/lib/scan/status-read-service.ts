import { shownIcp } from './carry-exclusions.ts'
import { parseLiveProgress } from './live-progress.ts'
import { readStoredReading } from './company-list-store.ts'
import { recordedJobCostUsd } from './job-cost.ts'
import { readProviderIssues } from './provider-issues.ts'
import { costPerVerificationPass, COST_PER_PASS_SCOPE } from './cost-per-verification-pass.ts'
import { freeSearchesKept } from './free-search-kept.ts'
import { signalReadings } from './targeting.ts'
import { normalizeIcp } from './icp.ts'
import { getJob } from './store-db.ts'
import { MAX_ATTEMPTS } from './store.ts'
import { numbers, readSourceRuns, readSourceStats, readModelUsage, readJobCost, readHeldPaidSteps, readRefusedModelCalls, readLastActivity, readTrialScanCap, readRecordedSpend } from './status-reads.ts'
import { emptySearchGivenBack, interruptedTrialAttemptRestored, trialCaps } from '../billing/trial-budget.ts'
import { settleReapedTrialForJob } from '../billing/trial-reap.ts'
import { clampToCap, compareActual, trialCapLine, trialScanCap, type RunEstimate } from './price-estimate.ts'
import { readRunReportRows } from './run-report.ts'
import { effectiveStatus, enrichState } from './enrichment.ts'
import { emptyExtractionReason } from './extraction-note.ts'
import { progressOf, outcomeInputs } from './progress.ts'
import { scanOutcome } from './scan-outcome.ts'
import { readFirst5 } from './first5-db.ts'
import type { Db } from '../db/client.ts'
import { currentScanPipelineDiagnostic } from './pipeline-diagnostic.ts'

// What a scan never stored, so a reader cannot mistake absence for a zero. Fixed list, not derived from data.
const NOT_RECORDED = ['search_queries', 'raw_search_hits', 'fetched_pages']
// When a scan DID record its search stats (scan_source_stats), these three exist; what still is not recorded is below.
const NOT_RECORDED_WITH_STATS = ['per_url_fetch_outcomes', 'model_token_usage']
const SOURCE_RUN_FIELDS = ['attempt', 'collector', 'status', 'evidence_count', 'candidate_count', 'verified_count', 'review_count', 'inserted_count'] as const

// Pure read service. A missing/foreign job returns undefined. Mutations and dispatch remain in the legacy route adapter.
export async function readScanStatus(db: Db, tenantId: string, jobId: string) {
  if (!/^[a-f0-9]{24}$/.test(jobId)) return undefined
  const rawJob = await getJob(db, tenantId, jobId)
  if (!rawJob) return undefined
  const job = numbers(rawJob, ['created_at', 'claimed_at', 'attempts', 'finished_at', 'candidates', 'verified', 'needs_review', 'dropped', 'enrich_started_at', 'enrich_finished_at', 'lead_count', 'icp_inferred'])
  // Owner-scoped (sourceRuns joins scan_jobs.user_id), read only. Values are passed through as stored: NULL stays null (unknown), never 0.
  const source_runs = (await readSourceRuns(db, tenantId, job.id) as Record<string, unknown>[]).map(r => Object.fromEntries(SOURCE_RUN_FIELDS.map(f => [f, r[f] ?? null])))
  // null = the table was never created (stats recording is off or this scan predates it): "not recorded". [] = table exists, nothing for this job.
  const source_stats = await readSourceStats(db, tenantId, job.id)
  const recorded = !!source_stats && source_stats.length > 0
  // Owner-scoped model request/token totals; recorded:false (all null) when nothing was stored. Never a fabricated zero.
  const model_usage = await readModelUsage(db, tenantId, job.id)
  // Per-stage run report (queries, every result URL with date/selected/text/own-fetch, each candidate's fate and reason, funnel, model): null = not recorded.
  const reportRows = await readRunReportRows(db, tenantId, job.id)
  const run_report = reportRows?.map(row => row.report) ?? null
  // A report from an older claim cannot describe the current attempt.
  const currentStatus = effectiveStatus(job)
  // Z2 (#1921): a terminal failed scan that died before the runner's finalizer can still hold an unsettled
  // trial reservation, so the outcome copy below would promise the free search back while the trial counter
  // still counts it. Settle and release this job first, so the copy, the counter and the allowance all read
  // the same settled state.
  if (currentStatus === 'failed' && (job.error === 'accounting_uncertain' || job.error === 'provider_rejected' || job.error === 'timeout')) await settleReapedTrialForJob(db, job.id)
  const pipeline_diagnostic = currentScanPipelineDiagnostic(reportRows, job.attempts, job.error, currentStatus === 'done' || currentStatus === 'failed' ? job.lead_count : null, currentStatus === 'done' || currentStatus === 'failed' || currentStatus === 'cancelled')
  // Why a scan that searched and read pages still extracted nothing (counts only). null when extraction produced candidates or was not recorded.
  const empty_reason = emptyExtractionReason((run_report as { extraction?: never }[] | null)?.at(-1)?.extraction)
  const fetchOutcomesRecorded = (run_report as { urls?: { own_fetch?: unknown }[]; candidates?: { own_fetch?: unknown }[] }[] | null)
    ?.some(report => report.urls?.some(url => typeof url.own_fetch === 'string') || report.candidates?.some(candidate => typeof candidate.own_fetch === 'string'))
  const notRecorded = (recorded ? NOT_RECORDED_WITH_STATS : NOT_RECORDED).filter(x => !(x === 'model_token_usage' && model_usage.recorded && model_usage.tokens_complete) && !(x === 'per_url_fetch_outcomes' && fetchOutcomesRecorded))
  // Live per-source progress (pollable while the scan runs) and the one honest outcome: failed (which source) / rejected (counts per reason) / zero-match / yielded N leads.
  const progress = progressOf(source_runs, effectiveStatus(job))
  const saved = await readJobCost(db, tenantId, job.id)
  // Spend for the "Nothing was charged" claim is the job's one recorded cost (job-cost.ts, #1517): the cap ledger, or the run guard for a job from before it; never the two added, never 0 for an unreadable column.
  const trial_attempt_restored = (job.error === 'accounting_uncertain' || job.error === 'provider_rejected') && await interruptedTrialAttemptRestored(db, tenantId, job.id)
  // #1910: a finished free search with no lead saved that was given back says so (scan-outcome.ts not_counted), only once it is recorded
  const trial_given_back = currentStatus === 'done' && Number(job.lead_count ?? 0) === 0 && await emptySearchGivenBack(db, tenantId, job.id)
  // #1727/#1862: the recorded spend (still-reserved started steps + settled actuals) tells a search that never ran from one
  // that stopped partway; a failed read passes nothing, so the outcome falls back to the interruption wording. Neither is charged (#2124).
  const recordedSpend = job.error === 'accounting_uncertain' || job.error === 'provider_rejected' ? await readRecordedSpend(db, tenantId, job.id) : null
  const uncertain_usd = recordedSpend ? (recordedSpend.reservedSteps > 0 ? recordedSpend.reservedUsd : null) : undefined
  const uncertain_steps = recordedSpend ? (recordedSpend.reservedSteps > 0 ? recordedSpend.reservedSteps : null) : undefined
  const settled_usd = recordedSpend ? recordedSpend.settledUsd : undefined
  const spend_rows = recordedSpend ? recordedSpend.spendRows : undefined
  const currentReport = reportRows?.findLast(row => Number(row.attempt) === job.attempts)?.report ?? null
  const currentSourceRuns = source_runs.filter(row => row.attempt === job.attempts)
  const currentEmptyReason = emptyExtractionReason((currentReport as { extraction?: never } | null)?.extraction)
  const free_search_kept = currentStatus === 'failed' && (await freeSearchesKept(db, tenantId, [job.id])).has(job.id)
  let reviewedSignals: string[] = []
  if (job.icp_inferred === 4 && !job.watch_id && job.icp) {
    try { reviewedSignals = normalizeIcp(JSON.parse(job.icp))?.signals ?? [] } catch { reviewedSignals = [] }
  }
  const outcome = scanOutcome({ ...(job as object), wordings: signalReadings(job.query, job.icp, reviewedSignals, job.icp_inferred === 0), free_search_kept, uncertain_usd, uncertain_steps, settled_usd, spend_rows, trial_attempt_restored, trial_given_back, spend_usd: saved.read ? recordedJobCostUsd(saved.raw.run, saved.raw.cap, saved.raw.subscription) ?? undefined : undefined, id: job.id, status: effectiveStatus(job), error: job.error ?? null, empty_reason: currentEmptyReason, ...outcomeInputs(currentReport, currentSourceRuns, currentStatus) } as never)
  // Code-decided completion: how many candidates are resolved (dated, company confirmed, contact attached) and the specific reason for each that is not.
  const resolution = (run_report as { resolution?: { candidates: number; resolved: number; unresolved: number; by_reason: Record<string, number> } }[] | null)?.findLast(r => r.resolution)?.resolution ?? null
  // The fast first scan: verified leads so far, live per-source progress, "finding more" and the distinct stop reason; never an empty state. Only for a job started with mode=first5.
  const first5 = await readFirst5(db, tenantId, job.id, { status: effectiveStatus(job), progress, outcome })
  // Cost: what the user confirmed at the start, and only once the scan has ended, what was actually recorded beside it (reported tokens at the listed price; searches attempted). Absent for scans started before estimates existed.
  let cost: unknown = null
  try {
    const est = saved.estimate ? JSON.parse(saved.estimate) as Pick<RunEstimate, 'total' | 'rows' | 'payer' | 'cap' | 'trial_scan_cap_usd'> : null
    if (est) {
      // #1319: a free-trial run never shows an estimate above its per-scan cap; the line says the trial stops there. The cap
      // kept with the estimate, else (a job saved before it was kept) the one its trial reservation held, else the trial cap
      // configured now. When none can be found, the cost line is left out.
      const trial = est.payer === 'trial'
      let trialCap: number | null = null
      if (trial) {
        const held = trialScanCap({ payer: 'trial', trial_scan_cap_usd: est.trial_scan_cap_usd ?? null }) ?? await readTrialScanCap(db, tenantId, job.id)
        trialCap = typeof held === 'number' ? held : trialScanCap({ payer: 'trial', trial_scan_cap_usd: trialCaps()?.reserveUsd ?? null })
      }
      const capUnknown = trial && trialCap === null
      const ended = job.status === 'done' || job.status === 'failed'
      const compared = ended ? compareActual(est, { inputTokens: model_usage.input_tokens, outputTokens: model_usage.output_tokens, tokensComplete: model_usage.tokens_complete, model: model_usage.served_models?.[0] ?? model_usage.requested_models?.[0] ?? null, searches: source_stats && source_stats.length ? source_stats.reduce((a, r) => a + (Number((r as { searches_attempted?: unknown }).searches_attempted) || 0), 0) : null, reservedUsd: saved.reserved_usd, requests: model_usage.requests_recorded ?? null, requestsWithTokens: model_usage.requests_with_reported_tokens ?? null, capReservedUsd: saved.cap_reserved_usd, finalUsd: saved.read ? recordedJobCostUsd(saved.raw.run, saved.raw.cap, saved.raw.subscription) : null, finalHeldSteps: await readHeldPaidSteps(db, tenantId, job.id), servedModels: model_usage.served_models ?? null, refusedBeforeSending: await readRefusedModelCalls(db, tenantId, job.id) }, trialCap) : null
      const actual = compared
      // Cost per verification pass: the scan's own verified counter as denominator, model cost as
      // numerator - hygiene spend per pass, NOT cost per usable lead and never a qualified-lead
      // claim. Unknowns (running, unrecorded cost or count, zero passes) stay named, never 0/Infinity.
      // A trial run whose cap cannot be found gets no cost line at all, never the raw range.
      if (!capUnknown) cost = { estimate: { total: clampToCap(est.total, trialCap), payer: est.payer, cap: est.cap, rows: est.rows, trial_cap_line: trialCapLine(trialCap) }, actual, per_verification_pass: costPerVerificationPass({ verified: job.verified, model_usd: actual?.model_usd ?? null, scanEnded: ended }), model_scope: COST_PER_PASS_SCOPE }
    }
  } catch { cost = null }
  const provider_issues = await readProviderIssues(db, tenantId, job.id)
  // #1157 line 2: the newest recorded activity: a provider call sent or settled, or the current claim. A retry's fresh
  // claim is newer than the previous attempt's calls, so it never reads as quiet (1157-F1). null when neither exists.
  const lastCall = await readLastActivity(db, tenantId, job.id)
  const claim = job.claimed_at == null ? null : Number(job.claimed_at)
  const lastVals = [lastCall, claim].filter((v): v is number => v != null && Number.isFinite(v))
  const last_progress_at = lastVals.length ? Math.max(...lastVals) : null
  // #1157 line 2: what the page counts "Searching... N min" from while the scan runs: when the user started it (created_at),
  // set once and never renewed. Never claimed_at: that is the lease, renewed at every paid reserve and settle and every phase
  // boundary, so on a working scan it is always seconds old and the page read "0 min" for the whole run. null unless running.
  const running_since = job.status === 'running' && job.created_at != null && Number.isFinite(Number(job.created_at)) ? Number(job.created_at) : null
  // The recorded stop provenance for the failure copy (typed report only); null = no reason kept (legacy row), so a
  // legacy budget_stopped must render neutrally - never a claim that a specific limit refused.
  const stop_refusal_reason = (run_report as { stop?: { spend_refusal_reason?: string | null } | null }[] | null)?.at(-1)?.stop?.spend_refusal_reason ?? null
  // #1082: the platform's fair share of the operator search budget limited this run: say so instead of a normal-looking run
  const cap = (run_report as { capacity?: { searches?: number; fetches?: number } | null }[] | null)?.at(-1)?.capacity ?? null
  const capacity_note = cap && ((cap.searches ?? 0) > 0 || (cap.fetches ?? 0) > 0) ? 'Platform search capacity reached today: results are thinner.' : null
  // While the search runs: the companies it has found and is checking, so the screen is never blank before the first lead.
  // A store without the column (or a finished search) has none. The column is read for a finished search too, for its reading below.
  const progressRaw = (await db.get<{ live_progress: string | null }>('SELECT live_progress FROM scan_jobs WHERE id = ? AND user_id = ?', [job.id, tenantId]).catch(() => undefined))?.live_progress
  const live = effectiveStatus(job) === 'running' ? parseLiveProgress(progressRaw) : null
  // #2609: whether the planner read the request as asking for an open role, and the attempt whose plan read it, for the lead card
  // (why-now.ts plannerReadHiring); null when no plan gave a reading. Kept from the moment the search plans, however it ends.
  const stored = readStoredReading(progressRaw)
  const request_reading = stored ? { attempt: stored.attempt, hiring: stored.reading.hiring } : null
  return { ...(first5 ? { first5 } : {}), live, request_reading, cost, provider_issues, progress, outcome, resolution, stop_refusal_reason, capacity_note, last_progress_at, running_since, job_id: job.id, status: effectiveStatus(job), enrichment: { state: enrichState(job), started_at: job.enrich_started_at ?? null, finished_at: job.enrich_finished_at ?? null }, created_at: job.created_at, claimed_at: job.claimed_at, attempts: job.attempts, max_attempts: MAX_ATTEMPTS, lead_count: job.lead_count, quality: job.candidates === null ? null : { candidates: job.candidates, passed: job.verified, needs_review: job.needs_review, dropped: job.dropped, drop_reasons: job.drop_reasons ? JSON.parse(job.drop_reasons) : {} }, error: job.error === 'key_rejected' && (job as { funded_by?: string }).funded_by === 'trial' ? 'trial_key_invalid' : job.error, source_runs, source_stats, model_usage, run_report, pipeline_diagnostic, empty_reason, not_recorded: notRecorded, query: job.query, icp: shownIcp(job.icp), icp_source: job.icp_inferred === 1 ? 'inferred' : job.icp_inferred === 2 ? 'request_only' : job.icp_inferred === 3 || job.icp_inferred === 0 ? 'carried' : job.icp_inferred === 4 ? 'user' : null }

}
