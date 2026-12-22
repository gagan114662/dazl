import type Database from 'better-sqlite3'
import { sqliteTransaction, type Db, type Tx, type TxBody } from '../db/client.ts'
import { dedupKey } from './evidence.ts'
import type { Candidate } from './evidence.ts'
import { writeSourceStats, type SourceStats } from '../search/trace.ts'
import { buildRunReport, writeAttemptRunReport, writeRunReport, type ReportParts } from './run-report.ts'
import { skipNote } from './progress.ts'
import { writeAttemptModelCalls, writeModelCalls, type ModelCall } from './model-usage.ts'
import { attemptFence, OWNED_ATTEMPT, type ScanAttempt } from './lifecycle-sql.ts'
import type { LiveProgress } from './live-progress.ts'

// Discovery-stage provenance, not URL-domain classification. Counters are per
// collector and may overlap: one candidate can be credited to several collectors.
// Unknown measurements are NULL; old scans are deliberately not backfilled.
export function migrateSourceRuns(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS scan_source_runs (
      job_id TEXT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      collector TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence_count INTEGER,
      candidate_count INTEGER,
      verified_count INTEGER,
      review_count INTEGER,
      inserted_count INTEGER NOT NULL,
      PRIMARY KEY (job_id, attempt, collector)
    );
    CREATE TABLE IF NOT EXISTS lead_sources (
      lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      collector TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      PRIMARY KEY (lead_id, collector, attempt)
    );
  `)
}

const UPSERT_SOURCE_RUN_SQL = `INSERT INTO scan_source_runs
  (job_id, attempt, collector, status, evidence_count, candidate_count, verified_count, review_count, inserted_count)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (job_id, attempt, collector) DO UPDATE SET status = excluded.status,
    evidence_count = excluded.evidence_count, candidate_count = excluded.candidate_count,
    verified_count = excluded.verified_count, review_count = excluded.review_count, inserted_count = excluded.inserted_count`
const LINK_LEAD_SOURCE_SQL = `INSERT INTO lead_sources (lead_id, collector, attempt) VALUES (?, ?, ?)
  ON CONFLICT (lead_id, collector, attempt) DO NOTHING`

type LiveSourceRun = {
  jobId: string
  tenantId: string
  attempt: number
  collector: string
  status: string
  evidence: number | null
  candidates: number | null
}

// Keep the running-state check and progress write together so finish or reclaim cannot race an older write.
export async function writeLiveSourceRun(db: Db, run: LiveSourceRun): Promise<boolean> {
  try {
    return await db.tx(function* (tx) {
      const lock = tx.kind === 'pg' ? ' FOR SHARE' : ''
      const own = yield* tx.get(`SELECT id FROM scan_jobs WHERE ${OWNED_ATTEMPT}${lock}`,
        [run.jobId, run.tenantId, run.attempt])
      if (!own) return false
      yield* tx.run(UPSERT_SOURCE_RUN_SQL, [run.jobId, run.attempt, run.collector, run.status, run.evidence, run.candidates, null, null, 0])
      return true
    })
  } catch { return false /* progress never affects the scan */ }
}

// Match the actual surviving evidence, not merely a company that another source found.
const evidenceKey = (c: Pick<Candidate, 'company' | 'name' | 'source_url'>) => `${dedupKey(c)}|${c.source_url}`

type Run = { status: string; evidence: number | null; candidates: Set<string>; observed: boolean }
export class SourceRunLedger {
  private runs = new Map<string, Run>()
  private credits = new Map<string, Set<string>>()
  private diag = new Map<string, SourceStats>()
  private calls: ModelCall[] = []
  private written = 0 // calls already persisted; the next flush starts here, so nothing is written twice
  model(c: ModelCall): void { this.calls.push(c) }
  private parts: ReportParts = {}
  // Stage facts for the run report (scan/run-report.ts); merged, written once with the job.
  report(p: ReportParts): void { this.parts = { ...this.parts, ...p } }
  // The report contract: stop.code IS the code written as the job error. finish() applies the authoritative terminal
  // overrides (accounting_failed / accounting_uncertain / provider rejection) AFTER stop blocks are staged, so it
  // reconciles a staged stop to the final code here. The staged classification survives as superseded_stop_code and
  // the refusal reason and superseded refusal reason are never touched - the record keeps the whole truth.
  // `limit`: the provider's proven rate limit (spend-cap.ts spendAttemptLimit), with the time to try again when it gave one.
  finalizeStop(finalCode: string, limit: { retryAt: number | null } | null = null): void {
    if (limit) this.parts = { ...this.parts, stop: { code: finalCode, spend_refusal_reason: null, ...this.parts.stop, provider_refusal: 'service', ...(limit.retryAt ? { retry_at: limit.retryAt } : {}) } }
    const s = this.parts.stop
    if (s && s.code !== finalCode) this.parts = { ...this.parts, stop: { ...s, code: finalCode, superseded_stop_code: s.code } }
  }
  // Whole-attempt usage from the canonical call list (research calls count as requests with unknown tokens): never a TinyFish-stage snapshot.
  private modelSummary(): NonNullable<ReportParts['model']> {
    const known = this.calls.filter(c => c.input_tokens !== null && c.output_tokens !== null)
    return { requests_recorded: this.calls.length, requests_with_reported_tokens: known.length, input_tokens: known.length ? known.reduce((a, c) => a + c.input_tokens!, 0) : null, output_tokens: known.length ? known.reduce((a, c) => a + c.output_tokens!, 0) : null, tokens_complete: this.calls.length > 0 && known.length === this.calls.length }
  }
  // Persists model calls recorded since the last flush. finish() flushes what the scan made up to that point; the
  // post-finish steps (buyer-fit and any later model call) flush again, so their requests are not lost. Only the attempt
  // that still OWNS the job writes (same job id, attempt number and tenant as the job row), and (job, attempt, seq) is
  // unique, so a repeat flush cannot duplicate a row. Never throws.
  flushModelCalls(db: Database.Database, jobId: string, attempt: number): void {
    try {
      const own = db.prepare('SELECT user_id FROM scan_jobs WHERE id = ? AND attempts = ?').get(jobId, attempt) as { user_id: string } | undefined
      if (!own || this.written >= this.calls.length) return
      const saved = writeModelCalls(db, own.user_id, jobId, attempt, this.calls.slice(this.written), process.env, this.written)
      // A later write in finish() can roll this insert back. Keep the calls
      // pending for recovery. A committed row is safe to replay by (job, attempt, seq).
      if (saved && !db.inTransaction) this.written = this.calls.length
    } catch { /* usage recording never affects the scan */ }
  }
  async flushStoredModelCalls(db: Db, job: ScanAttempt): Promise<void> {
    const start = this.written, batch = this.calls.slice(start)
    if (await writeAttemptModelCalls(db, job, start, batch)) this.written = Math.max(this.written, start + batch.length)
  }
  private readonly live?: { db: Db; job: ScanAttempt }
  private liveWrites: Promise<void> | null = null
  constructor(live?: { db: Db; job: ScanAttempt }) { this.live = live }
  flushLive(): Promise<void> { return this.liveWrites ?? Promise.resolve() }
  private writeLive(db: Db, write: () => Promise<void>): Promise<void> {
    // SQLite applies the write immediately. A later PostgreSQL snapshot must not finish before an earlier one on another connection.
    if (db.kind === 'sqlite') return write()
    const pending = this.flushLive().then(write)
    this.liveWrites = pending.catch(() => {})
    return pending
  }
  recordDiscoveryProgress(progress: LiveProgress): Promise<void> {
    const live = this.live
    if (!live) return Promise.resolve()
    const snapshot = JSON.stringify(progress)
    return this.writeLive(live.db, async () => {
      await live.db.run(`UPDATE scan_jobs SET live_progress = ? WHERE ${OWNED_ATTEMPT}`, [snapshot, ...attemptFence(live.job)])
    })
  }
  private persist(collector: string): void {
    const l = this.live, run = this.runs.get(collector)
    if (!l || !run) return
    const snapshot: LiveSourceRun = {
      jobId: l.job.id, tenantId: l.job.user_id, attempt: l.job.attempts, collector,
      status: run.status, evidence: run.evidence, candidates: run.observed || run.evidence === 0 ? run.candidates.size : null,
    }
    void this.writeLive(l.db, async () => { await writeLiveSourceRun(l.db, snapshot) })
  }
  has(collector: string): boolean { return this.runs.has(collector) }
  // The status a source last recorded (as the run stands now), or null when it never reported. Read-only; used by the stop classification.
  statusOf(collector: string): string | null { return this.runs.get(collector)?.status ?? null }
  stats(collector: string, s: SourceStats): void { this.diag.set(collector, s) }
  record(collector: string, status: string, evidence: number | null = null): void {
    const old = this.runs.get(collector)
    this.runs.set(collector, { status, evidence, candidates: old?.candidates ?? new Set(), observed: old?.observed ?? false })
    this.persist(collector)
  }
  candidates(collector: string, rows: Candidate[]): void {
    if (!this.runs.has(collector)) this.record(collector, 'ok')
    this.runs.get(collector)!.observed = true
    for (const row of rows) {
      const key = evidenceKey(row)
      this.runs.get(collector)!.candidates.add(key)
      if (!this.credits.has(key)) this.credits.set(key, new Set())
      this.credits.get(key)!.add(collector)
    }
    this.persist(collector)
  }
  // A selected adapter's ID comes from the call boundary, not the cited host.
  evidenceCandidates(items: { source: string; url: string }[], rows: Candidate[]): void {
    const byUrl = new Map<string, Set<string>>()
    for (const item of items) {
      if (!byUrl.has(item.url)) byUrl.set(item.url, new Set())
      byUrl.get(item.url)!.add(item.source)
    }
    for (const sources of byUrl.values()) for (const source of sources) this.candidates(source, [])
    for (const row of rows) for (const collector of byUrl.get(row.source_url) ?? []) this.candidates(collector, [row])
  }
  // The caller holds the job's attempt lock until leads, counts and their attribution commit together.
  *writeAttributionStep(t: Tx, jobId: string, attempt: number, verified: Candidate[] | null, review: Candidate[] | null, insertedKeys: Set<string>): TxBody<void> {
    const verifiedKeys = new Set(verified?.map(evidenceKey))
    const reviewKeys = new Set(review?.map(evidenceKey))
    const stored = yield* t.all<Pick<Candidate, 'company' | 'name' | 'source_url'> & { id: string }>(
      'SELECT id, company, name, source_url FROM leads WHERE scan_job_id = ?', [jobId])
    for (const [collector, run] of this.runs) {
      const count = (keys: Set<string>) => [...run.candidates].filter(k => keys.has(k)).length
      yield* t.run(UPSERT_SOURCE_RUN_SQL, [jobId, attempt, collector, run.status === 'started' ? 'error' : run.status, run.evidence,
        run.observed || run.evidence === 0 ? run.candidates.size : null,
        verified && (run.observed || run.evidence === 0) ? count(verifiedKeys) : null,
        review && (run.observed || run.evidence === 0) ? count(reviewKeys) : null, count(insertedKeys)])
    }
    for (const l of stored) for (const collector of this.credits.get(evidenceKey(l)) ?? []) {
      yield* t.run(LINK_LEAD_SOURCE_SQL, [l.id, collector, attempt])
    }
  }
  write(db: Database.Database, jobId: string, attempt: number, verified: Candidate[] | null, review: Candidate[] | null, insertedKeys: Set<string>): void {
    sqliteTransaction(db, t => this.writeAttributionStep(t, jobId, attempt, verified, review, insertedKeys))
    for (const [collector, s] of this.diag) writeSourceStats(db, jobId, attempt, collector, s)
    this.flushModelCalls(db, jobId, attempt)
    writeRunReport(db, jobId, attempt, this.runReport(attempt, verified, review))
  }
  async writeStoredDiagnostics(db: Db, job: ScanAttempt, verified: Candidate[] | null, review: Candidate[] | null): Promise<void> {
    // The result transaction has committed. A diagnostic SQL fault cannot undo its published leads or end state.
    for (const [collector, stats] of this.diag) await writeSourceStats(db, job.id, job.attempts, collector, stats)
    await this.flushStoredModelCalls(db, job)
    await writeAttemptRunReport(db, job, this.runReport(job.attempts, verified, review))
  }
  private runReport(attempt: number, verified: Candidate[] | null, review: Candidate[] | null) {
    const source_skips = [...this.runs].flatMap(([source, run]) => { const reason = skipNote(run.status); return reason ? [{ source, status: run.status, reason }] : [] })
    return buildRunReport({ ...this.parts, model: this.modelSummary(), source_skips }, verified?.map(r => ({ key: evidenceKey(r) })) ?? null,
      review?.map(r => ({ key: evidenceKey(r), review_reason: (r as { review_reason?: string }).review_reason })) ?? null, attempt)
  }
}

export function sourceRuns(db: Database.Database, tenantId: string, jobId: string) {
  return db.prepare(`SELECT r.* FROM scan_source_runs r JOIN scan_jobs j ON j.id=r.job_id
    WHERE j.user_id=? AND j.id=? ORDER BY r.attempt,r.collector`).all(tenantId, jobId)
}
export function sourcesForLead(db: Database.Database, tenantId: string, leadId: string) {
  return db.prepare(`SELECT s.collector,s.attempt FROM lead_sources s JOIN leads l ON l.id=s.lead_id
    JOIN scan_jobs j ON j.id=l.scan_job_id WHERE j.user_id=? AND l.id=? ORDER BY s.attempt,s.collector`).all(tenantId, leadId)
}
