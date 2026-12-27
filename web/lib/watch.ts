// Watch scans: a saved query + ICP re-run weekly (#1042: the repeat dazl creates for a new account's first play re-runs
// daily, with the free plan's daily cap, lib/play-cadence.ts; #2591: every watch does with DAZL_DAILY_RUNS=1). Design
// approved by the repo owner on 2026-10-21:
// - every run counts against the monthly scan quota
// - never trial-funded: a watch with no user key pauses, it never touches the operator key
// - max 3 active watches per user
// - dated, named signals are new by person and source; other leads retain the company-level alert identity
// - results surface in-app only
// On the Db layer (SQLite or Postgres), except markWatchLeads: the scan runner still calls it on the raw handle.
import type Database from 'better-sqlite3'
import { sqliteDb, type Db, type Tx, type TxBody } from './db/client.ts'
import { randomBytes } from 'node:crypto'
import { countActiveJobs, countActiveJobsStep, queryJobStep } from './scan/store-db.ts'
import { readHasKey } from './llm/key-store.ts'
import { readScanQuota } from './plans.ts'
import { trialQaExempt } from './billing/trial-budget.ts'
import { scheduledRunWaits } from './scan/waiting-list.ts'
import { scheduledPlayOffer } from './scan/play-offer.ts'
import { admitTrialRun, isFirstPlayRepeat, isFirstPlayRepeatStep, lockScanAdmission, markTrialJobStep, releaseTrialRun, trialFunder, trialPauseReason, type TrialRun } from './play-funding.ts'
import { LeaseLost, StaleLeaseWrite } from './shared/lease.ts'
import { captureError } from './ops/errors.ts'
import { alertKeysOf, migrateMonitorEvents } from './monitor-events.ts'
import { ALERT_ROW_SQL, alertHolderStep, alertKindOf, claimAlertStep, heldElsewhere, holderOf, learnAlertKeysStep, lockAlertsStep, migratePlayAlerts, seedPlayAlertsStep, seedSignalAlertsStep, VISIBLE_LEAD, type PlayAlert } from './play-alerts.ts'
import { cappedRunBudget, dailyRunsOn, DAY_S, PLAY_SKIPPED, freeCapApplies, FREE_DAILY_RUNS, scansTodayStep, skipNotice, skipWatchRunStep, watchIntervalS, WEEK_S } from './play-cadence.ts'
import { reviewedWatchTime } from './play-preview.ts'
import { watchSignalFreshness, watchSignalKey } from './discover/watch-signal.ts'

export const MAX_WATCHES = 3

