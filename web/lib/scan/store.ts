import { CompanyIdentities } from './company-identity.ts'
import { isCarryStub } from './carry-exclusions.ts'
import { placeTerms } from '../connectors/sitecrawl.ts'
import { queryProfileOrigin } from './request-target.ts'
import { migrateScanSpendCap } from './spend-cap.ts'
import { LLM_TIMEOUT_MS } from '../llm/provider.ts'
import { TINYFISH_TIMEOUT_MS } from '../search/tinyfish.ts'
import { RENDER_TIMEOUT_MS } from './fetch-page.ts'
import { APOLLO_TIMEOUT_MS } from '../enrich/apollo.ts'
import { sqliteTransaction, type Param, type Tx, type TxBody } from '../db/client.ts'
import { parkPendingReservedStep, reapExpiredStep } from './lifecycle-sql.ts'
import { PDL_TIMEOUT_MS } from '../enrich/pdl.ts'
import { SELLER_DECISION_INSERT, sellerDecisionArgs, type SellerDecision } from './intelligence.ts'
import { migrateSellerDecisions } from './intelligence-schema.ts'
import { randomBytes } from 'node:crypto'
import { migrateSpendPools } from '../llm/spend-pool.ts'
import { migrateInsertionOrder } from '../db/insertion-order.ts'
import type Database from 'better-sqlite3'
import { primarySignalKind } from './score.ts'
import { migrateSourceRuns } from './source-runs.ts'
import { migrateEvidenceCopies } from './evidence-copies.ts'
import { migrateRunReport } from './run-report.ts'
import { QA_CLAUDE_ONLY, QA_LOCAL_EXECUTION, qaClaudeOnlyJob, qaPinnedLocalJob } from './qa-provider-policy.ts'
import type { Job } from './runner.ts'
import type { LeadRow, ReviewRow } from './store-db.ts'
import { ENRICH_STALE_S } from './enrichment.ts'

const VERIFIED_LEAD_VALUES = `(id, scan_job_id, name, company, contact, signal, source_url, score, evidence_excerpt, event_date, date_status, retrieved_at, confidence, dedup_key, fit, intent, action, why, signals, icp_match, signal_kind, source_kind, evidence_origin, own_fetch_failure, evidence_copy_sha256, evidence_copy_id, timing_note, published_at, event_date_proof, event_date_proof_note, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const HELD_LEAD_VALUES = `(id, scan_job_id, name, company, contact, signal, source_url, score, evidence_excerpt, event_date, date_status, retrieved_at, confidence, dedup_key, review_reason, source_kind, timing_note, published_at, event_date_proof, event_date_proof_note, signal_kind, created_at)
  VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

const verifiedLeadArgs = (jobId: string, l: LeadRow, now: number): Param[] =>
  [randomBytes(12).toString('hex'), jobId, l.name, l.company, l.contact, l.signal, l.source_url, l.score, l.evidence_excerpt, l.event_date, l.date_status, l.retrieved_at, l.confidence, l.dedup_key,
    l.fit ?? null, l.intent ?? null, l.action ?? null, l.why ?? null, l.signals ?? null, l.icp_match ?? null, l.signal_kind ?? null, l.source_kind ?? null,
    l.evidence_origin ?? null, l.own_fetch_failure ?? null, l.evidence_copy_sha256 ?? null, l.evidence_copy_id ?? null, l.timing_note ?? null, l.published_at ?? null, l.event_date_proof ?? null, l.event_date_proof_note ?? null, now]
const heldLeadArgs = (jobId: string, l: ReviewRow, now: number): Param[] =>
  [randomBytes(12).toString('hex'), jobId, l.name, l.company, l.signal, l.source_url, l.score, l.evidence_excerpt, l.event_date, l.event_date ? 'unverified' : 'undated', l.dedup_key, l.review_reason,
    l.source_kind ?? null, l.timing_note ?? null, l.published_at ?? null, l.event_date_proof ?? null, l.event_date_proof_note ?? null, l.signal_kind ?? null, now]

export function* insertVerifiedLeadStep(t: Tx, jobId: string, l: LeadRow, now: number): TxBody<boolean> {
  return (yield* t.run(`INSERT INTO leads ${VERIFIED_LEAD_VALUES} ON CONFLICT DO NOTHING`, verifiedLeadArgs(jobId, l, now))).changes === 1
}

export function* insertHeldLeadStep(t: Tx, jobId: string, l: ReviewRow, now: number): TxBody<boolean> {
  return (yield* t.run(`INSERT INTO leads ${HELD_LEAD_VALUES} ON CONFLICT DO NOTHING`, heldLeadArgs(jobId, l, now))).changes === 1
}

// The legacy executor drops CHECK failures as well as duplicate rows. The portable caller rolls invalid results back.
export function insertVerifiedLeadLegacy(db: Database.Database, jobId: string, l: LeadRow, now: number): boolean {
  return db.prepare(`INSERT OR IGNORE INTO leads ${VERIFIED_LEAD_VALUES}`).run(...verifiedLeadArgs(jobId, l, now)).changes === 1
}

export function insertHeldLeadLegacy(db: Database.Database, jobId: string, l: ReviewRow, now: number): boolean {
  return db.prepare(`INSERT OR IGNORE INTO leads ${HELD_LEAD_VALUES}`).run(...heldLeadArgs(jobId, l, now)).changes === 1
}

export function storedWebsiteReviewSnapshot(db: Database.Database, tenantId: string, jobId: string, action: string, auditId: string) {
  return db.prepare(`SELECT j.query,j.offer,j.icp,a.summary FROM scan_jobs j JOIN audit_events a
    ON a.tenant_id=j.user_id AND a.resource_id=j.id AND a.action=? AND a.resource_type='scan_job' AND a.decision='allowed'
    WHERE a.id=? AND j.user_id=? AND j.id=?`).get(action, auditId, tenantId, jobId) as
    {query:string;offer:string;icp:string;summary:string}|undefined
}

