// A trial scan finalized by a stale-job reaper (its worker died: failed accounting_uncertain / timeout, lib/scan/store*.ts, lib/queue/scan-claimer.ts,
// lib/scan/queue-runner.ts, lib/db/leads-read-pg.ts) never reaches the runner's last step, so its reservation was never settled: it kept a free scan
// forever and counted its full reserve toward every later day. This settles such reservations at the job's final attempt, keeping the scan's RECORDED
// spend (settled rows cost the job's one recorded cost, lib/scan/job-cost.ts via trial-budget.ts reservationCost; never less than recorded). Idempotent, portable SQL (epoch seconds are parameters). The synchronous-SQLite and raw-Postgres reapers run SETTLE_REAPED_TRIAL_SQL themselves (this module stays on the Db layer).
// Only scan reservations of jobs that are already terminal failures; a running, queued or done scan is untouched.
// A retry can inherit an older settlement, which does not settle the attempt the reaper just ended.
export const SETTLE_REAPED_TRIAL_SQL = `UPDATE trial_reservations
  SET settled_at = ?, settled_attempt = (SELECT j.attempts FROM scan_jobs j WHERE j.id = trial_reservations.job_id)
  WHERE kind = 'scan' AND EXISTS (
    SELECT 1 FROM scan_jobs j WHERE j.id = trial_reservations.job_id AND j.user_id = trial_reservations.tenant_id
      AND j.status = 'failed' AND j.error IN ('accounting_uncertain', 'timeout')
      AND (trial_reservations.settled_attempt IS NULL OR trial_reservations.settled_attempt < j.attempts
        OR (trial_reservations.settled_attempt = j.attempts AND trial_reservations.settled_at IS NULL))
  )`
// #1727/#1862: a scan that failed as accounting_uncertain with NO spend rows at all never started a paid step, so
// what its job row holds in the two reservation columns is the reserve alone, never recorded spend. The release
// is not limited to trial-funded scans: with no spend rows, nothing was spent whatever funded the scan, so a
// user-funded job that failed the same way is cleared too. Clearing it
// (same terminal jobs the settle above covers) makes the settled reservation count as what the scan recorded -
// $0 - in the trial ledger (reservationCost reads those columns), so the scan leaves the account, daily and
// per-account trial totals entirely, and the jobs read stops quoting the reserve as its cost. A job with any
// spend row is untouched: its recorded spend stays.
export const RELEASE_CREATION_RESERVE_SQL = `UPDATE scan_jobs SET spend_reserved_usd = 0, spend_cap_reserved_usd = 0
  WHERE status = 'failed' AND error = 'accounting_uncertain'
    AND NOT EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id)
    AND (COALESCE(spend_reserved_usd, 0) > 0 OR COALESCE(spend_cap_reserved_usd, 0) > 0)`
type AsyncDb = { run(sql: string, p?: unknown[]): Promise<unknown> }
const nowS = () => Math.floor(Date.now() / 1000)
// #1932, narrowed by GetFoolish/dazl-qa#48: a scan that failed as provider_rejected had a paid call answered with a 4xx.
// Whether that call is released is decided ONCE, where the answer is read (lib/llm/provider-refusal.ts, the allow-list
// of exact status and error type pairs): a refusal on the list settles its row at $0 ('settled'), any other 4xx keeps
// its worst case ('kept') because it may have been billed. This statement follows that decision and adds none of its
// own: it clears the job's reservation columns only when no row carries money, so the settled reservation counts $0
// in the trial ledger and the attempt is given back (trial-budget.ts releasedBeforeCost / trial.ts TRIAL_USED_SQL).
// A row blocks the release if it carries money: a 'settled' row with an actual cost above $0, a still-'reserved' row
// priced above $0 (its outcome never settled), or ANY money-carrying 'kept' row. Before #48 one kept row was taken to
// be the refusal itself and released on read; that released a bare 4xx with no proof, against docs/spend-safety.md
// ("The call stays counted"). A settled $0 step recorded nothing and never blocks.
export const RELEASE_REFUSAL_RESERVE_SQL = `UPDATE scan_jobs SET spend_reserved_usd = 0, spend_cap_reserved_usd = 0
  WHERE status = 'failed' AND error = 'provider_rejected'
    AND NOT EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id AND ((c.status = 'settled' AND COALESCE(c.actual_usd, 0) > 0) OR (c.status = 'reserved' AND COALESCE(c.reserve_usd, 0) > 0)))
    AND (SELECT COUNT(*) FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id AND c.status = 'kept' AND COALESCE(c.reserve_usd, 0) > 0) = 0
    AND (COALESCE(spend_reserved_usd, 0) > 0 OR COALESCE(spend_cap_reserved_usd, 0) > 0)`
