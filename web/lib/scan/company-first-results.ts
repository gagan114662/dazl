import type Database from 'better-sqlite3'
import type { Db } from '../db/client.ts'
import type { CompanyFirstPublishedDisplayRow } from '../people/company-first-published-display.ts'
import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
import { enrichmentsForLeads } from '../connectors/store.ts'
import { currentnessHeld } from '../outreach/currentness.ts'
import { leadHoldReason, timingOptsFor } from '../outreach/lead-hold.ts'
import { verifiedCompanyFirstDisplay } from './actionable.ts'
import { listLeads } from './store.ts'

export type CompanyFirstResultCounts = Readonly<{
  candidates: number | null
  ready: number
  reviewable: number
  held: number
  dropped: number | null
}>
export type CompanyFirstVisibility = Readonly<{
  // true only when visibility was computed: the job was done with its enrichment finished, and the re-read after the computation saw the
  // same attempt, status, end mark, budget and row count. A caller that needs "the final checks ran" reads THIS, never a separate read of the
  // job, so the two can never describe different enrichment attempts (#1062, Qodo on #1466).
  final: boolean
  visibleIds: ReadonlySet<string>
}>
export type CompanyFirstResults = CompanyFirstVisibility & Readonly<{
  counts: CompanyFirstResultCounts
  readyIds: ReadonlySet<string>
  displayProof: Readonly<Record<string, CompanyFirstPublishedDisplayRow>>
}>

type ResultJob = { id: string; query: string | null; icp: string | null; run_budget: string | null; status: string; attempts: number; enrich_finished_at: number | null;
  candidates: number | null; dropped: number | null; stored: number }
type ResultLead = Record<string, unknown> & { id: string }
type Projection = CompanyFirstVisibility & { job: ResultJob; readyCandidates: ResultLead[]; displayProof: CompanyFirstResults['displayProof'] }

export const companyFirstResults = (db: Db, tenantId: string, jobId: string, now = new Date()): Promise<CompanyFirstResults | null> =>
  db.companyFirstResults?.(tenantId, jobId, now) ?? Promise.resolve(null)

export const companyFirstVisibility = (db: Db, tenantId: string, jobId: string, now: Date): Promise<CompanyFirstVisibility | null> =>
  db.companyFirstVisibility?.(tenantId, jobId, now) ?? Promise.resolve(null)

// Both SQLite projections share these final-check and display-proof gates. A
// lead shown on display proof alone is not a candidate for the Ready count.
async function readProjection<T>(raw: Database.Database, db: Db, tenantId: string, jobId: string, now: Date, project: (projection: Projection) => T): Promise<T | null> {
  const read = () => db.get<ResultJob>(`SELECT id,query,icp,run_budget,status,attempts,enrich_finished_at,candidates,dropped,
    (SELECT count(*) FROM leads l WHERE l.scan_job_id=j.id) AS stored
    FROM scan_jobs j WHERE id=? AND user_id=?`, [jobId, tenantId])
  const job = await read()
  if (!job || !hasCompanyFirstBudget(job.run_budget)) return null
  const visibleIds = new Set<string>(), readyCandidates: ResultLead[] = []
  let displayProof: Readonly<Record<string, CompanyFirstPublishedDisplayRow>> = {}
  const final = job.status === 'done' && job.enrich_finished_at != null
  if (final) {
    const rows = listLeads(raw, tenantId, jobId, 200, false) as ResultLead[]
    displayProof = await verifiedCompanyFirstDisplay(raw, tenantId, jobId, rows.map(l => l.id), now)
    // Do not combine proof from a different attempt or an in-progress rescan.
    const latest = await read()
    if (!latest || latest.attempts !== job.attempts || latest.status !== job.status || latest.enrich_finished_at !== job.enrich_finished_at ||
        latest.run_budget !== job.run_budget || latest.stored !== job.stored) return null
    for (const row of rows) {
      const canPassFinalChecks = !currentnessHeld(raw, tenantId, row.id, now)
      if (canPassFinalChecks || Object.hasOwn(displayProof, row.id)) visibleIds.add(row.id)
      if (canPassFinalChecks) readyCandidates.push(row)
    }
  }
  // Keep the selected projection synchronous with the rechecked attempt.
  return project({ job, final, visibleIds, readyCandidates, displayProof })
}

export function readBoundCompanyFirstVisibility(raw: Database.Database, db: Db, tenantId: string, jobId: string, now: Date): Promise<CompanyFirstVisibility | null> {
  return readProjection(raw, db, tenantId, jobId, now, ({ final, visibleIds }) => ({ final, visibleIds }))
}

export function readBoundCompanyFirstResults(raw: Database.Database, db: Db, tenantId: string, jobId: string, now: Date): Promise<CompanyFirstResults | null> {
  return readProjection(raw, db, tenantId, jobId, now, ({ job, final, visibleIds, readyCandidates, displayProof }) => {
    const timing = timingOptsFor(job)
    const enrichments = enrichmentsForLeads(raw, tenantId, readyCandidates.map(row => row.id))
    const readyIds = new Set(readyCandidates.filter(row => !leadHoldReason(raw, tenantId, row, enrichments[row.id] ?? [], timing, now, job.icp)).map(row => row.id))
    return { final, counts: { candidates: job.candidates, ready: readyIds.size, reviewable: visibleIds.size, held: Math.max(0, job.stored - visibleIds.size), dropped: job.dropped },
      visibleIds, readyIds, displayProof }
  })
}
