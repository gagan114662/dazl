// Enrichment stage: after the verified/review rows are written (the job row is 'done' so the leads exist), dazl still runs the contact
// crawl, intent signals, people search and the buyer-fit gate. Until they finish, clients must not be told the scan is done: the status
// route and history report 'enriching' (see effectiveStatus). The stored status never changes, so retries, slots and queue completion
// are untouched; only these two timestamps record the stage.
import type Database from 'better-sqlite3'
import type { Db, Tx, TxBody } from '../db/client.ts'
import { attemptFence, OWNED_COMPLETED_ATTEMPT, type ScanAttempt } from './lifecycle-sql.ts'

// A crashed process cannot clear the flag. After this long without an end mark the stage is reported as interrupted (not enriching),
// so the page never waits forever. Well above the post-finish budget (90 s default) plus people search and buyer-fit.
export const ENRICH_STALE_S = 10 * 60

// Inline proof/contact work runs before persistence; attach its actual times only
// after this attempt successfully finishes. This does not confirm any lead.
export function* recordInlineVerificationStep(t: Tx, job: string, tenant: string, attempt: number, start: number, end: number): TxBody<number> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 || end < start) return 0
  return (yield* t.run("UPDATE scan_jobs SET enrich_started_at = ?, enrich_finished_at = ? WHERE id = ? AND user_id = ? AND status = 'done' AND attempts = ? AND enrich_started_at IS NULL", [start, end, job, tenant, attempt])).changes
}

export interface EnrichFields { status: string; enrich_started_at?: number | null; enrich_finished_at?: number | null }
export type EnrichState = 'none' | 'running' | 'finished' | 'interrupted'

export function enrichState(job: EnrichFields, nowS = Math.floor(Date.now() / 1000)): EnrichState {
  if (job.status !== 'done' || !job.enrich_started_at) return 'none'
  if (job.enrich_finished_at) return 'finished'
  return nowS - job.enrich_started_at > ENRICH_STALE_S ? 'interrupted' : 'running'
}
// What to show a person: 'enriching' while the stage runs, otherwise the stored status.
export const effectiveStatus = (job: EnrichFields, nowS?: number): string => enrichState(job, nowS) === 'running' ? 'enriching' : job.status

// Inside discovery's publication transaction, a missing marker would let
// readers see a completed search before the website pass has even started.
export function* beginDiscoveryEnrichmentStep(t: Tx, jobId: string, tenant: string, attempt: number, now: number): TxBody<void> {
  const result = yield* t.run(`UPDATE scan_jobs SET enrich_started_at = ?, enrich_finished_at = NULL
    WHERE id = ? AND user_id = ? AND status = 'done' AND attempts = ?`, [now, jobId, tenant, attempt])
  if (result.changes !== 1) throw new Error('discovery_enrichment_not_started')
}

// Both writes are conditional on this attempt still owning a finished row, like every other post-finish effect.
export function beginEnrichment(db: Database.Database, jobId: string, attempt: number): void {
  try { db.prepare("UPDATE scan_jobs SET enrich_started_at = CAST(strftime('%s','now') AS INTEGER), enrich_finished_at = NULL WHERE id = ? AND status = 'done' AND attempts = ?").run(jobId, attempt) } catch { /* older schema: the stage is simply not reported */ }
}
export function endEnrichment(db: Database.Database, jobId: string, attempt: number): void {
  try { db.prepare("UPDATE scan_jobs SET enrich_finished_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = ? AND status = 'done' AND attempts = ? AND enrich_started_at IS NOT NULL AND enrich_finished_at IS NULL").run(jobId, attempt) } catch { /* see above */ }
}

export async function finishDiscoveryEnrichment(db: Db, job: ScanAttempt, now = Math.floor(Date.now() / 1000)): Promise<void> {
  await db.run(`UPDATE scan_jobs SET enrich_finished_at = ? WHERE ${OWNED_COMPLETED_ATTEMPT}
    AND enrich_started_at IS NOT NULL AND enrich_finished_at IS NULL`, [now, ...attemptFence(job)])
}
