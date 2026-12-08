// GetFoolish/dazl-qa#48: the correction for searches that were held as billed although the provider refused them.
//
// Before the fix, the discovery step ended every refused request 'accounting_uncertain' and left its reservation
// 'reserved' for good. This releases such a reservation by rule, in one transaction per search, and leaves a record. It
// is run by an operator (scripts/correct-refused-calls.mts); nothing in the app calls it.
//
// THE RULE. A search qualifies only when the stored rows show all of this:
//   1. the scan is 'failed' with error 'accounting_uncertain', on its first attempt (attempts = 1), and it ended within
//      MAX_SECONDS of being created. A search that ran takes about 30 s and a timeout up to 150 s; one that ended in the
//      same few seconds got an immediate answer;
//   2. it has exactly one spend row that carries money, and that row is the discovery search itself
//      (kind 'llm.anthropic.web_search'), attempt 1, still 'reserved', with no actual cost, created inside the scan's own
//      few seconds. Any settled cost, any 'kept' row or a second reserved row disqualifies it;
//   3. nothing came back: no saved lead and no recorded model call for the scan.
// AND the operator names the scan by id and states the evidence that the provider refused the request (for example
// "provider console: HTTP 400 credit balance too low at 18:35:37Z and 18:37:09Z, $0 usage"). The stored rows cannot
// prove a refusal on their own: the provider's status was not logged or stored before this change, and an immediate
// 5xx or an immediately dropped connection leaves exactly the same rows. The evidence is kept in the record.
//
// WHAT IT CHANGES, for a search that qualifies, in one transaction:
//   - the spend row: 'settled' at $0, with reason CORRECTION_REASON (the marker that it was corrected, and why);
//   - the scan: error 'provider_rejected' (what it was), both reservation columns 0. From these the free allowance, the
//     day's trial total and the free-search count all read $0 / not used (lib/billing/trial-budget.ts reservationCost,
//     releasedBeforeCost; lib/scan/trial.ts TRIAL_USED_SQL), and the pages show the refusal's own words;
//   - the account's day and month spend windows the reservation was booked in: lowered by the reserve, never below 0;
//   - the trial reservation: marked settled for the attempt if it was not.
// Idempotent: every statement is fenced on the state it expects, so a second run, or a run after a crash, finds nothing
// to change and reports the scan as already corrected. Both stores: it uses only the Db layer.
import type { Db, Tx, TxBody } from '../db/client.ts'
import { periodOf } from '../llm/spend-pool.ts'

export const MAX_SECONDS = 3
export const CORRECTION_REASON = 'corrected:provider_refused_before_running:dazl-qa-48'
const JOB_ID = /^[0-9a-f]{24}$/

type JobRow = { id: string; user_id: string; status: string; error: string | null; attempts: number | string; created_at: number | string | null; finished_at: number | string | null; spend_reserved_usd: number | string | null; spend_cap_reserved_usd: number | string | null }
type CallRow = { id: string; attempt: number | string; kind: string; reserve_usd: number | string; actual_usd: number | string | null; status: string; reason: string | null; created_at: number | string }

export interface CorrectionResult {
  job: string
  outcome: 'released' | 'would_release' | 'already_corrected' | 'not_eligible'
  // why not, in fixed words; empty when it qualifies
  failed: string[]
  // what the stored rows hold (amounts and states only: no request text, no email)
  recorded: { status: string; error: string | null; attempts: number; seconds: number | null; run_reserved_usd: number; cap_reserved_usd: number; spend_rows: { kind: string; status: string; reserve_usd: number; actual_usd: number | null; attempt: number }[]; leads: number; model_calls: number } | null
  released_usd: number
}

