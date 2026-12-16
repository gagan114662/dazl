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
// AND, for EACH search, the operator states positive evidence of a refusal: the provider's HTTP status and error type, which
// must be one of the exact pairs that prove nothing ran (lib/llm/provider-refusal.ts isReleasingPair), and a short
// reference to where that was read (for example "provider console 2026-12-08 18:35Z: credit balance too low, usage 0").
// The stored rows never qualify a search on their own: the provider's status was not logged or stored before this
// change, and an immediate 5xx or an immediately dropped connection leaves exactly the same rows. Evidence naming a
// 5xx, a 429 or any pair off the list is refused, and evidence stated for one search does not cover another.
//
// THE ORDER (runCorrection), so that a failure at any step leaves either nothing changed or a complete record:
//   1. validate: the operator's name, the evidence of every run, and that the record file does not exist yet;
//   2. write the INTENT record (who, when, the rule, the evidence, what is stored now and what each search would become).
//      A record that cannot be written (a missing folder) stops here: the database is not opened for writing;
//   3. apply every qualifying search in ONE transaction. The same transaction appends one audit_events row per search
//      (lib/audit.ts: append-only): who (actor = the operator, kind 'support'), when, which rows (the scan and its spend
//      row), the evidence, and the values before and after. They commit together or not at all;
//   4. finalise the record: 'complete', 'nothing_changed' (a second run: it says so) or 'failed_nothing_changed'.
//      If only this last write fails, the database already holds the complete record (step 3) and the intent record
//      on disk names the same searches, evidence and before/after values.
//
// WHAT IT CHANGES, for a search that qualifies:
//   - the spend row: 'settled' at $0, with reason CORRECTION_REASON (the marker that it was corrected, and why);
//   - the scan: error 'provider_rejected' (what it was), both reservation columns 0. From these the free allowance, the
//     day's trial total and the free-search count all read $0 / not used (lib/billing/trial-budget.ts reservationCost,
//     releasedBeforeCost; lib/scan/trial.ts TRIAL_USED_SQL), and the pages show the refusal's own words;
//   - the account's day and month spend windows the reservation was booked in: lowered by the reserve, never below 0;
//   - the trial reservation: marked settled for the attempt if it was not;
//   - one audit_events row (action CORRECTION_ACTION).
// Idempotent: every statement is fenced on the state it expects, so a second run finds nothing to change, reports each
// search as already corrected and writes no audit row. Both stores: it uses only the Db layer.
import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { recordTx, redact } from '../audit.ts'
import type { Db, Tx, TxBody } from '../db/client.ts'
import { isReleasingPair } from '../llm/provider-refusal.ts'
import { periodOf } from '../llm/spend-pool.ts'

export const MAX_SECONDS = 3
export const CORRECTION_REASON = 'corrected:provider_refused_before_running:dazl-qa-48'
export const CORRECTION_ACTION = 'billing.refused_call_corrected'
const RULE = `dazl-qa-48 v2: failed accounting_uncertain on attempt 1 within ${MAX_SECONDS}s; exactly one paid step, the discovery search, reserved with no cost; no leads, no model calls; per-run operator evidence of a provider refusal on the allow-list`
const JOB_ID = /^[0-9a-f]{24}$/
const OPERATOR = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{1,79}$/

// What the operator states for one search: the provider's answer, and where it was read.
export interface RunEvidence { job: string; status: number; errorType: string; reference: string }
// "<scan id>=<status>,<error type>,<reference>" (the reference may contain commas)
export function parseRunEvidence(s: string): RunEvidence | null {
  const m = /^([^=]+)=(\d{3}),([a-z_]{1,40}),(.+)$/.exec(s.trim())
  return m ? { job: m[1].trim(), status: Number(m[2]), errorType: m[3], reference: m[4].trim() } : null
}
// A reference the audit row can hold as written: 20 to 120 characters, and not something the audit redaction drops.
const usableReference = (r: string) => r.length >= 20 && r.length <= 120 && redact({ evidence: r }).evidence === r