// Floor for the stale-running window / queue lease: it must outlive the longest single paid vendor call (a model
// completion: LLM_TIMEOUT_MS, no retries) or a LIVE attempt holding a reservation could be reaped and re-run while its
// call is in flight - a double bill. claimed_at is refreshed at reserve and at a real settle (spend-cap.ts), so the window
// only has to cover ONE call, not the scan. The floor is computed from the ACTUAL configured timeout of every paid
// (reserved) call path: the longest a reserve can stay open is its path's full timeout (currently the 150s LLM call, vs 35s
// render, 20s TinyFish, 15s enrich lookups). A new paid path with a longer timeout RAISES the floor automatically once its
// constant is listed here.
export const MAX_PAID_CALL_MS = Math.max(LLM_TIMEOUT_MS, RENDER_TIMEOUT_MS, TINYFISH_TIMEOUT_MS, APOLLO_TIMEOUT_MS, PDL_TIMEOUT_MS)
// #1157: the floor is ONE call plus a margin, not two calls. The window is renewed at every reserve and every settle, so it has to
// outlive a single open call; 45 s covers the settle write and clock skew. The 2x it replaced made the DEFAULT window 20 min: a scan
// whose process died (a SIGKILL, an out-of-memory kill, a crash) sat 'running' for 20 minutes with no progress, then failed. The
// default is now this floor, so such a scan ends in about 3 minutes (the next status read or tick reaps it). SCAN_STALE_RUNNING_S
// still overrides it (never below the floor), so the old 20 minutes is one env var away.
export const MIN_STALE_RUNNING_S = Math.ceil(MAX_PAID_CALL_MS / 1000) + 45
export function staleRunningSeconds(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.SCAN_STALE_RUNNING_S || MIN_STALE_RUNNING_S)
  if (!(Number.isFinite(raw) && raw >= MIN_STALE_RUNNING_S)) {
    console.error(`SCAN_STALE_RUNNING_S=${env.SCAN_STALE_RUNNING_S} is below the floor ${MIN_STALE_RUNNING_S}s (the ${MAX_PAID_CALL_MS}ms max paid vendor call timeout plus a 45 s margin) - clamped UP; a shorter window could reap a live paid call and re-run it (double bill)`)
    return MIN_STALE_RUNNING_S
  }
  return raw
}
export const STALE_RUNNING_S = staleRunningSeconds()
export const MAX_ATTEMPTS = 3
export const CANCEL_HOLD_S = 5 * 60

export interface ScanInput {
  business_name: string
  industry: string
  location: string
}
// Free-text request. The legacy columns stay filled (placeholders) so older workers keep working.
export interface QueryInput { id?: string; query: string; icp?: string | null; sources?: string | null; seller?: string; offer?: string | null; inheritedOffer?: string | null; watchId?: string; runBudget?: string | null; icpReviewed?: boolean; icpFromQuery?: boolean; icpRetained?: boolean }

// Schema notes for the external worker (Hermes). Everything is enforced in
// SQLite itself, so a writer that bypasses the web app cannot corrupt state:
//  - status values and legal transitions are enforced by CHECK + trigger
//  - lengths are capped by CHECK
//  - a lead needs a signal (reason) and an http(s) source_url
export function migrateScan(db: Database.Database): void {
  migrateSellerDecisions(db)
  migrateSpendPools(db) // the owner day/month spend pools the scan runner reserves against (lib/llm/spend-pool.ts)
  db.exec(`
    CREATE TABLE IF NOT EXISTS scan_jobs (
      id            TEXT PRIMARY KEY,
      user_id       TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')),
      business_name TEXT NOT NULL CHECK (length(business_name) BETWEEN 1 AND 150),
      industry      TEXT NOT NULL CHECK (length(industry) BETWEEN 1 AND 100),
      location      TEXT NOT NULL CHECK (length(location) BETWEEN 1 AND 100),
      attempts      INTEGER NOT NULL DEFAULT 0,
      error         TEXT CHECK (error IS NULL OR length(error) <= 200),
      created_at    INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      claimed_at    INTEGER,
      finished_at   INTEGER
    );
    CREATE INDEX IF NOT EXISTS scan_jobs_user ON scan_jobs (user_id, created_at);
  `)
  try { db.exec("ALTER TABLE scan_jobs ADD COLUMN funded_by TEXT NOT NULL DEFAULT 'user'") } catch { /* column exists */ }
  db.exec(`
    CREATE INDEX IF NOT EXISTS scan_jobs_status ON scan_jobs (status, created_at);

    CREATE TABLE IF NOT EXISTS leads (
      id          TEXT PRIMARY KEY,
      scan_job_id TEXT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
      name        TEXT NOT NULL DEFAULT '' CHECK (length(name) <= 150),
      company     TEXT NOT NULL DEFAULT '' CHECK (length(company) <= 150),
      contact     TEXT CHECK (contact IS NULL OR length(contact) <= 254),
      signal      TEXT NOT NULL CHECK (length(signal) BETWEEN 1 AND 500),
      source_url  TEXT NOT NULL CHECK (length(source_url) <= 500 AND (source_url LIKE 'https://%' OR source_url LIKE 'http://%')),
      score       INTEGER NOT NULL DEFAULT 50 CHECK (score BETWEEN 0 AND 100),
      created_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      CHECK (name <> '' OR company <> '')
    );
    CREATE INDEX IF NOT EXISTS leads_job ON leads (scan_job_id);

    -- Legal transitions only: pending->running, running->done|failed,
    -- running->pending (stale-job retry). Finished jobs are immutable.
    CREATE TRIGGER IF NOT EXISTS scan_jobs_transitions
    BEFORE UPDATE OF status ON scan_jobs
    WHEN NOT (
      (OLD.status = 'pending' AND NEW.status = 'running') OR
      (OLD.status = 'running' AND NEW.status IN ('done','failed','pending')) OR
      OLD.status = NEW.status
    )
    BEGIN SELECT RAISE(ABORT, 'illegal scan job status transition'); END;

    -- Leads can only be added to a job that is currently running.
    CREATE TRIGGER IF NOT EXISTS leads_only_while_running
    BEFORE INSERT ON leads
    WHEN (SELECT status FROM scan_jobs WHERE id = NEW.scan_job_id) IS NOT 'running'
    BEGIN SELECT RAISE(ABORT, 'leads can only be added to a running job'); END;
  `)
  addColumns(db)
  migrateSourceRuns(db)
  migrateEvidenceCopies(db)
  migrateRunReport(db)
  migrateInsertionOrder(db, ['scan_jobs', 'leads']) // insert_seq (lib/db/insertion-order.ts); after any table rebuild above
  migrateScanSpendCap(db) // the per-scan hard spend cap's ledger columns and call rows (lib/scan/spend-cap.ts)
  // The optional local pin fence is installed by its admission transaction, not the portable bootstrap.
}