export async function settleReapedTrial(db: AsyncDb, now = nowS()): Promise<void> { try { await db.run(SETTLE_REAPED_TRIAL_SQL, [now]); await db.run(RELEASE_CREATION_RESERVE_SQL); await db.run(RELEASE_REFUSAL_RESERVE_SQL) } catch { /* Trial settlement is best-effort after the terminal job update. */ } }
// Z2 (#1921): the same settle and releases, scoped to one job. A scan that died before the runner's finalizer
// (failed at creation, refused, or reaped after its worker died) can sit terminal with its trial reservation
// unsettled: the outcome copy would promise the free search back while the trial counter and the allowance
// still count it. The status read paths (status-read-service.ts, history-jobs.ts) settle the job they are
// about to describe, so the copy, the counter and the allowance all read the same settled state. Each
// statement keeps its own gates (terminal failure, the matching error, no recorded spend), so a job that
// does not qualify is untouched, and every statement is idempotent.
export const SETTLE_REAPED_TRIAL_FOR_JOB_SQL = `UPDATE trial_reservations
  SET settled_at = ?, settled_attempt = (SELECT j.attempts FROM scan_jobs j WHERE j.id = trial_reservations.job_id)
  WHERE kind = 'scan' AND EXISTS (
    SELECT 1 FROM scan_jobs j WHERE j.id = trial_reservations.job_id AND j.user_id = trial_reservations.tenant_id
      AND j.status = 'failed' AND j.error IN ('accounting_uncertain', 'timeout')
      AND (trial_reservations.settled_attempt IS NULL OR trial_reservations.settled_attempt < j.attempts
        OR (trial_reservations.settled_attempt = j.attempts AND trial_reservations.settled_at IS NULL))
  ) AND trial_reservations.job_id = ?`
export const RELEASE_CREATION_RESERVE_FOR_JOB_SQL = `UPDATE scan_jobs SET spend_reserved_usd = 0, spend_cap_reserved_usd = 0
  WHERE status = 'failed' AND error = 'accounting_uncertain'
    AND NOT EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id)
    AND (COALESCE(spend_reserved_usd, 0) > 0 OR COALESCE(spend_cap_reserved_usd, 0) > 0)
    AND scan_jobs.id = ?`
export const RELEASE_REFUSAL_RESERVE_FOR_JOB_SQL = `UPDATE scan_jobs SET spend_reserved_usd = 0, spend_cap_reserved_usd = 0
  WHERE status = 'failed' AND error = 'provider_rejected'
    AND NOT EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id AND ((c.status = 'settled' AND COALESCE(c.actual_usd, 0) > 0) OR (c.status = 'reserved' AND COALESCE(c.reserve_usd, 0) > 0)))
    AND (SELECT COUNT(*) FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id AND c.status = 'kept' AND COALESCE(c.reserve_usd, 0) > 0) = 0
    AND (COALESCE(spend_reserved_usd, 0) > 0 OR COALESCE(spend_cap_reserved_usd, 0) > 0)
    AND scan_jobs.id = ?`
export async function settleReapedTrialForJob(db: AsyncDb, jobId: string, now = nowS()): Promise<void> { try { await db.run(SETTLE_REAPED_TRIAL_FOR_JOB_SQL, [now, jobId]); await db.run(RELEASE_CREATION_RESERVE_FOR_JOB_SQL, [jobId]); await db.run(RELEASE_REFUSAL_RESERVE_FOR_JOB_SQL, [jobId]) } catch { /* Settlement is best-effort and does not block reading the terminal job. */ } }