type JobRow = { id: string; user_id: string; status: string; error: string | null; attempts: number | string; created_at: number | string | null; finished_at: number | string | null; spend_reserved_usd: number | string | null; spend_cap_reserved_usd: number | string | null }
type CallRow = { id: string; attempt: number | string; kind: string; reserve_usd: number | string; actual_usd: number | string | null; status: string; reason: string | null; created_at: number | string }

export interface CorrectionResult {
  job: string
  outcome: 'released' | 'would_release' | 'already_corrected' | 'not_eligible'
  // why not, in fixed words; empty when it qualifies
  failed: string[]
  // the operator's evidence for this search, as stated
  evidence: { status: number; error_type: string; reference: string } | null
  // BEFORE: what the stored rows hold (amounts and states only: no request text, no email)
  recorded: { status: string; error: string | null; attempts: number; seconds: number | null; run_reserved_usd: number; cap_reserved_usd: number; spend_rows: { id: string; kind: string; status: string; reserve_usd: number; actual_usd: number | null; attempt: number }[]; leads: number; model_calls: number } | null
  // AFTER: what a released search holds; null when it does not qualify
  after: { error: 'provider_rejected'; run_reserved_usd: 0; cap_reserved_usd: 0; spend_row_status: 'settled'; actual_usd: 0 } | null
  released_usd: number
}
const AFTER = { error: 'provider_rejected', run_reserved_usd: 0, cap_reserved_usd: 0, spend_row_status: 'settled', actual_usd: 0 } as const

function* inspect(t: Tx, jobId: string, ev: RunEvidence | undefined): TxBody<{ result: CorrectionResult; job: JobRow | undefined; call: CallRow | undefined }> {
  const base: CorrectionResult = { job: jobId, outcome: 'not_eligible', failed: [], evidence: ev ? { status: ev.status, error_type: ev.errorType, reference: ev.reference } : null, recorded: null, after: null, released_usd: 0 }
  if (!JOB_ID.test(jobId)) return { result: { ...base, failed: ['not_a_scan_id'] }, job: undefined, call: undefined }
  const job = yield* t.get<JobRow>('SELECT id, user_id, status, error, attempts, created_at, finished_at, spend_reserved_usd, spend_cap_reserved_usd FROM scan_jobs WHERE id = ?', [jobId])
  if (!job) return { result: { ...base, failed: ['scan_not_found'] }, job, call: undefined }
  const calls = yield* t.all<CallRow>('SELECT id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at FROM scan_spend_calls WHERE scan_job_id = ? AND user_id = ? ORDER BY created_at, id', [jobId, job.user_id])
  const leads = Number((yield* t.get<{ n: number | string }>('SELECT count(*) AS n FROM leads WHERE scan_job_id = ?', [jobId]))?.n ?? 0)
  const modelCalls = Number((yield* t.get<{ n: number | string }>('SELECT count(*) AS n FROM scan_model_calls WHERE job_id = ?', [jobId]))?.n ?? 0)
  const created = job.created_at === null ? null : Number(job.created_at), finished = job.finished_at === null ? null : Number(job.finished_at)
  const seconds = created !== null && finished !== null ? finished - created : null
  const recorded = {
    status: job.status, error: job.error, attempts: Number(job.attempts), seconds, run_reserved_usd: Number(job.spend_reserved_usd ?? 0), cap_reserved_usd: Number(job.spend_cap_reserved_usd ?? 0),
    spend_rows: calls.map(c => ({ id: c.id, kind: c.kind, status: c.status, reserve_usd: Number(c.reserve_usd), actual_usd: c.actual_usd === null ? null : Number(c.actual_usd), attempt: Number(c.attempt) })), leads, model_calls: modelCalls,
  }
  if (calls.some(c => c.reason === CORRECTION_REASON)) return { result: { ...base, outcome: 'already_corrected', recorded }, job, call: undefined }
  const failed: string[] = []
  // positive evidence first: without it the rows are never enough
  if (!ev) failed.push('no_refusal_evidence_for_this_run')
  else if (!isReleasingPair(ev.status, ev.errorType)) failed.push('evidence_is_not_a_proven_refusal')
  else if (!usableReference(ev.reference)) failed.push('evidence_reference_not_usable')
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
  const ok = failed.length === 0
  return { result: { ...base, failed, recorded, after: ok ? AFTER : null, released_usd: ok ? Number(call!.reserve_usd) : 0 }, job, call: ok ? call : undefined }
}