// Evidence columns. Nullable, so rows written by other workers (Hermes) stay valid:
// a lead with no evidence_excerpt was not verified by dazl.
function addColumns(db: Database.Database): void {
  const has = (t: string, c: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some(r => r.name === c)
  const add = (t: string, c: string, def: string) => { if (!has(t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`) }
  // #2326. Only the interactive acceptance transaction opts a job in. Older
  // jobs, imports, watches and replays never acquire a new baseline.
  for (const column of ['search_accepted_at', 'search_claimed_at', 'search_saved_at', 'search_viewed_at', 'search_shown_at', 'search_ready_at', 'search_left_at']) {
    add('scan_jobs', column, 'INTEGER')
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS scan_jobs_accepted ON scan_jobs (search_accepted_at) WHERE search_accepted_at IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS search_first_claim AFTER UPDATE OF status ON scan_jobs
    WHEN NEW.status = 'running' AND NEW.search_accepted_at IS NOT NULL AND NEW.search_claimed_at IS NULL
      AND NEW.claimed_at >= NEW.search_accepted_at AND NEW.attempts > 0
    BEGIN
      UPDATE scan_jobs SET search_claimed_at = NEW.claimed_at WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS search_first_save AFTER INSERT ON leads
    BEGIN
      UPDATE scan_jobs SET search_saved_at = NEW.created_at
      WHERE id = NEW.scan_job_id AND search_accepted_at IS NOT NULL AND search_saved_at IS NULL;
    END;
  `)
  add('scan_jobs', 'seller', 'TEXT')
  // the offer reviewed for this play, and when (lib/scan/play-offer.ts); NULL: the play uses its recorded `seller`
  add('scan_jobs', 'offer', 'TEXT CHECK (offer IS NULL OR length(offer) <= 150)')
  add('scan_jobs', 'offer_set_at', 'INTEGER')
  add('leads', 'stage', 'TEXT')
  add('scan_jobs', 'watch_id', 'TEXT')
  add('leads', 'watch_new', 'INTEGER NOT NULL DEFAULT 0')
  add('leads', 'evidence_excerpt', 'TEXT CHECK (evidence_excerpt IS NULL OR length(evidence_excerpt) <= 400)')
  add('leads', 'icp_match', 'TEXT CHECK (icp_match IS NULL OR length(icp_match) <= 400)')
  add('leads', 'event_date', 'TEXT')
  add('leads', 'date_status', "TEXT CHECK (date_status IS NULL OR date_status IN ('verified','unverified','undated'))")
  add('leads', 'retrieved_at', 'INTEGER')
  add('leads', 'confidence', 'INTEGER CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 100)')
  add('leads', 'dedup_key', 'TEXT')
  add('leads', 'review_reason', 'TEXT')
  add('leads', 'evidence_origin', "TEXT CHECK (evidence_origin IS NULL OR evidence_origin IN ('tinyfish_copy'))") // verified against text TinyFish fetched, not dazl's own read (scan/held-text.ts)
  add('leads', 'own_fetch_failure', 'TEXT') // dazl's own fetch failure for that page, kept beside the copy
  add('leads', 'evidence_copy_sha256', 'TEXT') // hash of the exact copied text that was checked
  add('leads', 'evidence_purged_at', 'INTEGER') // the copied text was deleted on the tenant's request (audited); the lead keeps its origin label
  add('leads', 'timing_note', 'TEXT CHECK (timing_note IS NULL OR length(timing_note) <= 300)') // how a missing date was resolved from the page, or a season label with no date
  add('leads', 'published_at', 'TEXT') // the page's publication day: a label, never the event date
  add('leads', 'evidence_copy_id', 'TEXT') // lead_evidence_copies.id: the preserved original text (scan/evidence-copies.ts)
  add('leads', 'human_confirmed_at', 'INTEGER') // the user checked this needs-review lead against its source and chose to use it
  add('leads', 'human_confirmed_from', 'TEXT') // the review_reason it was confirmed out of - provenance, never overwritten
  add('leads', 'company_domain', 'TEXT CHECK (company_domain IS NULL OR length(company_domain) <= 253)')
  add('leads', 'quarantined_at', 'INTEGER') // the user quarantined this lead: kept with its evidence, never drafted, sent or exported (scan/quarantine.ts)
  add('leads', 'quarantine_reason', 'TEXT CHECK (quarantine_reason IS NULL OR length(quarantine_reason) <= 300)')
  add('scan_jobs', 'candidates', 'INTEGER')
  add('scan_jobs', 'needs_review', 'INTEGER')
  add('scan_jobs', 'dropped', 'INTEGER')
  add('scan_jobs', 'run_budget', 'TEXT') // per-run budget controls (CSV company imports and POST /api/scan); null = current behavior
  add('scan_jobs', 'estimate', 'TEXT') // the price estimate shown at start (JSON: total range, rows, payer, cap); null for older jobs
  add('scan_jobs', 'spend_reserved_usd', 'REAL') // what this job has already RESERVED under max_usd, saved per call so a retry/restart continues from it
  // GetFoolish/dazl-qa#24: the lead-engine search this scan started (lib/lead-engine), saved before the first poll so a retried or
  // resumed scan polls that search and never starts a second one. NULL for every scan the engine did not answer. PG: migration 0078.
  add('scan_jobs', 'engine_search_id', 'TEXT CHECK (engine_search_id IS NULL OR length(engine_search_id) <= 64)')
  // which build a search is reserved for, and which build ran it (lib/ops/release-role.ts)
  add('scan_jobs', 'run_on', 'TEXT CHECK (run_on IS NULL OR length(run_on) <= 40)')
  add('scan_jobs', 'ran_on', 'TEXT CHECK (ran_on IS NULL OR length(ran_on) <= 40)')
  // What a running search has found and is checking, before its first lead (lib/scan/live-progress.ts, JSON). NULL when not running.
  add('scan_jobs', 'live_progress', 'TEXT CHECK (live_progress IS NULL OR length(live_progress) <= 6000)')
  // GetFoolish/dazl-qa#43: the key a start request named itself with (Idempotency-Key, lib/scan/operation-key.ts) and a hash
  // of what it asked for, so a repeated start returns this job instead of starting another. NULL for every start without a
  // key. One job per (workspace, key): the unique index below. PG: migration 0079.
  add('scan_jobs', 'operation_key', 'TEXT CHECK (operation_key IS NULL OR length(operation_key) BETWEEN 8 AND 128)')
  add('scan_jobs', 'operation_hash', 'TEXT CHECK (operation_hash IS NULL OR length(operation_hash) = 64)')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS scan_jobs_operation_key ON scan_jobs (user_id, operation_key) WHERE operation_key IS NOT NULL')
  add('scan_jobs', 'drop_reasons', 'TEXT')
  add('scan_jobs', 'verified', 'INTEGER')
  add('scan_jobs', 'query', 'TEXT CHECK (query IS NULL OR length(query) <= 600)')
  add('scan_jobs', 'icp', 'TEXT CHECK (icp IS NULL OR length(icp) <= 4000)')
  add('scan_jobs', 'icp_inferred', 'INTEGER')
  add('scan_jobs', 'sources', 'TEXT CHECK (sources IS NULL OR length(sources) <= 2000)')
  // Lead scoring (ICP fit / intent / actionability, 0-5 each) + per-lead rationale and signals.
  add('leads', 'fit', 'INTEGER CHECK (fit IS NULL OR fit BETWEEN 0 AND 5)')
  add('leads', 'intent', 'INTEGER CHECK (intent IS NULL OR intent BETWEEN 0 AND 5)')
  add('leads', 'action', 'INTEGER CHECK (action IS NULL OR action BETWEEN 0 AND 5)')
  add('leads', 'why', 'TEXT CHECK (why IS NULL OR length(why) <= 600)')
  add('leads', 'signals', 'TEXT CHECK (signals IS NULL OR length(signals) <= 1000)')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS leads_dedup ON leads (scan_job_id, dedup_key) WHERE dedup_key IS NOT NULL')
  add('leads', 'seen_before', 'INTEGER NOT NULL DEFAULT 0')
  // Normalized attribution tags, filled at write time from data the pipeline already has:
  // signal_kind = the grader's primary signal id; source_kind = the producing channel.
  add('leads', 'signal_kind', 'TEXT')
  add('leads', 'source_kind', 'TEXT')
  // CSV bulk import: a job created from an uploaded domain list carries the domain it
  // researches and the batch it belongs to. NULL on every manual/watch scan.
  add('scan_jobs', 'csv_domain', 'TEXT CHECK (csv_domain IS NULL OR length(csv_domain) <= 253)')
  add('scan_jobs', 'batch_id', 'TEXT')
  add('scan_jobs', 'enrich_started_at', 'INTEGER') // lib/scan/enrichment.ts: the contact/people/fit stage that runs after the rows are written
  add('scan_jobs', 'enrich_finished_at', 'INTEGER')
  // #1081 fair claiming (runner.ts claimKeyedJob): each tenant's last claim and last finish, and the jobs still in
  // post-finish enrichment (they hold a run slot), are index seeks, not table scans (the claim query's plan is pinned by
  // test/fair-legacy-claimer-1081.test.ts: no arm may walk the 'done' history).
  db.exec(`CREATE INDEX IF NOT EXISTS scan_jobs_user_claimed ON scan_jobs (user_id, claimed_at);
    CREATE INDEX IF NOT EXISTS scan_jobs_user_finished ON scan_jobs (user_id, finished_at);
    CREATE INDEX IF NOT EXISTS scan_jobs_enriching ON scan_jobs (enrich_started_at) WHERE enrich_finished_at IS NULL`)
  // #1112: seek the next tenant and its oldest pending job, even when a keyless tenant has
  // thousands of user-funded jobs in front of its first trial. SQLite's rowid breaks timestamp ties.
  db.exec(`CREATE INDEX IF NOT EXISTS scan_jobs_pending_user ON scan_jobs (user_id, created_at) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS scan_jobs_pending_trial ON scan_jobs (user_id, created_at) WHERE status = 'pending' AND funded_by = 'trial'`)
  // #1040 Home's 30-day results: a scan's leads found since a date, a range seek (not every lead the scan ever found)
  db.exec('CREATE INDEX IF NOT EXISTS leads_job_created ON leads (scan_job_id, created_at)')
  // #460 how a surviving event_date was established: page_bound (the fetched page or its held copy ties the day to this
  // company and event) or ats_structured (a job board's structured publish date for exactly this posting URL - a hiring
  // posting day only, never funding or a general company event). NULL: unproven; consumers fail closed. No backfill.
  add('leads', 'event_date_proof', "TEXT CHECK (event_date_proof IS NULL OR event_date_proof IN ('page_bound','ats_structured','page_structured'))")
  add('leads', 'event_date_proof_note', 'TEXT CHECK (event_date_proof_note IS NULL OR length(event_date_proof_note) <= 200)')
  widenLeadChecks(db)
  backfillKindTags(db)
}


// One-time, idempotent backfill for rows written before the tag columns existed. Uses only
// data already stored: the grader's signals JSON, scan_jobs fields, and known fixture names.
// Unknown or unrecognized values stay NULL - the tags never invent a kind.
function backfillKindTags(db: Database.Database): void {
  const hasTable = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)
  db.exec(`UPDATE leads SET source_kind = (
    SELECT CASE
      WHEN j.watch_id IS NOT NULL THEN 'watch'
      WHEN j.csv_domain IS NOT NULL THEN 'csv'
      ELSE 'query' END
    FROM scan_jobs j WHERE j.id = leads.scan_job_id)
    WHERE source_kind IS NULL`)
  if (hasTable('commenter_batches')) db.exec(`UPDATE leads SET source_kind = 'commenter', signal_kind = COALESCE(signal_kind, 'competitor_complaint')
    WHERE scan_job_id IN (SELECT job_id FROM commenter_batches)`)
  if (hasTable('monitor_runs')) db.exec(`UPDATE leads SET source_kind = 'monitor'
    WHERE scan_job_id IN (SELECT job_id FROM monitor_runs)`)
  // Fixture rows, grounded in the fixture inserters' own job-level marker:
  // test-fixture, verification-fixture and ranking-fixture all insert their jobs
  // with industry/location 'test only' (and tag new leads source_kind 'test' at
  // insert). Older fixture rows predate the column - mark them by the JOB marker
  // so no business-name matching can ever hide a genuine company's row.
  db.exec(`UPDATE leads SET source_kind = 'test' WHERE scan_job_id IN (SELECT id FROM scan_jobs WHERE industry = 'test only' AND location = 'test only')`)
  const rows = db.prepare('SELECT id, signals FROM leads WHERE signal_kind IS NULL AND signals IS NOT NULL').all() as { id: string; signals: string }[]
  const upd = db.prepare('UPDATE leads SET signal_kind = ? WHERE id = ?')
  for (const r of rows) { const k = primarySignalKind(r.signals); if (k) upd.run(k, r.id) }
}

// Rebuild `table` as `createNewSql` (a CREATE TABLE for `${table}_new`), copy its rows with
// `copySql`, and preserve every dependent schema object verbatim. SQLite cannot alter a column
// CHECK, so a widened definition means a new table: create, copy, drop, rename. The rename is
// the trap - SQLite reparses every trigger and view in the schema at RENAME, and refuses to
// parse one that names a table that does not exist, and `table` does not exist between the
// DROP and the RENAME: the tenant guard's triggers on other tables name `leads` in their
// bodies, so a bare rebuild aborts the whole migration on any database that carries them.
// Capture every dependent first - the table's own indexes and triggers (dropped with it) and
// every trigger and view whose SQL names it - drop the ones on other tables inside the same
// transaction, and recreate them all once the table is back: the database keeps exactly the
// indexes, triggers and views it had, none invented and none lost.
function rebuildTablePreservingDependents(db: Database.Database, table: string, createNewSql: string, copySql: string): void {
  const dependents = (db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('index', 'trigger', 'view')").all() as { type: string; name: string; tbl_name: string; sql: string }[])
    .filter(o => o.tbl_name === table || new RegExp(`\\b${table}\\b`).test(o.sql))
  const dropName = (o: { type: string; name: string }) => `DROP ${o.type.toUpperCase()} IF EXISTS "${o.name.replaceAll('"', '""')}"`
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      for (const o of dependents) if (o.tbl_name !== table) db.exec(dropName(o))
      db.exec(createNewSql)
      db.exec(copySql)
      db.exec(`DROP TABLE "${table}"`)
      db.exec(`ALTER TABLE "${table}_new" RENAME TO "${table}"`)
      for (const o of dependents) db.exec(o.sql)
    })()
  } finally {
    db.pragma('foreign_keys = ON')
  }
}

