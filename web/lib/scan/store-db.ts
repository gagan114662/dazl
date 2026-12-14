// Scan job store on the Db layer (SQLite or Postgres): step 1 of "Plan: scan jobs to Postgres" in docs/PLATFORM.md.
// The same queries as the sync functions in store.ts, which stay the ones the app calls until each caller moves with
// its owner (the scan runner, routes and outreach are not switched here). test/scan-store-db.test.ts pins the two
// side by side on SQLite and runs these on Postgres, with two tenants.
// Differences from store.ts, all engine-neutral:
//   - times come from the caller's clock, not strftime('now'), so the SQL runs on both engines;
//   - same-second ties order by insert_seq (lib/db/insertion-order.ts), the insertion order both engines keep: on
//     SQLite it is the order rowid gave, so it lists exactly as store.ts does;
//   - getJob does not run the stale reaper as a side effect: reapStaleJobs is its own call.
// The status-transition and running-job triggers stay in the schema on both engines; nothing here bypasses them.
import { isCarryStub } from './carry-exclusions.ts'
import { placeTerms } from '../connectors/sitecrawl.ts'
import { queryProfileOrigin } from './request-target.ts'
import { randomBytes } from 'node:crypto'
import type { Db, Param, Tx, TxBody } from '../db/client.ts'
import { CANCEL_HOLD_S, MAX_ATTEMPTS, REAP_STAGING_CHECKS_SQL, STAGING_CHECK_DEAD_S, STALE_RUNNING_S, type QueryInput, type ScanInput, type CancelResult, type JobSummary } from './store.ts'
import { ENRICH_STALE_S } from './enrichment.ts'

const nowS = () => Math.floor(Date.now() / 1000)

