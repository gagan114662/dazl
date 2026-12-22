import type { Db, Tx, TxBody } from '../db/client.ts'
import { SETTLE_FREE_ORPHANS_STALE_SQL, STALE_SCANS_SQL } from './free-orphans.ts'

export const CLAIMED_JOB_COLUMNS = 'id, user_id, business_name, industry, location, attempts, query, icp, sources, funded_by, watch_id, csv_domain, run_budget, spend_reserved_usd'
export const OWNED_ATTEMPT = "id = ? AND user_id = ? AND status = 'running' AND attempts = ?"
export const RENEW_OWNED_ATTEMPT = `UPDATE scan_jobs SET claimed_at = ? WHERE ${OWNED_ATTEMPT}`

// A reservation from any attempt may have been billed. Do not claim or retry the job by only checking the latest attempt.
export const RESERVED_SCAN_CALL = "EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id AND c.status = 'reserved')"
export const CLAIMABLE_SCAN = `status = 'pending' AND NOT ${RESERVED_SCAN_CALL}`
export const PARK_RESERVED_SCANS = `UPDATE scan_jobs SET status = 'running', claimed_at = 0 WHERE status = 'pending' AND ${RESERVED_SCAN_CALL}`

export const REAP_STALE_SCANS = `UPDATE scan_jobs
  SET status = CASE WHEN ${RESERVED_SCAN_CALL} OR attempts >= ? THEN 'failed' ELSE 'pending' END,
      error = CASE WHEN ${RESERVED_SCAN_CALL} THEN 'accounting_uncertain' WHEN attempts >= ? THEN 'timeout' ELSE error END,
      finished_at = CASE WHEN ${RESERVED_SCAN_CALL} OR attempts >= ? THEN ? ELSE finished_at END,
      claimed_at = NULL
  WHERE status = 'running' AND claimed_at < ?
  RETURNING id, attempts, status, error`

export type ReapedScan = { id: string; attempts: number | string; status: string; error: string | null }

export const FINALIZE_OWNED_SCAN = `UPDATE scan_jobs
  SET status = ?, error = ?, claimed_at = NULL, candidates = ?, verified = ?, needs_review = ?, dropped = ?, drop_reasons = ?, finished_at = ?
  WHERE ${OWNED_ATTEMPT}`

export type ScanAttempt = { id: string; user_id: string; attempts: number }
export const attemptFence = (job: ScanAttempt) => [job.id, job.user_id, job.attempts]

export async function renewOwnedAttempt(db: Db, job: ScanAttempt, now: number): Promise<boolean> {
  return (await db.run(RENEW_OWNED_ATTEMPT, [now, ...attemptFence(job)])).changes === 1
}

export function* claimSelectedScanStep(t: Tx, id: string, tenantId: string, now: number): TxBody<boolean> {
  const r = yield* t.run(`UPDATE scan_jobs SET status = 'running', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND user_id = ? AND ${CLAIMABLE_SCAN}`,
    [now, id, tenantId])
  return r.changes === 1
}

export function bindPendingScan<J extends ScanAttempt>(db: Db, id: string, tenantId: string, role: { live: boolean; build: string | null }, now: number) {
  return db.get<J>(`UPDATE scan_jobs SET status = 'running', attempts = attempts + 1, claimed_at = ?, ran_on = ?
    WHERE id = ? AND user_id = ? AND (run_on = ? OR (? = 1 AND run_on IS NULL)) AND ${CLAIMABLE_SCAN}
    RETURNING ${CLAIMED_JOB_COLUMNS}`, [now, role.build, id, tenantId, role.build, role.live ? 1 : 0])
}

export function* ownAttemptStep(t: Tx, job: ScanAttempt): TxBody<boolean> {
  const fence = attemptFence(job)
  const row = t.kind === 'pg'
    ? yield* t.get(`SELECT 1 FROM scan_jobs WHERE ${OWNED_ATTEMPT} FOR UPDATE`, fence)
    : yield* t.get(`SELECT 1 FROM scan_jobs WHERE ${OWNED_ATTEMPT}`, fence)
  return row !== undefined
}

export const OWNED_COMPLETED_ATTEMPT = "id = ? AND user_id = ? AND attempts = ? AND status = 'done' AND (error IS NULL OR error <> 'stopped_early')"

export async function ownCompletedAttempt(db: Db, job: ScanAttempt): Promise<boolean> {
  return !!await db.get(`SELECT 1 FROM scan_jobs WHERE ${OWNED_COMPLETED_ATTEMPT}`, attemptFence(job))
}