// A previous release may carry either (or both) old CHECK constraints. Inspect the
// actual schema and rebuild once, preserving dependent triggers, indexes and views.
function widenLeadChecks(db: Database.Database): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'leads'").get() as { sql: string } | undefined
  if (!row) return
  const updated = row.sql.replace('length(why) <= 300)', 'length(why) <= 600)')
    .replace("event_date_proof IN ('page_bound','ats_structured')", "event_date_proof IN ('page_bound','ats_structured','page_structured')")
  if (updated === row.sql) return
  if (db.inTransaction) throw new Error('The lead proof migration must run outside an enclosing transaction')
  // SQLite may have quoted the table name on a previous rename.
  const widened = updated.replace(/^CREATE TABLE (?:"leads"|leads)(?=\s*\()/i, 'CREATE TABLE leads_new')
  rebuildTablePreservingDependents(db, 'leads', widened, 'INSERT INTO leads_new SELECT * FROM leads')
}

export function createJob(db: Database.Database, userId: string, input: ScanInput & { id?: string }, runBudget: string | null = null): string {
  const id = input.id ?? randomBytes(12).toString('hex')
  db.prepare('INSERT INTO scan_jobs (id, user_id, business_name, industry, location, run_budget) VALUES (?, ?, ?, ?, ?, ?)').run(
    id, userId, input.business_name, input.industry, input.location, runBudget,
  )
  return id
}