// Every named search in ONE transaction, with its audit row. write false: reports what would happen and changes nothing.
// `jobs` names searches to report on that carry no evidence (they never qualify).
export async function correctRefusedCalls(db: Db, runs: RunEvidence[], o: { write: boolean; operator?: string; now?: number; jobs?: string[] }): Promise<{ results: CorrectionResult[] }> {
  const operator = (o.operator ?? '').trim()
  if (o.write && !OPERATOR.test(operator)) throw new Error('correction refused: name who is making it with --operator (2 to 80 letters, digits, spaces or . _ @ -)')
  const now = o.now ?? Math.floor(Date.now() / 1000)
  const ids = [...new Set([...runs.map(r => r.job), ...(o.jobs ?? [])])]
  // two statements of evidence for one search: neither is used
  const evidenceOf = (id: string) => { const mine = runs.filter(r => r.job === id); return mine.length === 1 ? mine[0] : undefined }
  return db.tx(function* (t: Tx): TxBody<{ results: CorrectionResult[] }> {
    const results: CorrectionResult[] = []
    for (const jobId of ids) {
      const ev = evidenceOf(jobId)
      const { result, job, call } = yield* inspect(t, jobId, ev)
      if (result.outcome === 'already_corrected' || result.failed.length || !job || !call || !ev) { results.push(result); continue }
      if (!o.write) { results.push({ ...result, outcome: 'would_release' }); continue }
      const usd = Number(call.reserve_usd)
      // Each statement must change exactly its one row: anything else means the rows moved under us, and the whole correction rolls back.
      const one = (r: { changes: number }, what: string) => { if (r.changes !== 1) throw new Error(`correction refused: ${what} changed ${r.changes} rows`) }
      one(yield* t.run("UPDATE scan_spend_calls SET status = 'settled', actual_usd = 0, settled_at = ?, reason = ? WHERE id = ? AND user_id = ? AND scan_job_id = ? AND status = 'reserved' AND actual_usd IS NULL",
        [now, CORRECTION_REASON, call.id, job.user_id, jobId]), 'the spend row')
      one(yield* t.run("UPDATE scan_jobs SET error = 'provider_rejected', spend_reserved_usd = 0, spend_cap_reserved_usd = 0 WHERE id = ? AND user_id = ? AND status = 'failed' AND error = 'accounting_uncertain' AND attempts = 1",
        [jobId, job.user_id]), 'the scan')
      // The account's own windows of the day and month the reservation was booked in (a row that does not exist was never counted).
      const day = periodOf('day', Number(call.created_at)), month = periodOf('month', Number(call.created_at))
      for (const period of [day, month]) {
        yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = CASE WHEN reserved_usd - ? < 0 THEN 0 ELSE reserved_usd - ? END WHERE tenant_id = ? AND period = ?', [usd, usd, job.user_id, period])
      }
      const trial = yield* t.run("UPDATE trial_reservations SET settled_at = ?, settled_attempt = 1 WHERE job_id = ? AND tenant_id = ? AND kind = 'scan' AND (settled_at IS NULL OR settled_attempt IS NULL)", [now, jobId, job.user_id])
      // The audit row, in this transaction: who, when, which rows, the evidence, before and after.
      yield* recordTx(t, {
        tenantId: job.user_id, actorId: operator, actorKind: 'support', action: CORRECTION_ACTION, resourceType: 'scan', resourceId: jobId, correlationId: 'dazl-qa-48',
        summary: {
          rule: 'dazl-qa-48 v2', evidence: ev.reference, provider_status: ev.status, provider_error_type: ev.errorType, spend_row: call.id,
          before_error: job.error, after_error: AFTER.error, before_row_status: call.status, after_row_status: AFTER.spend_row_status,
          before_run_reserved_usd: Number(job.spend_reserved_usd ?? 0), after_run_reserved_usd: 0, before_cap_reserved_usd: Number(job.spend_cap_reserved_usd ?? 0), after_cap_reserved_usd: 0,
          released_usd: usd, day_window: day, month_window: month, trial_reservation_settled_now: trial.changes > 0,
        },
      }, now)
      results.push({ ...result, outcome: 'released' })
    }
    return { results }
  })
}