function* inspect(t: Tx, jobId: string): TxBody<{ result: CorrectionResult; job: JobRow | undefined; call: CallRow | undefined }> {
  const job = yield* t.get<JobRow>('SELECT id, user_id, status, error, attempts, created_at, finished_at, spend_reserved_usd, spend_cap_reserved_usd FROM scan_jobs WHERE id = ?', [jobId])
  const base: CorrectionResult = { job: jobId, outcome: 'not_eligible', failed: [], recorded: null, released_usd: 0 }
  if (!job) return { result: { ...base, failed: ['scan_not_found'] }, job, call: undefined }
  const calls = yield* t.all<CallRow>('SELECT id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at FROM scan_spend_calls WHERE scan_job_id = ? AND user_id = ? ORDER BY created_at, id', [jobId, job.user_id])
  const leads = Number((yield* t.get<{ n: number | string }>('SELECT count(*) AS n FROM leads WHERE scan_job_id = ?', [jobId]))?.n ?? 0)
  const modelCalls = Number((yield* t.get<{ n: number | string }>('SELECT count(*) AS n FROM scan_model_calls WHERE job_id = ?', [jobId]))?.n ?? 0)
  const created = job.created_at === null ? null : Number(job.created_at), finished = job.finished_at === null ? null : Number(job.finished_at)
  const seconds = created !== null && finished !== null ? finished - created : null
  const recorded = {
    status: job.status, error: job.error, attempts: Number(job.attempts), seconds, run_reserved_usd: Number(job.spend_reserved_usd ?? 0), cap_reserved_usd: Number(job.spend_cap_reserved_usd ?? 0),
    spend_rows: calls.map(c => ({ kind: c.kind, status: c.status, reserve_usd: Number(c.reserve_usd), actual_usd: c.actual_usd === null ? null : Number(c.actual_usd), attempt: Number(c.attempt) })), leads, model_calls: modelCalls,
  }
  if (calls.some(c => c.reason === CORRECTION_REASON)) return { result: { ...base, outcome: 'already_corrected', recorded }, job, call: undefined }
  const failed: string[] = []
  if (job.status !== 'failed' || job.error !== 'accounting_uncertain') failed.push('not_failed_accounting_uncertain')
  if (Number(job.attempts) !== 1) failed.push('not_first_attempt')
  if (seconds === null || seconds < 0 || seconds > MAX_SECONDS) failed.push('did_not_end_within_seconds')
  // rows that carry money: a refused reservation and a free ($0) step carry none
  const money = calls.filter(c => c.status !== 'refused' && (Number(c.reserve_usd) > 0 || Number(c.actual_usd ?? 0) > 0))
  const call = money.length === 1 ? money[0] : undefined
  if (money.length !== 1) failed.push('not_exactly_one_paid_step')
  else {
    if (call!.status !== 'reserved' || call!.actual_usd !== null) failed.push('paid_step_not_reserved_without_cost')
    if (call!.kind !== 'llm.anthropic.web_search') failed.push('paid_step_not_the_discovery_search')
    if (Number(call!.attempt) !== 1) failed.push('paid_step_not_first_attempt')
    if (created === null || finished === null || Number(call!.created_at) < created || Number(call!.created_at) > finished) failed.push('paid_step_outside_the_scan_seconds')
  }
  if (leads > 0) failed.push('has_saved_leads')
  if (modelCalls > 0) failed.push('has_recorded_model_calls')
  return { result: { ...base, failed, recorded, released_usd: failed.length === 0 ? Number(call!.reserve_usd) : 0 }, job, call: failed.length === 0 ? call : undefined }
}

// One scan. write false: reports what would happen and changes nothing.
export async function correctRefusedCall(db: Db, jobId: string, o: { write: boolean; now?: number }): Promise<CorrectionResult> {
  if (!JOB_ID.test(jobId)) return { job: jobId, outcome: 'not_eligible', failed: ['not_a_scan_id'], recorded: null, released_usd: 0 }
  const now = o.now ?? Math.floor(Date.now() / 1000)
  return db.tx(function* (t: Tx): TxBody<CorrectionResult> {
    const { result, job, call } = yield* inspect(t, jobId)
    if (result.outcome === 'already_corrected' || result.failed.length || !job || !call) return result
    if (!o.write) return { ...result, outcome: 'would_release' }
    const usd = Number(call.reserve_usd)
    // Each statement must change exactly its one row: anything else means the rows moved under us, and the whole correction rolls back.
    const one = (r: { changes: number }, what: string) => { if (r.changes !== 1) throw new Error(`correction refused: ${what} changed ${r.changes} rows`) }
    one(yield* t.run("UPDATE scan_spend_calls SET status = 'settled', actual_usd = 0, settled_at = ?, reason = ? WHERE id = ? AND user_id = ? AND scan_job_id = ? AND status = 'reserved' AND actual_usd IS NULL",
      [now, CORRECTION_REASON, call.id, job.user_id, jobId]), 'the spend row')
    one(yield* t.run("UPDATE scan_jobs SET error = 'provider_rejected', spend_reserved_usd = 0, spend_cap_reserved_usd = 0 WHERE id = ? AND user_id = ? AND status = 'failed' AND error = 'accounting_uncertain' AND attempts = 1",
      [jobId, job.user_id]), 'the scan')
    // The account's own windows of the day and month the reservation was booked in (a row that does not exist was never counted).
    for (const period of [periodOf('day', Number(call.created_at)), periodOf('month', Number(call.created_at))]) {
      yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = CASE WHEN reserved_usd - ? < 0 THEN 0 ELSE reserved_usd - ? END WHERE tenant_id = ? AND period = ?', [usd, usd, job.user_id, period])
    }
    yield* t.run("UPDATE trial_reservations SET settled_at = ?, settled_attempt = 1 WHERE job_id = ? AND tenant_id = ? AND kind = 'scan' AND (settled_at IS NULL OR settled_attempt IS NULL)", [now, jobId, job.user_id])
    return { ...result, outcome: 'released' }
  })
}

export interface CorrectionRecord { rule: string; evidence: string; write: boolean; at: number; results: CorrectionResult[] }
// The named scans, one transaction each. `evidence` is the operator's statement of how the provider's refusal is known;
// it is required to write and is kept in the record the script saves.
export async function correctRefusedCalls(db: Db, jobIds: string[], o: { write: boolean; evidence: string; now?: number }): Promise<CorrectionRecord> {
  const evidence = o.evidence.trim()
  if (o.write && evidence.length < 20) throw new Error('correction refused: state the evidence that the provider refused these requests (at least 20 characters)')
  const at = o.now ?? Math.floor(Date.now() / 1000)
  const results: CorrectionResult[] = []
  for (const id of [...new Set(jobIds)]) results.push(await correctRefusedCall(db, id, { write: o.write, now: at }))
  return { rule: `dazl-qa-48 v1: failed accounting_uncertain on attempt 1 within ${MAX_SECONDS}s; exactly one paid step, the discovery search, reserved with no cost; no leads, no model calls; operator evidence of the provider's refusal`, evidence, write: o.write, at, results }
}