// icp is submitted JSON; presence does not prove human review or approval. null means infer it when the job runs.
// icp_inferred: 2 = request-derived target, 0 = explicit reviewed submission, 3 = carried raw (an
// autosaved, restored or repeated profile, NOT a review). 3 is durable: a reload or repeat reads it back as
// 'carried' and never promotes. Legacy 0 rows predate this distinction and are NOT proof of review either.
function requestedQueryPlace(icp: string | null | undefined, query: string): string {
  let wherePresent = false
  try {
    const where = (JSON.parse(icp ?? 'null') as { where?: unknown } | null)?.where
    wherePresent = Array.isArray(where) && where.some(x => typeof x === 'string' && x.trim().length > 0 && x.trim() !== '-')
  } catch { /* absent ICP */ }
  return wherePresent ? '-' : placeTerms([], query, '')[0]?.slice(0, 100) || '-'
}

export function createQueryJob(db: Database.Database, userId: string, input: QueryInput): string {
  const id = input.id ?? randomBytes(12).toString('hex')   // a caller may fix the id first (a trial reservation is linked to it before the job exists)
  // run_budget is part of the INSERT, so a job is never visible to the runner without its budget.
  const reviewedOffer = (input.offer ?? '').replace(/\s+/g, ' ').trim().slice(0, 150) || null
  const offer = reviewedOffer ?? input.inheritedOffer ?? null
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, icp, icp_inferred, sources, seller, offer, offer_set_at, watch_id, run_budget) VALUES (?, ?, ?, '(from request)', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    id, userId, input.query.slice(0, 150) || '-', requestedQueryPlace(input.icp, input.query), input.query, input.icp ?? null, input.icp && !isCarryStub(input.icp) ? queryProfileOrigin(input) : null, input.sources ?? null, (input.seller ?? '').trim().slice(0, 300) || null, offer, reviewedOffer ? Math.floor(Date.now() / 1000) : null, input.watchId ?? null, input.runBudget ?? null,
  )
  return id
}

// Strict local execution is fenced at the SQLite storage boundary, even on rollback.
const pin = (when: 'OLD' | 'NEW') => `COALESCE(json_extract(CASE WHEN json_valid(${when}.run_budget) THEN ${when}.run_budget ELSE '{}' END, '$.execution'), '') = '${QA_LOCAL_EXECUTION}'`