export interface CorrectionRecord {
  state: 'dry_run' | 'intent' | 'complete' | 'nothing_changed' | 'failed_nothing_changed'
  rule: string; operator: string | null; write: boolean; at: number; audit_action: string
  runs: RunEvidence[]; results: CorrectionResult[]; error?: string
}
// The operator's entry point: validate, write the intent record, apply in one transaction with the audit rows, finalise the record.
export async function runCorrection(db: Db, o: { runs: RunEvidence[]; write: boolean; operator?: string; record?: string; now?: number; jobs?: string[] }): Promise<CorrectionRecord> {
  const at = o.now ?? Math.floor(Date.now() / 1000), operator = (o.operator ?? '').trim()
  const base = { rule: RULE, operator: operator || null, write: o.write, at, audit_action: CORRECTION_ACTION, runs: o.runs }
  if (!o.write) return { ...base, state: 'dry_run', results: (await correctRefusedCalls(db, o.runs, { write: false, now: at, jobs: o.jobs })).results }
  // 1. validate, before anything is written anywhere
  if (!OPERATOR.test(operator)) throw new Error('correction refused: name who is making it with --operator (2 to 80 letters, digits, spaces or . _ @ -)')
  if (!o.record) throw new Error('correction refused: --record <a file that does not exist yet> is required; the record is saved there before anything changes')
  if (existsSync(o.record) || existsSync(`${o.record}.tmp`)) throw new Error(`correction refused: the record file ${o.record} already exists; a record is never overwritten`)
  const file = o.record
  const save = (r: CorrectionRecord, first: boolean) => {
    const text = JSON.stringify(r, null, 2) + '\n'
    if (first) { writeFileSync(file, text, { flag: 'wx', mode: 0o600 }); return }
    writeFileSync(`${file}.tmp`, text, { flag: 'wx', mode: 0o600 }); renameSync(`${file}.tmp`, file) // replaced whole, never half-written
  }
  // 2. the intent record: what is stored now and what each search would become
  const plan = (await correctRefusedCalls(db, o.runs, { write: false, now: at, jobs: o.jobs })).results
  try { save({ ...base, state: 'intent', results: plan }, true) }
  catch (e) { throw new Error(`correction refused: the record could not be saved (${e instanceof Error ? e.message : 'unknown'}); nothing was changed`) }
  // 3. apply: one transaction, audit rows included
  let results: CorrectionResult[]
  try { results = (await correctRefusedCalls(db, o.runs, { write: true, operator, now: at, jobs: o.jobs })).results }
  catch (e) {
    const error = e instanceof Error ? e.message : 'failed'
    try { save({ ...base, state: 'failed_nothing_changed', results: plan, error }, false) } catch { /* the intent record stays; the database is unchanged */ }
    throw e
  }
  // 4. finalise
  const done: CorrectionRecord = { ...base, state: results.some(r => r.outcome === 'released') ? 'complete' : 'nothing_changed', results }
  try { save(done, false) }
  catch (e) { throw new Error(`the correction was applied and its audit rows are in the database (action ${CORRECTION_ACTION}), but the record file could not be finalised (${e instanceof Error ? e.message : 'unknown'}): ${file} still holds the intent record`) }
  return done
}