export function migrateWatch(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS watches (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    query       TEXT NOT NULL,
    icp         TEXT NOT NULL,
    active      INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER NOT NULL,
    last_run_at INTEGER,
    paused_reason TEXT,
    created_at  INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
  )`)
  // Optional per-run budget (lib/scan/run-budget.ts), applied to EACH weekly run's job. It bounds one run, not the watch in total.
  if (!(db.prepare('PRAGMA table_info(watches)').all() as { name: string }[]).some(c => c.name === 'run_budget')) db.exec('ALTER TABLE watches ADD COLUMN run_budget TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS watches_due ON watches (active, next_run_at)')
  db.exec(`CREATE TABLE IF NOT EXISTS watch_seen (
    watch_id   TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
    seen_key   TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    PRIMARY KEY (watch_id, seen_key)
  )`)
  migratePlayAlerts(db)
  migrateMonitorEvents(db)   // #883: the once-per-account backfill of the alert record also reads the monitors' alerts
}

export interface Watch { run_budget?: string | null; id: string; user_id: string; query: string; icp: string; active: number; next_run_at: number; last_run_at: number | null; paused_reason: string | null; created_at: number }

const nowS = () => Math.floor(Date.now() / 1000)

export type WatchRefusal = { error: string; code: 'watch_limit' | 'watch_duplicate' | 'watch_preview_changed' }
const limitMsg = () => `You already have ${MAX_WATCHES} active ${dailyRunsOn() ? 'daily plays' : 'weekly watches'}. Pause or delete one first.`
const PREVIEW_CHANGED: WatchRefusal = { error: 'The next run time changed. Open the preview again.', code: 'watch_preview_changed' }
const DUPE_MSG = 'You are already watching that search.'

// The one activation check (#905), used by create and resume: run inside the transaction that activates the watch.
// On Postgres a per-tenant advisory lock orders concurrent creates/resumes (and runs across instances); SQLite's tx is
// synchronous from BEGIN to COMMIT, so the check and the write cannot interleave with another request.
function* activationCheck(t: Tx, userId: string, query: string, exceptId: string | null): TxBody<WatchRefusal | null> {
  if (t.kind === 'pg') yield* t.get("SELECT pg_advisory_xact_lock(hashtextextended('watch_activate:' || ?, 0)) AS x", [userId])
  const others = yield* t.all<{ id: string; query: string }>('SELECT id, query FROM watches WHERE user_id = ? AND active = 1', [userId])
  const live = others.filter(w => w.id !== exceptId)
  if (live.length >= MAX_WATCHES) return { error: limitMsg(), code: 'watch_limit' }
  if (live.some(w => w.query === query)) return { error: DUPE_MSG, code: 'watch_duplicate' }
  return null
}

export async function createWatch(db: Db, userId: string, query: string, icp: string, runBudget: string | null = null, now = nowS(), reviewedNextRun?: number): Promise<{ watch?: Watch; error?: string; code?: WatchRefusal['code'] }> {
  const scheduled = reviewedWatchTime(now, watchIntervalS(false), reviewedNextRun)
  if (scheduled === null) return PREVIEW_CHANGED
  const stored = query.slice(0, 600)
  const id = randomBytes(12).toString('hex')
  const refused = await db.tx(function* (t) {
    const no = yield* activationCheck(t, userId, stored, null)
    if (no) return no
    yield* t.run('INSERT INTO watches (id, user_id, query, icp, next_run_at, run_budget) VALUES (?, ?, ?, ?, ?, ?)', [id, userId, stored, icp, scheduled, runBudget])
    return null
  })
  if (refused) return refused
  return { watch: await db.get<Watch>('SELECT * FROM watches WHERE id = ? AND user_id = ?', [id, userId]) }
}

export async function listWatches(db: Db, userId: string) {
  // created_at is whole seconds: id breaks ties so watches made in the same second always list in the same order
  const rows = await db.all<Watch>('SELECT * FROM watches WHERE user_id = ? ORDER BY created_at DESC, id DESC', [userId])
  return Promise.all(rows.map(async w => {
    // the watch's own jobs only (scan_jobs.user_id), newest first; same-second ties in insertion order
    const last = await db.get<{ id: string; status: string; finished_at: number | null }>('SELECT id, status, finished_at FROM scan_jobs WHERE watch_id = ? AND user_id = ? ORDER BY created_at DESC, insert_seq DESC LIMIT 1', [w.id, userId])
    const newCount = last ? Number((await db.get<{ n: number }>(`SELECT count(*) AS n FROM leads l WHERE l.scan_job_id = ? AND l.watch_new = 1 AND ${VISIBLE_LEAD}`, [last.id]))!.n) : 0
    // #1042: the automatic repeat of the account's first play (lib/play-repeat.ts: its only job older than the watch)
    const auto = !!(await db.get('SELECT 1 AS x FROM scan_jobs WHERE watch_id = ? AND user_id = ? AND created_at < ? LIMIT 1', [w.id, userId, w.created_at]))
    const every = watchIntervalS(auto)
    // #1042: a run the free plan's daily cap skipped, until the play runs again (lib/play-cadence.ts)
    // shown only while the play's next run is still the one that skip set: a resume (or any other reschedule) retires it
    const skip = every === DAY_S && w.active === 1 ? await skipNotice(db, userId, { id: w.id, last_run_at: w.last_run_at == null ? null : Number(w.last_run_at) }) : null
    const skipped = skip && skip.next_run_at === Number(w.next_run_at) ? skip : null
    return { id: w.id, query: w.query, icp: JSON.parse(w.icp) as unknown, active: w.active === 1, next_run_at: w.next_run_at, last_run_at: w.last_run_at, paused_reason: w.paused_reason, last_job_id: last?.id ?? null, last_status: last?.status ?? null, new_leads: newCount, auto, interval_s: every, skipped }
  }))
}

// true when done, false when the watch is not this tenant's, or a refusal when resuming would break the active cap or
// duplicate an active query. A refused resume leaves the watch paused with its reason and schedule untouched; resuming
// an already-active watch is a no-op that keeps its next_run_at.
export async function watchAction(db: Db, userId: string, id: string, action: 'pause' | 'resume' | 'delete', now = nowS(), reviewedNextRun?: number): Promise<boolean | WatchRefusal> {
  if (action === 'delete') return (await db.run('DELETE FROM watches WHERE id = ? AND user_id = ?', [id, userId])).changes === 1
  if (action === 'pause') return (await db.run('UPDATE watches SET active = 0, paused_reason = NULL WHERE id = ? AND user_id = ?', [id, userId])).changes === 1
  return db.tx(function* (t): TxBody<boolean | WatchRefusal> {
    // lock first, then read the watch, so a concurrent resume of the same or a sibling watch is seen
    if (t.kind === 'pg') yield* t.get("SELECT pg_advisory_xact_lock(hashtextextended('watch_activate:' || ?, 0)) AS x", [userId])
    const w = yield* t.get<{ query: string; active: number; next_run_at: number }>('SELECT query, active, next_run_at FROM watches WHERE id = ? AND user_id = ?', [id, userId])
    if (!w) return false
    if (w.active === 1) return reviewedNextRun === undefined || reviewedNextRun === Number(w.next_run_at) ? true : PREVIEW_CHANGED
    const no = yield* activationCheck(t, userId, w.query, id)
    if (no) return no
    // the next run is one of the play's own intervals away: a day for the first play's repeat, a week otherwise
    const every = watchIntervalS(yield* isFirstPlayRepeatStep(t, userId, id))
    const scheduled = reviewedWatchTime(now, every, reviewedNextRun)
    if (scheduled === null) return PREVIEW_CHANGED
    return (yield* t.run('UPDATE watches SET active = 1, paused_reason = NULL, next_run_at = ? WHERE id = ? AND user_id = ? AND active = 0', [scheduled, id, userId])).changes === 1
  })
}

// The domain (or normalized company name) is the identity a watch remembers.
export function seenKey(company: string, domain: string | null): string {
  if (domain) return domain.toLowerCase()
  return company.toLowerCase().replace(/[^a-z0-9]/g, '')
}

// After a watch run finishes, remember its leads and flag new ones. A dated named signal uses its person and source;
// other leads retain the company-level key. The alert claim is made later, in the transaction that sends the mail.
const WATCH_LEADS_SQL = 'SELECT id, company, company_domain, name, source_url, event_date, event_date_proof FROM leads WHERE scan_job_id = ? ORDER BY id'
const WATCH_RUN_SQL = 'SELECT created_at FROM scan_jobs WHERE id = ? AND watch_id = ?'
const PREVIOUS_WATCH_RUN_SQL = `SELECT p.created_at FROM scan_jobs p JOIN scan_jobs j ON j.id = ? AND j.watch_id = ? AND j.user_id = p.user_id
  WHERE p.watch_id = j.watch_id AND p.status = 'done' AND (p.created_at < j.created_at OR (p.created_at = j.created_at AND p.insert_seq < j.insert_seq))
  ORDER BY p.created_at DESC, p.insert_seq DESC LIMIT 1`
const WATCH_SEEN_SQL = 'SELECT seen_key FROM watch_seen WHERE watch_id = ?'
const WATCH_TENANT_SQL = 'SELECT user_id FROM watches WHERE id = ?'
const MARK_NEW_SQL = 'UPDATE leads SET watch_new = 1 WHERE id = ?'
// only the primary key can conflict here (the watch id is the caller's, from a live watch), as with INSERT OR IGNORE
const REMEMBER_SQL = 'INSERT INTO watch_seen (watch_id, seen_key) VALUES (?, ?) ON CONFLICT (watch_id, seen_key) DO NOTHING'
type WatchLead = { id: string; company: string; company_domain: string | null; name: string | null; source_url: string | null; event_date: string | null; event_date_proof: string | null }
type RunTime = { created_at: number }
const signalAlertKeys = (lead: WatchLead) => {
  const key = watchSignalKey(lead)
  return key ? { domainKey: null, nameKey: key } : alertKeysOf(lead)
}
// A signal listed twice in one run counts once; same-company leads still each count (they carry different signals).
const freshLeads = (leads: WatchLead[], seen: ReadonlySet<string>, run: RunTime | undefined, previous: RunTime | undefined) => { const runSignals = new Set<string>(); return leads.map(l => {
  const companyKey = seenKey(l.company, l.company_domain), signalKey = watchSignalKey(l)
  const signalFresh = run ? watchSignalFreshness(l, seen, previous == null ? null : Number(previous.created_at), Number(run.created_at)) : null
  const key = signalKey ?? companyKey
  const repeatInRun = signalKey != null && runSignals.has(signalKey)
  if (signalKey) runSignals.add(signalKey)
  const fresh = repeatInRun ? false : signalFresh ?? (!!companyKey && !seen.has(companyKey))
  return { id: l.id, key, companyKey, keys: signalAlertKeys(l), fresh }
}) }
export function markWatchLeads(db: Database.Database, watchId: string, jobId: string): number {
  const leads = db.prepare(WATCH_LEADS_SQL).all(jobId) as WatchLead[]
  const seen = new Set((db.prepare(WATCH_SEEN_SQL).all(watchId) as { seen_key: string }[]).map(r => r.seen_key))
  const run = db.prepare(WATCH_RUN_SQL).get(jobId, watchId) as RunTime | undefined
  const previous = db.prepare(PREVIOUS_WATCH_RUN_SQL).get(jobId, watchId) as RunTime | undefined
  const tenant = (db.prepare(WATCH_TENANT_SQL).get(watchId) as { user_id: string } | undefined)?.user_id
  // #883: what main mailed before the alert record existed is read in first, once per account (lib/play-alerts.ts). The SQLite
  // transaction runs to its end inside this call (lib/db/client.ts); a failure leaves the record unseeded for the next pass.
  if (tenant) void sqliteDb(db).tx(function* (t) { yield* seedPlayAlertsStep(t, tenant, alertKeysOf); yield* seedSignalAlertsStep(t, tenant) }).catch(e => captureError(e, { source: 'worker', where: 'watch:seed-play-alerts', tenantId: tenant })) // seeded by the next pass (the mail pass seeds before it claims)
  let fresh = 0
  const mark = db.prepare(MARK_NEW_SQL)
  const remember = db.prepare(REMEMBER_SQL)
  const row = db.prepare(ALERT_ROW_SQL)
  const held = (t: string, k: ReturnType<typeof alertKeysOf>) => holderOf(k, k.domainKey ? row.get(t, k.domainKey) as PlayAlert | undefined : null, k.nameKey ? row.get(t, k.nameKey) as PlayAlert | undefined : null, jobId)
  for (const l of freshLeads(leads, seen, run, previous)) {
    if (l.fresh && !(tenant && heldElsewhere(held(tenant, l.keys), jobId))) { mark.run(l.id); fresh++ }
    if (l.key) remember.run(watchId, l.key)
    if (l.companyKey && l.companyKey !== l.key) remember.run(watchId, l.companyKey)
  }
  return fresh
}
// writeWatchLeads as a transaction step (#1042: the first play's repeat remembers that play's own leads in the
// transaction that creates the repeat).
export function* watchLeadsStep(t: Tx, watchId: string, jobId: string): TxBody<number> {
  const leads = yield* t.all<WatchLead>(WATCH_LEADS_SQL, [jobId])
  const seen = new Set((yield* t.all<{ seen_key: string }>(WATCH_SEEN_SQL, [watchId])).map(r => r.seen_key))
  const run = yield* t.get<RunTime>(WATCH_RUN_SQL, [jobId, watchId])
  const previous = yield* t.get<RunTime>(PREVIOUS_WATCH_RUN_SQL, [jobId, watchId])
  const tenant = (yield* t.get<{ user_id: string }>(WATCH_TENANT_SQL, [watchId]))?.user_id
  if (tenant) { yield* lockAlertsStep(t, tenant); yield* seedPlayAlertsStep(t, tenant, alertKeysOf); yield* seedSignalAlertsStep(t, tenant) }
  let fresh = 0
  for (const l of freshLeads(leads, seen, run, previous)) {
    if (l.fresh && !(tenant && heldElsewhere(yield* alertHolderStep(t, tenant, l.keys, jobId), jobId))) { yield* t.run(MARK_NEW_SQL, [l.id]); fresh++ }
    if (l.key) yield* t.run(REMEMBER_SQL, [watchId, l.key])
    if (l.companyKey && l.companyKey !== l.key) yield* t.run(REMEMBER_SQL, [watchId, l.companyKey])
  }
  return fresh
}
export function writeWatchLeads(db: Db, watchId: string, jobId: string): Promise<number> {
  return db.tx(t => watchLeadsStep(t, watchId, jobId))
}

// #883: the claim, made in the transaction that sends the run's mail (lib/play-mail.ts) and nowhere else for a run
// that mails, so a company is held exactly when its mail goes out; the first play's repeat makes it once for that
// play's own results (lib/play-repeat.ts). Each lead this run marked new and the Leads list shows (VISIBLE_LEAD) claims
// its signal or company in the tenant's alert record (lib/play-alerts.ts); a lead another run already holds stops
// being new (watch_new = 0), so the mail and the Plays page's "N new", which both read watch_new, leave it out. A
// hidden (low-fit or quarantined) lead claims nothing. A shown lead that is not new claims nothing either; for
// company-level identities, a new spelling or website is recorded under the existing holder.
// Idempotent: a second pass over the same run keeps what the run holds and clears nothing more. Returns the number of
// leads that stay new. The watch is read through its tenant, under the tenant's claim lock, so a job of another tenant
// or of a play deleted meanwhile claims nothing.
const SHOWN_SQL = `SELECT l.id, l.company, l.company_domain, l.name, l.source_url, l.event_date, l.event_date_proof, l.signal_kind, l.watch_new FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
  WHERE l.scan_job_id = ? AND j.watch_id = ? AND j.user_id = ? AND ${VISIBLE_LEAD} ORDER BY l.score DESC, l.id`
const CLEAR_NEW_SQL = 'UPDATE leads SET watch_new = 0 WHERE id = ?'
type AlertLead = WatchLead & { event_date: string | null; event_date_proof: string | null; signal_kind: string | null; watch_new: number }
export function* claimWatchAlertsStep(t: Tx, watchId: string, jobId: string, now: number): TxBody<number> {
  const tenant = (yield* t.get<{ user_id: string }>(WATCH_TENANT_SQL, [watchId]))?.user_id
  if (!tenant) return 0 // the play was deleted: nothing of it is mailed or listed any more
  yield* lockAlertsStep(t, tenant)
  if (!(yield* t.get('SELECT 1 AS x FROM watches WHERE id = ? AND user_id = ?', [watchId, tenant]))) return 0 // deleted while this waited
  yield* seedPlayAlertsStep(t, tenant, alertKeysOf) // what main mailed before this record existed, once per account
  yield* seedSignalAlertsStep(t, tenant)
  let kept = 0
  for (const l of yield* t.all<AlertLead>(SHOWN_SQL, [jobId, watchId, tenant])) {
    const keys = signalAlertKeys(l)
    if (Number(l.watch_new) !== 1) { yield* learnAlertKeysStep(t, tenant, keys, jobId, now); continue }
    const held = yield* claimAlertStep(t, { tenantId: tenant, keys, playKind: 'watch', playId: watchId, jobId, eventDate: l.event_date ?? null, signalKind: alertKindOf(l), now })
    if (heldElsewhere(held, jobId)) yield* t.run(CLEAR_NEW_SQL, [l.id])
    else {
      if (watchSignalKey(l)) yield* claimAlertStep(t, { tenantId: tenant, keys: alertKeysOf(l), playKind: 'watch', playId: watchId, jobId, eventDate: l.event_date ?? null, signalKind: alertKindOf(l), now })
      kept++
    }
  }
  return kept
}
export function claimWatchAlerts(db: Db, watchId: string, jobId: string, now = nowS()): Promise<number> {
  return db.tx(t => claimWatchAlertsStep(t, watchId, jobId, now))
}

// A step a scheduled run takes first in each of its transactions (the tick's lease fence, lib/shared/lease.ts), so a
// run that lost its lease writes nothing. Without one, the writes are not fenced.
export type Fence = (t: Tx) => TxBody<void>
const noFence: Fence = function* () { /* not fenced */ }

// Due watches -> one scan job each, funded by the user's own key. Never trial-funded, with ONE exception (#1042, owner
// scope 2026-11-11): the repeat dazl creates for a new account's first play may run on the free trial while the existing
// trial caps admit it (lib/play-funding.ts). Otherwise no key, or no quota, pauses the watch with the reason; it never
// falls back to the trial key. A trial the caps refuse pauses it too ('trial_used' once the account's free searches are
// spent), except the global daily ceiling, which leaves it due for a later tick.
// Each watch's writes are one transaction, and only while the watch is still the due one this run read (not paused,
// deleted or already run in between): the job and the watch's next run commit together, or neither does. The account's
// active scans are re-checked inside that transaction under the shared admission lock (lib/play-funding.ts), so a
// "Find leads now" click and this tick never both queue a scan for the account.
//
// #1042 (lib/play-cadence.ts): the first play's repeat runs again a day later (any other watch a week later, or a day
// with DAZL_DAILY_RUNS=1). On the free plan a daily play starts only while the account has started no scan this UTC day;
// otherwise that day's run is skipped (moved to the same time tomorrow, or with DAZL_DAILY_RUNS=1 to the start of the
// next UTC day, with an audit event Home and Plays read), and each trial-funded run carries max_usd $0.30.
// The cap is checked before any trial reservation and again inside the job's transaction, under the admission lock.
// #1042: a first-play repeat created while the cadence was weekly still has its next run up to a week out. Before the
// due watches are read, every such repeat is pulled in to a day after its last run (or now, if that has passed). Only
// auto repeats (lib/play-funding.ts FIRST_PLAY_REPEAT_SQL: a job of the account older than the watch, read on the
// scan_jobs_user index) whose next run is more than a day and an hour away AND that the daily cap has not skipped since
// their last run (audit_events_tenant_at). A run, a resume or a creation sets a daily repeat at most a day and a minute
// ahead; a skip can set it up to two days ahead when the tick is late (lib/play-cadence.ts nextDayRun), and pulling that
// in would only be skipped again on every tick, so a skipped repeat is left on the day its skip chose. A weekly repeat
// created before this change has no skip (skips came with it). Idempotent (a pulled-in repeat no longer matches) and
// fenced like every scheduler write.
// Self-retiring (review on #1114): this is a one-time fix-up, so it only looks at watches created before
// WEEKLY_REPEAT_CUTOFF, and once the cutoff is more than a week and a day in the past it runs no query at all: by then
// every repeat created weekly has run at least once and is daily on its own. Until then it is ONE global UPDATE over the
// active watches due more than a day away (watches_due), each checked with two correlated lookups (scan_jobs_user,
// audit_events_tenant_at), so its cost grows with the number of watches; that is why it retires. The cutoff is a margin
// after this change's deploy: a weekly repeat the old code created after it (a later deploy) is not pulled in, and
// becomes daily after its next run.
export const WEEKLY_REPEAT_CUTOFF = Date.UTC(2026, 10, 20) / 1000 // 2026-11-20 00:00 UTC
const PULL_IN_SQL = `UPDATE watches SET next_run_at = CASE WHEN COALESCE(last_run_at, created_at) + ${DAY_S} > ? THEN COALESCE(last_run_at, created_at) + ${DAY_S} ELSE ? END
  WHERE active = 1 AND next_run_at > ? AND created_at < ?
    AND EXISTS (SELECT 1 FROM scan_jobs j WHERE j.user_id = watches.user_id AND j.created_at < watches.created_at AND j.watch_id = watches.id)
    AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.tenant_id = watches.user_id AND a.at > COALESCE(watches.last_run_at, 0) AND a.action = ? AND a.resource_type = 'watch' AND a.resource_id = watches.id)`
export async function pullInWeeklyRepeats(db: Db, now: number, fence: Fence = noFence, cutoff: number = WEEKLY_REPEAT_CUTOFF): Promise<number> {
  if (now > cutoff + WEEK_S + DAY_S) return 0 // retired: nothing is read or written
  return db.tx(function* (t) { yield* fence(t); return (yield* t.run(PULL_IN_SQL, [now, now, now + DAY_S + 3600, cutoff, PLAY_SKIPPED])).changes })
}

// Before manual pause cleared its reason, an explicit pause and a scheduler pause could leave the same row.
async function clearExemptTrialPauseReasons(db: Db, fence: Fence, env: Record<string, string | undefined>) {
  if (!env.DAZL_TRIAL_QA_EXEMPT?.trim()) return
  const paused = await db.all<{ id: string; user_id: string; email: string }>(`
    SELECT w.id, w.user_id, u.email FROM watches w
    JOIN organizations o ON o.id = w.user_id AND o.kind = 'personal' AND o.created_by = o.id
    JOIN users u ON u.id = o.id
    WHERE w.active = 0 AND w.paused_reason = 'trial_used'`)
  for (const w of paused) {
    if (!trialQaExempt(w.email, env)) continue
    await db.tx(function* (t) {
      yield* fence(t)
      if (!(yield* isFirstPlayRepeatStep(t, w.user_id, w.id))) return
      yield* t.run("UPDATE watches SET paused_reason = NULL WHERE id = ? AND user_id = ? AND active = 0 AND paused_reason = 'trial_used'",
        [w.id, w.user_id])
    })
  }
}

export async function runDueWatches(db: Db, o: { now?: number; fence?: Fence; env?: Record<string, string | undefined>; weeklyCutoff?: number } = {}): Promise<{ ran: number; paused: number; skipped: number }> {
  const now = o.now ?? nowS(), fence = o.fence ?? noFence, env = o.env ?? process.env
  try { await pullInWeeklyRepeats(db, now, fence, o.weeklyCutoff) } catch (e) {
    // a failed pull-in leaves those repeats on their old schedule this tick; it never stops the due runs
    if (e instanceof LeaseLost || e instanceof StaleLeaseWrite) throw e
    captureError(e, { source: 'worker', where: 'watch:pull-in-weekly-repeats' })
  }
  try { await clearExemptTrialPauseReasons(db, fence, env) } catch (e) {
    if (e instanceof LeaseLost || e instanceof StaleLeaseWrite) throw e
    captureError(e, { source: 'worker', where: 'watch:clear-exempt-pause-reason' })
  }
  // #2591: daily plays a free account's cap skipped are all due at the start of the next UTC day; least recently run first
  // makes them take turns (lib/play-cadence.ts)
  const due = await db.all<Watch>(`SELECT * FROM watches WHERE active = 1 AND next_run_at <= ? ORDER BY next_run_at, ${dailyRunsOn(env) ? 'COALESCE(last_run_at, 0), ' : ''}id`, [now])
  let ran = 0, paused = 0, skipped = 0
  for (const w of due) {
    const pause = async (reason: string) => {
      const r = await db.tx(function* (t) { yield* fence(t); return yield* t.run('UPDATE watches SET active = 0, paused_reason = ? WHERE id = ? AND active = 1 AND next_run_at = ?', [reason, w.id, w.next_run_at]) })
      if (r.changes === 1) paused++
    }
    const keyed = await readHasKey(db, w.user_id)
    const funder = keyed ? null : await trialFunder(db, w.user_id, w.id, o.env)
    if (!keyed && !funder) { await pause('no_api_key'); continue }
    if (await scheduledRunWaits(db, w.user_id, keyed, env)) continue
    if (!(await readScanQuota(db, w.user_id)).allowed) { await pause('quota_exceeded'); continue }
    const auto = await isFirstPlayRepeat(db, w.user_id, w.id)
    const capped = await freeCapApplies(db, w.user_id, auto, env)
    // the free plan's daily cap, before anything is reserved: today's run is skipped, not retried every tick
    const capHit = function* (t: Tx): TxBody<boolean> { return capped && (yield* scansTodayStep(t, w.user_id, now)) >= FREE_DAILY_RUNS }
    if (capped) {
      let out: 'run' | 'skipped' | 'gone'
      try {
        out = await db.tx(function* (t) {
          yield* fence(t)
          yield* lockScanAdmission(t, w.user_id)
          if (!(yield* capHit(t))) return 'run' as const
          return (yield* skipWatchRunStep(t, w, now, env)) ? 'skipped' as const : 'gone' as const
        })
      } catch (e) {
        // one account's failed skip (e.g. a tenant being deleted refuses the audit write) never stops the other accounts
        if (e instanceof LeaseLost || e instanceof StaleLeaseWrite) throw e
        captureError(e, { source: 'worker', where: 'watch:daily-cap-skip', tenantId: w.user_id })
        continue
      }
      if (out === 'skipped') skipped++
      if (out !== 'run') continue
    }
    if (await countActiveJobs(db, w.user_id) > 0) continue // a scan is already going; the next tick picks this watch up
    // the offer already confirmed for this play's request (#349), with the snapshot it was confirmed beside
    const play = await scheduledPlayOffer(db, w.user_id, w.query)
    if (play?.offer === null) continue // never spend or advance this watch until the stored choice is repaired
    // the free trial's existing admission, only for the first play's repeat with no key (nothing reserved otherwise)
    let trial: TrialRun | null = null
    if (funder) {
      const a = await admitTrialRun(db, funder, now, o.env)
      if (!a.ok) { const why = trialPauseReason(a.reason, trialQaExempt(funder.email, o.env)); if (why) await pause(why); continue }
      trial = a.run
    }
    let job: string | null = null
    try {
      const out = await db.tx(function* (t): TxBody<string | 'skipped' | null> {
        yield* fence(t)
        yield* lockScanAdmission(t, w.user_id)
        if ((yield* countActiveJobsStep(t, w.user_id)) > 0) return null
        if (yield* capHit(t)) return (yield* skipWatchRunStep(t, w, now, env)) ? 'skipped' : null // a scan started since the check above
        const r = yield* t.run('UPDATE watches SET last_run_at = ?, next_run_at = ? WHERE id = ? AND active = 1 AND next_run_at = ?', [now, now + watchIntervalS(auto, env), w.id, w.next_run_at])
        if (r.changes !== 1) return null
        // $0.30 on dazl's money (a trial-funded run); a run on the account's own key keeps the play's own budget, so it
        // is not excluded from Autopilot or research the way a budgeted run is (lib/scan/runner.ts jobStartsAutopilot)
        const runBudget = capped && trial ? cappedRunBudget(w.run_budget) : w.run_budget ?? null
        const id = yield* queryJobStep(t, w.user_id, { id: trial?.jobId, query: w.query, icp: w.icp, watchId: w.id, runBudget, ...(play ? { offer: play.offer, seller: play.seller ?? undefined } : {}) }, now)
        if (trial) yield* markTrialJobStep(t, w.user_id, id)
        return id
      })
      if (out === 'skipped') skipped++
      else job = out
    } catch (e) {
      // one account's failed run or skip write never stops the other accounts (the trial reservation goes back below)
      if (e instanceof LeaseLost || e instanceof StaleLeaseWrite) throw e
      captureError(e, { source: 'worker', where: 'watch:run-due', tenantId: w.user_id })
    } finally { if (trial && !job) await releaseTrialRun(db, w.user_id, trial) } // refused or threw: the attempt goes back
    if (job) ran++
  }
  return { ran, paused, skipped }
}