function migrateStrictLocalPin(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS strict_local_pin_insert BEFORE INSERT ON scan_jobs
    WHEN ${pin('NEW')}
    BEGIN SELECT RAISE(ABORT, 'strict execution pin must be claimed atomically'); END;

    CREATE TRIGGER IF NOT EXISTS strict_local_pin_budget BEFORE UPDATE OF run_budget ON scan_jobs
    WHEN ((${pin('OLD')}) AND OLD.run_budget IS NOT NEW.run_budget)
      OR (NOT (${pin('OLD')}) AND (${pin('NEW')}) AND NOT (
        OLD.status = 'pending' AND OLD.attempts = 0 AND NEW.status = 'running'
        AND NEW.attempts = 1 AND NEW.claimed_at IS NOT NULL
        AND COALESCE(json_extract(NEW.run_budget, '$.provider_policy'), '') = '${QA_CLAUDE_ONLY}'
      ))
    BEGIN SELECT RAISE(ABORT, 'strict execution pin is immutable or was not atomically claimed'); END;

    CREATE TRIGGER IF NOT EXISTS strict_local_pin_handback BEFORE UPDATE OF status ON scan_jobs
    WHEN OLD.status = 'running' AND NEW.status = 'pending' AND (${pin('OLD')})
    BEGIN
      UPDATE scan_jobs SET status = 'failed', claimed_at = NULL,
        finished_at = CAST(strftime('%s','now') AS INTEGER),
        error = CASE WHEN EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = OLD.id AND c.status = 'reserved')
                    THEN 'accounting_uncertain' ELSE 'timeout' END
      WHERE id = OLD.id AND status = 'running' AND attempts = OLD.attempts;
      SELECT RAISE(IGNORE);
    END;
  `)
}
// Call from the same immediate transaction that inserts, funds and estimates this job.
// The transient ordinary pending row is never visible outside that transaction.
export function pinAdmittedStrictJob(db: Database.Database, tenant: string, id: string, raw: string | null): Job {
  if (!db.inTransaction || !qaClaudeOnlyJob(raw)) throw new Error('strict local admission fence is unavailable')
  // Install the SQLite-only fence before committing its first pin. SQLite rolls back both DDL and the job
  // together if admission fails. Ordinary bootstrap and PostgreSQL generation never need this fence.
  migrateStrictLocalPin(db)
  const pinned = JSON.stringify({ ...JSON.parse(raw!), execution: QA_LOCAL_EXECUTION })
  const claimed = db.prepare(`UPDATE scan_jobs
    SET status='running', attempts=1, claimed_at=?, run_budget=?
    WHERE id=? AND user_id=? AND status='pending' AND attempts=0 AND run_budget=?
      AND (funded_by='trial' OR user_id IN (SELECT tenant_id FROM tenant_llm_keys))
    RETURNING id,user_id,business_name,industry,location,attempts,query,icp,sources,funded_by,seller,watch_id,csv_domain,run_budget,spend_reserved_usd`)
    .get(Math.floor(Date.now() / 1000), pinned, id, tenant, raw) as Job | undefined
  if (!claimed || !qaPinnedLocalJob(claimed.run_budget)) throw new Error('strict local admission could not claim the new job')
  return claimed
}

// The tenant's most recent query scan - feeds the "your profile is still here" restore on the leads page.
export function latestQueryJob(db: Database.Database, userId: string): { query: string | null; icp: string | null; icp_inferred: number | null } | undefined {
  return db.prepare('SELECT query, icp, icp_inferred FROM scan_jobs WHERE user_id = ? AND query IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1').get(userId) as { query: string | null; icp: string | null; icp_inferred: number | null } | undefined
}

// Jobs stuck in 'running' past the timeout go back to 'pending' for another
// attempt, or to 'failed' after MAX_ATTEMPTS. A job holding ANY paid call still 'reserved', from any attempt (reserved, never settled: the
// vendor may have billed it) is NOT retried: it fails closed as 'accounting_uncertain' rather than bill the same calls again. Called on reads, so no cron needed.
// Exported so tests build the parked shape through the PRODUCTION step (a hand-seeded row proves nothing about this code).
export function parkPendingReservedJobs(db: Database.Database): void {
  // A PENDING row with a reserved (possibly billed) call (pre-#594 shape): legal pending->running step first
  // (claimed_at = 0, attempts unchanged: no executor ever runs); reapStaleRunningJobs below ends it accounting_uncertain.
  sqliteTransaction(db, parkPendingReservedStep)
}
import { RELEASE_CREATION_RESERVE_SQL, RELEASE_REFUSAL_RESERVE_SQL, SETTLE_REAPED_TRIAL_SQL } from '../billing/trial-reap.ts'
import { reportReapedScans } from './failure-report.ts'
// #1036: a staging real-company check (lib/scan/real-company-check.ts) is inserted 'running' with no claim and finishes within its
// 60 s crawl deadline. One still 'running' after STAGING_CHECK_DEAD_S lost its process (a restart mid-crawl): it is failed here, so
// it stops counting as an active scan and can be removed. Never re-queued (it is not a scan a worker may run).
export const STAGING_CHECK_DEAD_S = 180
export const REAP_STAGING_CHECKS_SQL = "UPDATE scan_jobs SET status = 'failed', error = 'staging_check_interrupted', finished_at = ? WHERE status = 'running' AND business_name = 'dazl real-company Find work email check (staging test)' AND industry = 'staging check' AND location = 'staging check' AND claimed_at IS NULL AND created_at < ?"
export function reapStaleRunningJobs(db: Database.Database): void {
  const now = Math.floor(Date.now() / 1000), cutoff = now - STALE_RUNNING_S
  const reaped = sqliteTransaction(db, t => reapExpiredStep(t, MAX_ATTEMPTS, now, cutoff))
  reportReapedScans(reaped) // GetFoolish/dazl-qa#32: a scan the reaper ended is reported as the runner reports its own endings
  db.prepare(REAP_STAGING_CHECKS_SQL).run(Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000) - STAGING_CHECK_DEAD_S)
  try { db.prepare(SETTLE_REAPED_TRIAL_SQL).run(Math.floor(Date.now() / 1000)); db.prepare(RELEASE_CREATION_RESERVE_SQL).run(); db.prepare(RELEASE_REFUSAL_RESERVE_SQL).run() } catch { /* no trial table in this store */ } // a trial scan the reaper just failed is settled (its free scan is given back if interrupted)
}
export function reapStaleJobs(db: Database.Database): void {
  parkPendingReservedJobs(db)
  reapStaleRunningJobs(db)
}

// The price estimate saved when the scan was started, with the job's reservation; null estimate for a scan started before this existed.
export function jobCost(db: Database.Database, userId: string, id: string): { estimate: string | null; reserved_usd: number | null } {
  try { const r = db.prepare('SELECT estimate, spend_reserved_usd FROM scan_jobs WHERE id = ? AND user_id = ?').get(id, userId) as { estimate: string | null; spend_reserved_usd: number | null } | undefined; return { estimate: r?.estimate ?? null, reserved_usd: r?.spend_reserved_usd ?? null } } catch { return { estimate: null, reserved_usd: null } }
}
export function getJob(db: Database.Database, userId: string, id: string) {
  reapStaleJobs(db)
  const job = db
    .prepare('SELECT id, status, error, query, icp, icp_inferred, created_at, claimed_at, attempts, finished_at, candidates, verified, needs_review, dropped, drop_reasons, industry, location, enrich_started_at, enrich_finished_at FROM scan_jobs WHERE id = ? AND user_id = ?')
    .get(id, userId) as { id: string; status: string; error: string | null; query: string | null; icp: string | null; icp_inferred: number | null; created_at: number; claimed_at: number | null; attempts: number; finished_at: number | null; candidates: number | null; verified: number | null; needs_review: number | null; dropped: number | null; drop_reasons: string | null; industry: string | null; location: string | null; enrich_started_at: number | null; enrich_finished_at: number | null } | undefined
  if (!job) return undefined
  const { n } = db.prepare('SELECT count(*) AS n FROM leads WHERE scan_job_id = ?').get(id) as { n: number }
  return { ...job, lead_count: n }
}

export function countActiveJobs(db: Database.Database, userId: string): number {
  // CSV import jobs do not count: a 50-domain batch must not lock the user out of manual scans.
  // A done scan that is still enriching (contacts / people / fit) is active too: it is not finished, and a second scan must not start beside it.
  // A just-cancelled scan keeps its slot for CANCEL_HOLD_S: its in-flight provider phase cannot be interrupted
  // and may still be running, so freeing the slot at once would let a user stack paid work.
  const holdFrom = Math.floor(Date.now() / 1000) - CANCEL_HOLD_S
  return (db.prepare(`SELECT count(*) AS n FROM scan_jobs WHERE user_id = ? AND csv_domain IS NULL AND (status IN ('pending','running') OR (status = 'done' AND enrich_started_at IS NOT NULL AND enrich_finished_at IS NULL AND enrich_started_at > CAST(strftime('%s','now') AS INTEGER) - ${ENRICH_STALE_S}) OR (status = 'failed' AND error = 'cancelled' AND finished_at >= ?))`).get(userId, holdFrom) as { n: number }).n
}

// A lead a REQUIRED gate failed on whose review write was rejected still reads verified in leads.review_reason. The gate leaves a marker beside it (lead_enrichments,
// connector 'scan:gate', kind 'gate_failed'); every user-facing read of the lead row overlays it, so a held lead is never shown as verified. A store without the
// enrichments table reads the row as stored.
const HELD_MARK = "EXISTS (SELECT 1 FROM lead_enrichments h WHERE h.lead_id = l.id AND h.connector = 'scan:gate' AND h.kind = 'gate_failed')"
export const HELD_REASON = 'sales_hiring_check_failed'
const withHeld = (sql: string, plain: string, overlaid: string) => ({ held: sql.replace(plain, overlaid), plain: sql })
const HELD_REVIEW = `CASE WHEN l.review_reason IS NULL AND ${HELD_MARK} THEN '${HELD_REASON}' ELSE l.review_reason END AS review_reason`
const HELD_CONF = `CASE WHEN l.review_reason IS NULL AND ${HELD_MARK} THEN NULL ELSE l.confidence END AS confidence`
function allWithHeldFallback(db: Database.Database, sql: { held: string; plain: string }, params: unknown[]) {
  try { return db.prepare(sql.held).all(...params) } catch (e) { if (!/no such table/i.test(e instanceof Error ? e.message : '')) throw e; return db.prepare(sql.plain).all(...params) }
}

// The Home window and a single scan must apply their per-scan limit in the same order, before hiding any rows.
export const LEAD_RANK_ORDER = '(l.fit IS NULL), l.fit DESC, l.action DESC, (l.confidence IS NULL), l.confidence DESC, l.score DESC, l.created_at DESC, l.insert_seq'

// Ranked: scored leads first by ICP fit, then intent, actionability and evidence confidence.
// Low-fit scored leads (fit <= 1) are hidden unless includeHidden - they stay in the scan.
export function listLeads(db: Database.Database, userId: string, jobId: string, limit = 200, includeHidden = false) {
  const plain =
      `SELECT l.id, l.scan_job_id, l.name, l.company, l.contact, l.signal, l.source_url, l.score, l.created_at,