export async function createJob(db: Db, userId: string, input: ScanInput, runBudget: string | null = null, now = nowS()): Promise<string> {
  const id = randomBytes(12).toString('hex')
  await db.run('INSERT INTO scan_jobs (id, user_id, business_name, industry, location, run_budget, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, userId, input.business_name, input.industry, input.location, runBudget, now])
  return id
}

// icp is a JSON string the user already saw; null means "infer it when the job runs". run_budget is part of the
// INSERT, so a job is never visible to a runner without its budget.
const QUERY_JOB_SQL = "INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, icp, icp_inferred, sources, seller, offer, offer_set_at, watch_id, run_budget, created_at) VALUES (?, ?, ?, '(from request)', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
function requestedQueryPlace(icp: string | null | undefined, query: string): string {
  let wherePresent = false
  try {
    const where = (JSON.parse(icp ?? 'null') as { where?: unknown } | null)?.where
    wherePresent = Array.isArray(where) && where.some(x => typeof x === 'string' && x.trim().length > 0 && x.trim() !== '-')
  } catch { /* absent ICP */ }
  return wherePresent ? '-' : placeTerms([], query, '')[0]?.slice(0, 100) || '-'
}

const queryJobParams = (id: string, userId: string, input: QueryInput, now: number): Param[] => {
  const offer = (input.offer ?? '').replace(/\s+/g, ' ').trim().slice(0, 150) || null
  return [id, userId, input.query.slice(0, 150) || '-', requestedQueryPlace(input.icp, input.query), input.query, input.icp ?? null, input.icp && !isCarryStub(input.icp) ? queryProfileOrigin(input) : null, input.sources ?? null, (input.seller ?? '').trim().slice(0, 300) || null, offer, offer ? now : null, input.watchId ?? null, input.runBudget ?? null, now]
}
export async function createQueryJob(db: Db, userId: string, input: QueryInput, now = nowS()): Promise<string> {
  const id = randomBytes(12).toString('hex')
  await db.run(QUERY_JOB_SQL, queryJobParams(id, userId, input, now))
  return id
}
// createQueryJob as a transaction step, for a caller that records the job with other writes in one transaction (a
// watch or monitor run: the job and the schedule that queued it commit together, or neither does).
export function* queryJobStep(t: Tx, userId: string, input: QueryInput, now = nowS()): TxBody<string> {
  // a caller may fix the id first (a trial reservation is linked to it before the job exists, #1042)
  const id = input.id ?? randomBytes(12).toString('hex')
  yield* t.run(QUERY_JOB_SQL, queryJobParams(id, userId, input, now))
  return id
}

export function latestQueryJob(db: Db, userId: string): Promise<{ query: string | null; icp: string | null; icp_inferred: number | null } | undefined> {
  return db.get(`SELECT query, icp, icp_inferred FROM scan_jobs WHERE user_id = ? AND query IS NOT NULL ORDER BY created_at DESC, insert_seq DESC LIMIT 1`, [userId])
}

// #1772: the featured play's card reads its OWN scan's ICP. The globally newest scan can belong to a
// different play that shares the request text - the place lives in the ICP, so the newest scan's ICP titled
// another play's card ('Toronto ...' over the Austin play's leads on Home).
// #1875: "own" also means authored FOR that job. A carried profile (icp_inferred=3: a saved play's run, or a new
// search started from a restored profile) can hold ANOTHER play's ICP - on prod it titled the Austin play's card
// 'Toronto marketing agencies hiring'. Runs already treat a carried profile as background (#1579); the card's read
// now does the same, returning no ICP so the title and Who/Signal derive from the job's own request.
export function jobQueryIcp(db: Db, userId: string, jobId: string): Promise<{ query: string | null; icp: string | null; icp_inferred: number | null } | undefined> {
  return db.get(`SELECT query, CASE WHEN icp_inferred IN (0, 1, 2) THEN icp ELSE NULL END AS icp, CASE WHEN icp_inferred IN (0, 1, 2) THEN icp_inferred ELSE NULL END AS icp_inferred FROM scan_jobs WHERE user_id = ? AND id = ?`, [userId, jobId])
}

const RESERVED_CALL = "EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id AND c.status = 'reserved')"
// Exported so tests build the parked shape through the PRODUCTION step (a hand-seeded row proves nothing about this code).
export async function parkPendingReservedJobs(db: Db): Promise<void> {
  // A PENDING row with a reserved (possibly billed) call (pre-#594 shape) takes the legal pending->running step first
  // (claimed_at = 0 is older than any cutoff, attempts unchanged: no executor ever runs) and reapStaleRunningJobs below
  // ends it the same way.
  await db.run(`UPDATE scan_jobs SET status = 'running', claimed_at = 0 WHERE status = 'pending' AND ${RESERVED_CALL}`)
}
// Jobs stuck in 'running' past the timeout go back to 'pending', or to 'failed' ('timeout') after MAX_ATTEMPTS. ANY
// attempt's reserved (sent, unsettled, possibly billed) call ends the job closed - an unsettled call of a dead EARLIER
// attempt is exactly the maybe-billed case (attempt correlation would re-queue it to be billed twice).
import { settleReapedTrial } from '../billing/trial-reap.ts'
import { reportReapedScans } from './failure-report.ts'
import { SETTLE_FREE_ORPHANS_STALE_SQL, STALE_SCANS_SQL } from './free-orphans.ts'
export async function reapStaleRunningJobs(db: Db, now = nowS()): Promise<number> {
  // #1157: a free (US$0) call left reserved is not 'maybe billed'. Stale scans via scan_jobs' status index, then each scan's rows by (user_id, scan_job_id).
  for (const j of await db.all<{ id: string; user_id: string }>(STALE_SCANS_SQL, [now - STALE_RUNNING_S])) await db.run(SETTLE_FREE_ORPHANS_STALE_SQL, [now, j.user_id, j.id, j.id, j.user_id, now - STALE_RUNNING_S])
  const reaped = await db.all<{ id: string; attempts: number | string; status: string; error: string | null }>(
    `UPDATE scan_jobs SET status = CASE WHEN ${RESERVED_CALL} OR attempts >= ? THEN 'failed' ELSE 'pending' END,
       error = CASE WHEN ${RESERVED_CALL} THEN 'accounting_uncertain' WHEN attempts >= ? THEN 'timeout' ELSE error END,
       finished_at = CASE WHEN ${RESERVED_CALL} OR attempts >= ? THEN ? ELSE finished_at END,
       claimed_at = NULL
     WHERE status = 'running' AND claimed_at < ?
     RETURNING id, attempts, status, error`,
    [MAX_ATTEMPTS, MAX_ATTEMPTS, MAX_ATTEMPTS, now, now - STALE_RUNNING_S])
  const changes = reaped.length
  reportReapedScans(reaped) // GetFoolish/dazl-qa#32: a scan the reaper ended is reported as the runner reports its own endings
  await db.run(REAP_STAGING_CHECKS_SQL, [now, now - STAGING_CHECK_DEAD_S]) // #1036: a staging check that lost its process
  if (changes > 0) await settleReapedTrial(db, now) // a trial scan the reaper just failed is settled (its free scan is given back if interrupted)
  return changes
}
export async function reapStaleJobs(db: Db, now = nowS()): Promise<number> {
  await parkPendingReservedJobs(db)
  return reapStaleRunningJobs(db, now)
}

export type JobRow = { id: string; status: string; error: string | null; query: string | null; icp: string | null; icp_inferred: number | null; created_at: number; claimed_at: number | null; attempts: number; finished_at: number | null; candidates: number | null; verified: number | null; needs_review: number | null; dropped: number | null; drop_reasons: string | null; industry: string | null; location: string | null; enrich_started_at: number | null; enrich_finished_at: number | null; lead_count: number }

// Owner-scoped: another tenant's job id reads as not found.
export function getJob(db: Db, userId: string, id: string): Promise<JobRow | undefined> {
  return db.get<JobRow>(
    `SELECT id, status, error, query, icp, icp_inferred, created_at, claimed_at, attempts, finished_at, candidates, verified, needs_review, dropped, drop_reasons, industry, location, enrich_started_at, enrich_finished_at,
            (SELECT count(*) FROM leads l WHERE l.scan_job_id = j.id) AS lead_count
     FROM scan_jobs j WHERE id = ? AND user_id = ?`, [id, userId])
}

// CSV import jobs do not count; a just-cancelled scan keeps its slot for CANCEL_HOLD_S (its in-flight provider phase
// may still be running and billed).
const ACTIVE_JOBS_SQL = "SELECT count(*) AS n FROM scan_jobs WHERE user_id = ? AND csv_domain IS NULL AND (status IN ('pending','running') OR (status = 'done' AND enrich_started_at IS NOT NULL AND enrich_finished_at IS NULL AND enrich_started_at > ?) OR (status = 'failed' AND error = 'cancelled' AND finished_at >= ?))"
export async function countActiveJobs(db: Db, userId: string, now = nowS()): Promise<number> {
  return Number((await db.get<{ n: number }>(ACTIVE_JOBS_SQL, [userId, now - ENRICH_STALE_S, now - CANCEL_HOLD_S]))!.n)
}
// countActiveJobs as a transaction step: the same count, read inside the write that admits a new job (#1042 Find leads now).
export function* countActiveJobsStep(t: Tx, userId: string, now = nowS()): TxBody<number> {
  return Number((yield* t.get<{ n: number }>(ACTIVE_JOBS_SQL, [userId, now - ENRICH_STALE_S, now - CANCEL_HOLD_S]))!.n)
}

// A lead a REQUIRED gate failed on whose review write was rejected still reads verified in leads.review_reason. The gate leaves a marker beside it (lead_enrichments, connector
// 'scan:gate', kind 'gate_failed'); every user-facing read of the lead row overlays it (SQLite and Postgres), so a held lead is never shown or exported as verified. A store
// without the enrichments table (an older SQLite database) reads the row as stored.
const HELD_MARK = "EXISTS (SELECT 1 FROM lead_enrichments h WHERE h.lead_id = l.id AND h.connector = 'scan:gate' AND h.kind = 'gate_failed')"
const HELD_REVIEW = `CASE WHEN l.review_reason IS NULL AND ${HELD_MARK} THEN 'sales_hiring_check_failed' ELSE l.review_reason END AS review_reason`
const HELD_CONF = `CASE WHEN l.review_reason IS NULL AND ${HELD_MARK} THEN NULL ELSE l.confidence END AS confidence`
async function allHeld(db: Db, plain: string, plainCols: string, heldCols: string, params: Param[]): Promise<Record<string, unknown>[]> {
  try { return await db.all(plain.replace(plainCols, heldCols), params) } catch (e) { if (!/no such table/i.test(e instanceof Error ? e.message : '')) throw e; return db.all(plain, params) }
}

const LEAD_COLUMNS = `l.id, l.scan_job_id, l.name, l.company, l.contact, l.signal, l.source_url, l.score, l.created_at,
l.evidence_excerpt, l.event_date, l.event_date_proof, l.event_date_proof_note, l.signal_kind, l.date_status, l.retrieved_at, l.confidence, l.review_reason, l.company_domain,
l.human_confirmed_at, l.human_confirmed_from, l.source_kind, l.quarantined_at, l.quarantine_reason, l.evidence_origin, l.own_fetch_failure, l.evidence_copy_sha256, l.evidence_copy_id, l.evidence_purged_at, l.timing_note, l.published_at,
l.fit, l.intent, l.action, l.why, l.signals, l.icp_match, l.watch_new, l.seen_before, l.stage`

// Ranked: scored leads first by ICP fit, then intent, actionability and evidence confidence. Low-fit scored leads
// (fit <= 1) are hidden unless includeHidden. Scoped through the job's owner.
export function listLeads(db: Db, userId: string, jobId: string, limit = 200, includeHidden = false): Promise<Record<string, unknown>[]> {
  return allHeld(db,
    `SELECT ${LEAD_COLUMNS}
     FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
     WHERE j.id = ? AND j.user_id = ? ${includeHidden ? '' : 'AND (l.fit IS NULL OR l.fit > 1)'}
     ORDER BY (l.fit IS NULL), l.fit DESC, l.action DESC, (l.confidence IS NULL), l.confidence DESC, l.score DESC, l.created_at DESC, l.insert_seq LIMIT ?`,
    'l.confidence, l.review_reason,', `${HELD_CONF}, ${HELD_REVIEW},`, [jobId, userId, Math.min(limit, 500)])
}

export async function countHiddenLeads(db: Db, userId: string, jobId: string): Promise<number> {
  return Number((await db.get<{ n: number }>('SELECT count(*) AS n FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE j.id = ? AND j.user_id = ? AND l.fit IS NOT NULL AND l.fit <= 1', [jobId, userId]))!.n)
}

export async function latestJobId(db: Db, userId: string): Promise<string | undefined> {
  return (await db.get<{ id: string }>(`SELECT id FROM scan_jobs WHERE user_id = ? ORDER BY created_at DESC, insert_seq DESC LIMIT 1`, [userId]))?.id
}

export function listJobs(db: Db, userId: string, limit = 20): Promise<JobSummary[]> {
  return db.all<JobSummary>(
    `SELECT j.id, j.status, j.error, j.query, j.business_name, j.industry, j.location, j.csv_domain, j.created_at, j.finished_at,
            j.candidates, j.verified, j.needs_review, j.dropped, j.enrich_started_at, j.enrich_finished_at,
            (SELECT count(*) FROM leads l WHERE l.scan_job_id = j.id) AS lead_count
     FROM scan_jobs j WHERE j.user_id = ?
     ORDER BY j.created_at DESC, j.insert_seq DESC LIMIT ?`, [userId, limit])
}

// CSV export: the tenant's visible leads (no hidden fit<=1, no quarantined), one job or all, newest first. Fixture
// rows (source_kind 'test') only with includeFixtures. Read-only.
export interface ExportLeadCursor { created_at: number; insert_seq: number }
export function exportLeads(db: Db, userId: string, jobId?: string, limit = 5000, includeFixtures = false, includeBudget = false): Promise<Record<string, unknown>[]> {
  return exportLeadRows(db,userId,jobId,limit,includeFixtures,includeBudget,false)
}

export function exportLeadPage(db:Db,userId:string,jobId:string|undefined,limit:number,includeFixtures:boolean,after?:ExportLeadCursor):Promise<Record<string,unknown>[]> {
  return exportLeadRows(db,userId,jobId,limit,includeFixtures,true,true,after)
}

// Public continuation is the last processed lead's opaque ID, not the shared
// insertion sequence. Always recover it in the same tenant and job scope.
export async function exportLeadCursor(db:Db,userId:string,leadId:string,jobId?:string):Promise<ExportLeadCursor|null>{
  const row=await db.get<{created_at:number|string;insert_seq:number|string}>(
    `SELECT l.created_at,l.insert_seq FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
       WHERE j.user_id = ? AND l.id = ? ${jobId ? 'AND j.id = ?' : ''}`,jobId?[userId,leadId,jobId]:[userId,leadId])
  return row?parseExportLeadCursor(row.created_at,row.insert_seq):null
}

export function parseExportLeadCursor(created:unknown,sequence:unknown):ExportLeadCursor|null{
  const safe=(v:unknown)=>typeof v==='number'||(typeof v==='string'&&/^\d+$/.test(v))?Number(v):NaN
  const created_at=safe(created),insert_seq=safe(sequence)
  return Number.isSafeInteger(created_at)&&created_at>=0&&Number.isSafeInteger(insert_seq)&&insert_seq>=0
    ? {created_at,insert_seq}:null
}

function exportLeadRows(db:Db,userId:string,jobId:string|undefined,limit:number,includeFixtures:boolean,includeBudget:boolean,
  includeCursor:boolean,after?:ExportLeadCursor):Promise<Record<string,unknown>[]>{
  const params:Param[]=jobId?[userId,jobId]:[userId]
  if(after)params.push(after.created_at,after.created_at,after.insert_seq)
  params.push(limit)
  return allHeld(db,
    `SELECT l.id AS lead_id, l.scan_job_id AS job_id, l.company, l.name, l.contact, l.signal, l.why, l.source_url,
            l.fit, l.intent, l.action, l.score, l.confidence, l.event_date, l.date_status, l.review_reason,
            l.event_date_proof, l.signal_kind, l.source_kind, j.query AS job_query, j.icp AS job_icp,${includeBudget ? ' j.run_budget AS job_run_budget,' : ''}
            l.human_confirmed_from, l.evidence_excerpt, l.evidence_origin, l.own_fetch_failure, l.evidence_purged_at, l.timing_note, l.published_at, l.created_at
            ${includeCursor ? ', l.insert_seq AS export_insert_seq' : ''}
     FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
     WHERE j.user_id = ? ${jobId ? 'AND j.id = ?' : ''} AND (l.fit IS NULL OR l.fit > 1) AND l.quarantined_at IS NULL
     ${includeFixtures ? '' : "AND (l.source_kind IS NULL OR l.source_kind != 'test')"}
     ${after ? 'AND (l.created_at < ? OR (l.created_at = ? AND l.insert_seq > ?))' : ''}
     ORDER BY l.created_at DESC, l.insert_seq LIMIT ?`,
    'l.confidence, l.event_date, l.date_status, l.review_reason,', `${HELD_CONF}, l.event_date, l.date_status, ${HELD_REVIEW},`, params)
}

// Stop-requested, not provider-stopped: moves the job to failed/'cancelled' in one transaction (a pending job takes
// the legal pending -> running -> failed path). Every later runner write is fenced on status='running' AND attempts.
export function cancelJob(db: Db, userId: string, id: string, now = nowS()): Promise<CancelResult> {
  return db.tx(function* (t): TxBody<CancelResult> {
    const j = yield* t.get<{ status: string; csv_domain: string | null }>('SELECT status, csv_domain FROM scan_jobs WHERE id = ? AND user_id = ?', [id, userId])
    if (!j) return { ok: false, reason: 'not_found' }
    if (j.status === 'done' || j.status === 'failed') return { ok: false, reason: 'already_finished' }
    if (j.csv_domain !== null) return { ok: false, reason: 'not_cancellable' }
    const wasRunning = j.status === 'running'
    if (!wasRunning) yield* t.run("UPDATE scan_jobs SET status = 'running', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND status = 'pending'", [now, id])
    // Owner rule 2026-12-12: a search stopped after it saved leads is a finished search with a partial result, never a failed one.
    const kept = Number((yield* t.get<{ n: number }>('SELECT count(*) AS n FROM leads WHERE scan_job_id = ?', [id]))?.n ?? 0)
    const r = kept > 0
      ? yield* t.run("UPDATE scan_jobs SET status = 'done', error = 'stopped_early', claimed_at = NULL, finished_at = ?, enrich_finished_at = CASE WHEN enrich_started_at IS NOT NULL AND enrich_finished_at IS NULL THEN ? ELSE enrich_finished_at END WHERE id = ? AND user_id = ? AND status = 'running'", [now, now, id, userId])
      : yield* t.run("UPDATE scan_jobs SET status = 'failed', error = 'cancelled', claimed_at = NULL, finished_at = ? WHERE id = ? AND user_id = ? AND status = 'running'", [now, id, userId])
    return r.changes === 1 ? { ok: true, was_running: wasRunning, ...(kept > 0 ? { kept_leads: kept } : {}) } : { ok: false, reason: 'already_finished' }
  })
}

// ---- Step 2 (storage half): ending an attempt in one transaction ----
// The writes the runner's finish() makes (lib/scan/runner.ts), on the Db layer: the attempt's leads and review rows
// and the job row, in one transaction, fenced on status='running' AND attempts=? (the attempt that was claimed). The
// caller computes the rows (dedup key, source kind, evidence copy id) exactly as today; this only stores them. Not
// wired in: the runner keeps its own finish() until its owners move it.
// One difference from finish(): finish() inserts with INSERT OR IGNORE, which on SQLite also drops a row that fails a
// CHECK; here only a duplicate is skipped (ON CONFLICT DO NOTHING, same on both engines), and an invalid row fails the
// whole transaction, so nothing of the attempt is half-written and the job stays 'running' for the reaper.
export interface LeadRow {
  name: string; company: string; contact: string | null; signal: string; source_url: string; score: number
  evidence_excerpt: string | null; event_date: string | null; date_status: string | null; retrieved_at: number | null
  confidence: number | null; dedup_key: string | null; fit?: number | null; intent?: number | null; action?: number | null
  why?: string | null; signals?: string | null; icp_match?: string | null; signal_kind?: string | null; source_kind?: string | null
  evidence_origin?: string | null; own_fetch_failure?: string | null; evidence_copy_sha256?: string | null; evidence_copy_id?: string | null
  // page timing (lib/scan/page-timing.ts): the publication day is a label, never the event date
  timing_note?: string | null; published_at?: string | null
}
export interface ReviewRow {
  name: string; company: string; signal: string; source_url: string; score: number; evidence_excerpt: string | null
  event_date: string | null; dedup_key: string; review_reason: string; source_kind?: string | null
  timing_note?: string | null; published_at?: string | null
}
export interface FinishInput {
  status: 'done' | 'failed' | 'pending'
  error: string | null
  leads?: LeadRow[]
  review?: ReviewRow[]
  candidates?: number | null
  dropped?: Record<string, number> | null
  now?: number
}
export type FinishResult = { owned: false } | { owned: true; inserted: string[] }

export function finishJob(db: Db, job: { id: string; attempts: number }, input: FinishInput): Promise<FinishResult> {
  const now = input.now ?? nowS()
  const leads = input.leads ?? [], review = input.review ?? []
  return db.tx(function* (t): TxBody<FinishResult> {
    const own = yield* t.get(`SELECT 1 AS x FROM scan_jobs WHERE id = ? AND status = 'running' AND attempts = ?${t.kind === 'pg' ? ' FOR UPDATE' : ''}`, [job.id, job.attempts])
    if (!own) return { owned: false }
    const inserted: string[] = []
    for (const l of leads) {
      const r = yield* t.run(
        `INSERT INTO leads (id, scan_job_id, name, company, contact, signal, source_url, score, evidence_excerpt, event_date, date_status, retrieved_at, confidence, dedup_key, fit, intent, action, why, signals, icp_match, signal_kind, source_kind, evidence_origin, own_fetch_failure, evidence_copy_sha256, evidence_copy_id, timing_note, published_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        [randomBytes(12).toString('hex'), job.id, l.name, l.company, l.contact, l.signal, l.source_url, l.score, l.evidence_excerpt, l.event_date, l.date_status, l.retrieved_at, l.confidence, l.dedup_key,
          l.fit ?? null, l.intent ?? null, l.action ?? null, l.why ?? null, l.signals ?? null, l.icp_match ?? null, l.signal_kind ?? null, l.source_kind ?? null, l.evidence_origin ?? null, l.own_fetch_failure ?? null, l.evidence_copy_sha256 ?? null, l.evidence_copy_id ?? null, l.timing_note ?? null, l.published_at ?? null, now])
      if (r.changes) inserted.push(`${l.dedup_key}|${l.source_url}`)
    }
    for (const l of review) {
      const r = yield* t.run(
        `INSERT INTO leads (id, scan_job_id, name, company, contact, signal, source_url, score, evidence_excerpt, event_date, date_status, retrieved_at, confidence, dedup_key, review_reason, source_kind, timing_note, published_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        [randomBytes(12).toString('hex'), job.id, l.name, l.company, l.signal, l.source_url, l.score, l.evidence_excerpt, l.event_date, l.event_date ? 'unverified' : 'undated', l.dedup_key, l.review_reason, l.source_kind ?? null, l.timing_note ?? null, l.published_at ?? null, now])
      if (r.changes) inserted.push(`${l.dedup_key}|${l.source_url}`)
    }
    const dropped = input.dropped ? Object.values(input.dropped).reduce((a, b) => a + b, 0) : null
    yield* t.run(
      `UPDATE scan_jobs SET status = ?, error = ?, claimed_at = NULL, candidates = ?, verified = ?, needs_review = ?, dropped = ?, drop_reasons = ?,
         finished_at = ? WHERE id = ?`,
      [input.status, input.error, input.candidates ?? null, input.status === 'done' ? leads.length : null, input.status === 'done' ? review.length : null,
        dropped, input.dropped ? JSON.stringify(input.dropped) : null, input.status === 'pending' ? null : now, job.id])
    return { owned: true, inserted }
  })
}

// failOrRetry's storage step: after a retryable error the attempt goes back to 'pending' until MAX_ATTEMPTS, then
// fails; a non-retryable one (a rejected key, a timeout, a refused spend) fails at once. 'stale' when this attempt no
// longer owns the job (cancelled, finished, re-claimed): nothing is written.
export async function failOrRequeue(db: Db, job: { id: string; attempts: number }, error: string, opts: { retryable: boolean; now?: number }): Promise<'retry' | 'failed' | 'stale'> {
  const status = opts.retryable && job.attempts < MAX_ATTEMPTS ? 'pending' : 'failed'
  const r = await finishJob(db, job, { status, error: error.slice(0, 200), now: opts.now })
  return !r.owned ? 'stale' : status === 'pending' ? 'retry' : 'failed'
}