export function* ownCompletedAttemptStep(t: Tx, job: ScanAttempt): TxBody<boolean> {
  const lock = t.kind === 'pg' ? ' FOR SHARE' : ''
  return !!(yield* t.get(`SELECT 1 FROM scan_jobs WHERE ${OWNED_COMPLETED_ATTEMPT}${lock}`, attemptFence(job)))
}

// Diagnostics can finish after the job is terminal, but never after a different attempt owns it.
export function* ownStoredAttemptStep(t: Tx, job: ScanAttempt): TxBody<boolean> {
  const lock = t.kind === 'pg' ? ' FOR SHARE' : ''
  return (yield* t.get(`SELECT 1 FROM scan_jobs WHERE id = ? AND user_id = ? AND attempts = ?${lock}`, attemptFence(job))) !== undefined
}

type FinalScan = {
  status: 'pending' | 'done' | 'failed'
  error: string | null
  candidates: number | null
  verified: number | null
  needsReview: number | null
  dropped: Record<string, number> | null
}
export function* finalizeScanStep(t: Tx, job: ScanAttempt, result: FinalScan, now: number): TxBody<void> {
  const { status, error, candidates, verified, needsReview, dropped } = result
  const r = yield* t.run(FINALIZE_OWNED_SCAN, [status, error, candidates, verified, needsReview,
    dropped ? Object.values(dropped).reduce((a, b) => a + b, 0) : null, dropped ? JSON.stringify(dropped) : null,
    status === 'pending' ? null : now, ...attemptFence(job)])
  if (r.changes !== 1) throw new Error('scan attempt changed in its completion transaction')
}

export function* handBackScanStep(t: Tx, job: ScanAttempt, maxAttempts: number, pinned: boolean, now: number): TxBody<{ requeued: boolean; endedAs: string | null }> {
  if (!pinned) {
    const r = yield* t.run(`UPDATE scan_jobs SET status = 'pending', claimed_at = NULL
      WHERE ${OWNED_ATTEMPT} AND attempts < ? AND NOT ${RESERVED_SCAN_CALL}`, [...attemptFence(job), maxAttempts])
    if (r.changes === 1) return { requeued: true, endedAs: null }
  }
  const ended = yield* t.get<{ error: string }>(`UPDATE scan_jobs SET status = 'failed',
      error = CASE WHEN ${RESERVED_SCAN_CALL} THEN 'accounting_uncertain' ELSE 'timeout' END,
      finished_at = ?, claimed_at = NULL
    WHERE ${OWNED_ATTEMPT} AND (attempts >= ? OR ? = 1 OR ${RESERVED_SCAN_CALL}) RETURNING error`,
    [now, ...attemptFence(job), maxAttempts, pinned ? 1 : 0])
  return { requeued: false, endedAs: ended?.error ?? null }
}

// A pending scan with a leftover reservation takes the legal transition through running without acquiring an attempt.
export function* parkPendingReservedStep(t: Tx): TxBody<void> {
  yield* t.run(PARK_RESERVED_SCANS)
}

type StaleScan = { id: string; user_id: string }
const freeCallArgs = (j: StaleScan, now: number, cutoff: number) => [now, j.user_id, j.id, j.id, j.user_id, cutoff]
const reapArgs = (maxAttempts: number, now: number, cutoff: number) => [maxAttempts, maxAttempts, maxAttempts, now, cutoff]

export function* reapExpiredStep(t: Tx, maxAttempts: number, now: number, cutoff: number): TxBody<ReapedScan[]> {
  for (const j of yield* t.all<StaleScan>(STALE_SCANS_SQL, [cutoff])) {
    yield* t.run(SETTLE_FREE_ORPHANS_STALE_SQL, freeCallArgs(j, now, cutoff))
  }
  return yield* t.all<ReapedScan>(REAP_STALE_SCANS, reapArgs(maxAttempts, now, cutoff))
}

export async function reapExpiredScans(db: Db, maxAttempts: number, now: number, cutoff: number): Promise<ReapedScan[]> {
  // Reapers run on every instance. Release each spend row before taking scan locks across workspaces.
  for (const j of await db.all<StaleScan>(STALE_SCANS_SQL, [cutoff])) {
    await db.run(SETTLE_FREE_ORPHANS_STALE_SQL, freeCallArgs(j, now, cutoff))
  }
  return db.all<ReapedScan>(REAP_STALE_SCANS, reapArgs(maxAttempts, now, cutoff))
}