l.evidence_excerpt, l.event_date, l.event_date_proof, l.event_date_proof_note, l.signal_kind, l.date_status, l.retrieved_at, l.confidence, l.review_reason, l.company_domain,
l.human_confirmed_at, l.human_confirmed_from, l.source_kind, l.quarantined_at, l.quarantine_reason, l.evidence_origin, l.own_fetch_failure, l.evidence_copy_sha256, l.evidence_copy_id, l.evidence_purged_at, l.timing_note, l.published_at,
         l.fit, l.intent, l.action, l.why, l.signals, l.icp_match, l.watch_new, l.seen_before, l.stage
       FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
       WHERE j.id = ? AND j.user_id = ? ${includeHidden ? '' : 'AND (l.fit IS NULL OR l.fit > 1)'}
       ORDER BY ${LEAD_RANK_ORDER} LIMIT ?`
  return allWithHeldFallback(db, withHeld(plain, 'l.confidence, l.review_reason,', `${HELD_CONF}, ${HELD_REVIEW},`), [jobId, userId, Math.min(limit, 500)])
}

export function countHiddenLeads(db: Database.Database, userId: string, jobId: string): number {
  return (db.prepare('SELECT count(*) AS n FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE j.id = ? AND j.user_id = ? AND l.fit IS NOT NULL AND l.fit <= 1').get(jobId, userId) as { n: number }).n
}

// Cross-scan dedupe: flag leads whose company already appeared in one of the user's EARLIER
// jobs (by company domain, else normalized company name). Repeat and watch runs re-surface the
// same companies; the flag lets the UI tuck them behind a toggle instead of showing them as fresh.
export function markSeenBefore(db: Database.Database, userId: string, jobId: string, keyOf: (company: string) => string): number {
  const job = db.prepare('SELECT created_at, rowid AS r FROM scan_jobs WHERE id = ? AND user_id = ?').get(jobId, userId) as { created_at: number; r: number } | undefined
  if (!job) return 0
  const prior = db.prepare('SELECT l.id, l.company, l.company_domain, j.rowid AS jr FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE j.user_id = ? AND j.rowid < ? AND l.review_reason IS NULL').all(userId, job.r) as { id: string; company: string; company_domain: string | null }[]
  if (prior.length === 0) return 0
  const mine = db.prepare('SELECT id, company, company_domain FROM leads WHERE scan_job_id = ? AND review_reason IS NULL').all(jobId) as { id: string; company: string; company_domain: string | null }[]
  const identities = new CompanyIdentities()
  const observe = (row: typeof prior[number]) => identities.observe(keyOf(row.company ?? ''), row.company_domain, row.id)
  const before = prior.map(observe), current = mine.map(observe)
  const seen = new Set(before.map(key => identities.resolve(key)))
  const mark = db.prepare('UPDATE leads SET seen_before = 1 WHERE id = ?')
  let n = 0
  for (const [index, key] of current.entries()) {
    const identity = identities.resolve(key)
    if (identity !== null && seen.has(identity)) { mark.run(mine[index].id); n++ }
  }
  return n
}

export function latestJobId(db: Database.Database, userId: string): string | undefined {
  return (db.prepare('SELECT id FROM scan_jobs WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(userId) as { id: string } | undefined)?.id
}

// History list for the leads page: the tenant's own past scans, newest first, one row per job.
// Explicit selection only - the UI links each row to /app/leads?job_id=<id>; nothing autoselects.
export interface JobSummary {
  id: string
  status: string
  error: string | null
  query: string | null
  business_name: string
  industry: string
  location: string
  csv_domain: string | null
  created_at: number
  finished_at: number | null
  candidates: number | null
  verified: number | null
  needs_review: number | null
  dropped: number | null
  lead_count: number
  enrich_started_at?: number | null
  enrich_finished_at?: number | null
}
export function listJobs(db: Database.Database, userId: string, limit = 20): JobSummary[] {
  return db
    .prepare(
      `SELECT j.id, j.status, j.error, j.query, j.business_name, j.industry, j.location, j.csv_domain, j.created_at, j.finished_at,
              j.candidates, j.verified, j.needs_review, j.dropped, j.enrich_started_at, j.enrich_finished_at,
              (SELECT count(*) FROM leads l WHERE l.scan_job_id = j.id) AS lead_count
       FROM scan_jobs j
       WHERE j.user_id = ?
       ORDER BY j.created_at DESC, j.rowid DESC LIMIT ?`,
    )
    .all(userId, limit) as JobSummary[]
}

// CSV export: every lead the tenant can see (hidden fit<=1 rows excluded unless
// includeHidden), across one job or all of their jobs, newest first. Read-only.
// Fixture provenance is the structured source_kind = 'test' classification: the
// fixture inserters set it at insert and migrateScan backfills older rows via the
// job-level 'test only' industry/location marker. No business-name matching, so a
// genuine company whose name happens to contain '(test only)' is never hidden.
// The export defaults to real rows only; includeFixtures is the explicit opt-in for
// verification workflows. Nothing is deleted - every row stays in the database.
// Same-second ties in insertion order (insert_seq), as the Db store (store-db.ts): never the query plan's order, which an index
// such as leads (scan_job_id, created_at) (#1040) changes.
export function exportLeads(db: Database.Database, userId: string, jobId?: string, limit = 5000, includeFixtures = false) {
  const plain =
      `SELECT l.id AS lead_id, l.scan_job_id AS job_id, l.company, l.name, l.contact, l.signal, l.why, l.source_url,
              l.fit, l.intent, l.action, l.score, l.confidence, l.event_date, l.date_status, l.review_reason,
              l.event_date_proof, l.signal_kind, l.source_kind, j.query AS job_query, j.icp AS job_icp,
              l.human_confirmed_from, l.evidence_excerpt, l.evidence_origin, l.own_fetch_failure, l.evidence_purged_at, l.timing_note, l.published_at, l.created_at
       FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
       WHERE j.user_id = ? ${jobId ? 'AND j.id = ?' : ''} AND (l.fit IS NULL OR l.fit > 1) AND l.quarantined_at IS NULL
       ${includeFixtures ? '' : "AND (l.source_kind IS NULL OR l.source_kind != 'test')"}
       ORDER BY l.created_at DESC, l.insert_seq LIMIT ?`
  return allWithHeldFallback(db, withHeld(plain.replace('l.score, l.confidence, l.event_date, l.date_status, l.review_reason,', 'l.score, l.confidence, l.event_date, l.date_status, l.review_reason,'), 'l.confidence, l.event_date, l.date_status, l.review_reason,', `${HELD_CONF}, l.event_date, l.date_status, ${HELD_REVIEW},`), jobId ? [userId, jobId, limit] : [userId, limit])
}


// kept_leads: the search had saved leads when it was stopped, so it finished as done ('stopped_early') and keeps them.
export const STOPPED_EARLY = 'stopped_early'
export type CancelResult = { ok: true; was_running: boolean; kept_leads?: number } | { ok: false; reason: 'not_found' | 'already_finished' | 'not_cancellable' }

// Stop-requested, not provider-stopped. This only moves the job to its terminal failed
// state ('cancelled'). Every later write by the runner is fenced on status='running' AND
// attempts=?, so a late result is rejected and the stale reaper cannot re-claim it. An
// already-awaited provider call is NOT interrupted and may still be billed.
// Quota: a cancelled job keeps its monthly/trial charge (plans.ts and trial.ts only refund genuine failures),
// because provider work may already have been billed. No schema change: pending jobs take the legal pending->running->failed path in one transaction.
export function cancelJob(db: Database.Database, userId: string, id: string, now = Math.floor(Date.now() / 1000)): CancelResult {
  return db.transaction((): CancelResult => {
    const j = db.prepare('SELECT status, csv_domain FROM scan_jobs WHERE id = ? AND user_id = ?').get(id, userId) as { status: string; csv_domain: string | null } | undefined
    if (!j) return { ok: false, reason: 'not_found' }
    if (j.status === 'done' || j.status === 'failed') return { ok: false, reason: 'already_finished' }
    if (j.csv_domain !== null) return { ok: false, reason: 'not_cancellable' }
    const wasRunning = j.status === 'running'
    if (!wasRunning) db.prepare("UPDATE scan_jobs SET status='running', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND status='pending'").run(now, id)
    // Owner rule 2026-12-12: a search stopped after it saved leads is a finished search with a partial result, never a failed one.
    const kept = (db.prepare('SELECT count(*) AS n FROM leads WHERE scan_job_id = ?').get(id) as { n: number }).n
    const r = kept > 0
      ? db.prepare("UPDATE scan_jobs SET status='done', error='stopped_early', claimed_at=NULL, finished_at=?, enrich_finished_at = CASE WHEN enrich_started_at IS NOT NULL AND enrich_finished_at IS NULL THEN ? ELSE enrich_finished_at END WHERE id = ? AND user_id = ? AND status='running'").run(now, now, id, userId)
      : db.prepare("UPDATE scan_jobs SET status='failed', error='cancelled', claimed_at=NULL, finished_at=? WHERE id = ? AND user_id = ? AND status='running'").run(now, id, userId)
    return r.changes === 1 ? { ok: true, was_running: wasRunning, ...(kept > 0 ? { kept_leads: kept } : {}) } : { ok: false, reason: 'already_finished' }
  }).immediate()
}

// Called only in the existing atomic scan-admission transaction. This raw write stays at that legacy boundary;
// intelligence retrieval and standalone persistence use Db and the same SQL on both engines.
export function captureSellerDecisions(db: Database.Database, rows: SellerDecision[]): void {
  for (const r of rows) db.prepare(SELLER_DECISION_INSERT).run(...sellerDecisionArgs(r))
}
