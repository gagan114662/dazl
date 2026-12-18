// The queue contract (types.ts) on the Db layer, so it runs on SQLite or Postgres. With DATABASE_URL set, any number
// of app instances share one queue: an item is claimed by exactly one of them, and an instance that dies holding a
// claim loses it when the lease runs out (back to pending with backoff, or failed past maxAttempts).
//
// How a claim stays exclusive across instances:
//   - Every claim transaction first locks the fencing token row, and advances it only for a claim. On Postgres
//     that row lock is held to commit, so claims are serialized across instances: the in-flight caps (per tenant and
//     global) are counted against committed claims, never against a racing claimer's stale view. On SQLite the
//     transaction is IMMEDIATE (one writer).
//   - The candidate row is then selected FOR UPDATE SKIP LOCKED (Postgres) and updated in the same transaction.
//   - complete/fail/reap match on (id, status 'claimed', claim_token): a stale token changes nothing ('stale').
// Fair service (#355): a claim can be scoped to a lane (its caps count only that lane's kinds) and ordered round-robin
// across tenants (work_queue_meta 't:<tenant>' holds the token of the tenant's last claim). Admission: enqueue can
// refuse a tenant whose active backlog of a kind is full, serialized per tenant and kind ('a:<tenant>:<kind>').
// Dead letters: failed items stay until replay() puts one back (attempts reset) or retire() removes it.
// Domain fencing stays the worker's job (types.ts): a worker that writes domain rows keeps its own ownership check.
import { randomBytes } from 'node:crypto'
import type { Db, Tx, TxBody } from '../db/client.ts'
import { backoffSeconds, DEFAULT_BACKOFF, type BackoffPolicy } from './backoff.ts'
import {
  DEFAULT_LEASE_S, DEFAULT_MAX_ATTEMPTS,
  type Claim, type ClaimOptions, type EnqueueInput, type EnqueueResult, type FailOptions, type FailOutcome, type WorkItem,
  type QueueKindStats, type ClaimRecord, CLAIM_LOG_MAX,
} from './types.ts'

const MAX_ERROR = 200

interface Row {
  id: string; tenant_id: string; kind: string; status: string
  attempts: number; max_attempts: number; not_before: number; created_at: number
  claimed_at: number | null; lease_expires_at: number | null
  claim_token: number | null; last_error: string | null
  claimed_by?: string | null; claim_log?: string | null
}

const num = (v: number | string | null) => v === null ? null : Number(v)
function toItem(r: Row): WorkItem {
  return {
    id: r.id, tenantId: r.tenant_id, kind: r.kind, status: r.status as WorkItem['status'],
    attempts: Number(r.attempts), maxAttempts: Number(r.max_attempts), notBefore: Number(r.not_before),
    createdAt: Number(r.created_at), claimedAt: num(r.claimed_at), leaseExpiresAt: num(r.lease_expires_at),
    claimToken: num(r.claim_token), lastError: r.last_error, claimedBy: r.claimed_by ?? null, claimLog: readClaimLog(r.claim_log),
  }
}

// The item's claim history (work_queue.claim_log, a JSON list). Anything unreadable reads as no history: the log is a
// record for operators, never an input to a claim decision.
function readClaimLog(raw: string | null | undefined): ClaimRecord[] {
  if (!raw) return []
  try {
    const v: unknown = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    return v.filter((e): e is ClaimRecord => !!e && typeof e === 'object' && Number.isInteger((e as ClaimRecord).attempt) && Number.isInteger((e as ClaimRecord).token) && Number.isInteger((e as ClaimRecord).at)
      && ((e as ClaimRecord).by === null || typeof (e as ClaimRecord).by === 'string'))
  } catch { return [] }
}
// An owner is an instance id: letters, digits, . _ - only, at most 64 (lib/ops/instance.ts). Anything else is not recorded.
const ownerOf = (o: string | undefined): string | null => o !== undefined && /^[A-Za-z0-9._-]{1,64}$/.test(o) ? o : null

const nowS = () => Math.floor(Date.now() / 1000)

function* release(t: Tx, id: string, token: number, to: 'pending' | 'done' | 'failed', error: string | null, notBefore?: number): TxBody<boolean> {
  // Terminal states clear dedupe_key so recurring work can be enqueued again.
  const r = yield* t.run(
    `UPDATE work_queue SET status = ?, last_error = ?, not_before = COALESCE(?, not_before), claimed_at = NULL, lease_expires_at = NULL,
       claim_token = NULL, dedupe_key = CASE WHEN ? IN ('done', 'failed') THEN NULL ELSE dedupe_key END
     WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
    [to, error, notBefore ?? null, to, id, token])
  return r.changes === 1
}

// Expired claims (an instance that died, hung or lost its connection): back to pending with backoff, or failed
// ('timeout') past maxAttempts. Runs inside every claim too.
function* reapIn(t: Tx, now: number, backoff: BackoffPolicy, rng: () => number, scope?: string[]): TxBody<number> {
  const ids = scope ? ` AND kind = 'scan' AND id IN (${scope.map(() => '?').join(', ')})` : ''
  const rows = yield* t.all<Row>(`SELECT * FROM work_queue WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?${ids}`, [now, ...(scope ?? [])])
  let n = 0
  for (const r of rows) {
    const attempts = Number(r.attempts)
    const ok = attempts >= Number(r.max_attempts)
      ? yield* release(t, r.id, Number(r.claim_token), 'failed', 'timeout')
      : yield* release(t, r.id, Number(r.claim_token), 'pending', r.last_error, now + backoffSeconds(attempts, backoff, rng))
    if (ok) n++
  }
  return n
}

// complete()/fail() inside a caller's transaction, so a store that owns domain rows for the item (lib/workers/runtime.ts)
// commits them in the same transaction as the queue transition: both happen, or neither. Same rules as complete/fail.
export function* settleIn(t: Tx, token: number, result: { ok: true } | { ok: false; error?: string; retryable?: boolean }, now: number,
  backoff: BackoffPolicy = DEFAULT_BACKOFF, rng: () => number = Math.random): TxBody<'done' | FailOutcome> {
  const r = yield* t.get<Row>("SELECT * FROM work_queue WHERE claim_token = ? AND status = 'claimed'", [token])
  if (!r) return 'stale'
  if (result.ok) return (yield* release(t, r.id, token, 'done', null)) ? 'done' : 'stale'
  const error = (result.error ?? 'failed').slice(0, MAX_ERROR)
  const attempts = Number(r.attempts)
  if (result.retryable === false || attempts >= Number(r.max_attempts)) return (yield* release(t, r.id, token, 'failed', error)) ? 'failed' : 'stale'
  return (yield* release(t, r.id, token, 'pending', error, now + backoffSeconds(attempts, backoff, rng))) ? 'retry' : 'stale'
}

// Fence every live claim of one kind (lib/workers: a stopped, restarted or rolled-back worker): each goes back to
// pending, claimable now, and its token stops owning it, so the old holder's complete/fail answers 'stale'. The attempt
// it used stays counted, so fencing cannot loop an item past maxAttempts.
export function* fenceKindIn(t: Tx, kind: string, now: number): TxBody<number> {
  return (yield* t.run(
    "UPDATE work_queue SET status = 'pending', not_before = ?, claimed_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE kind = ? AND status = 'claimed'",
    [now, kind])).changes
}

// The same for one claim whose owner learned it is fenced: back to pending if the token still owns it.
export function* requeueIn(t: Tx, token: number, now: number): TxBody<boolean> {
  return (yield* t.run(
    "UPDATE work_queue SET status = 'pending', not_before = ?, claimed_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE claim_token = ? AND status = 'claimed'",
    [now, token])).changes === 1
}

// Owner's decision 2026-12-11: the dead-letter alert counts failures from the last 24 hours. Rows are never deleted for it.
export const DEAD_LETTER_WINDOW_S = 24 * 60 * 60

export class DbQueue {
  readonly db: Db
  private backoff: BackoffPolicy
  private rng: () => number

  constructor(db: Db, opts?: { backoff?: Partial<BackoffPolicy>; rng?: () => number }) {
    this.db = db
    this.backoff = { ...DEFAULT_BACKOFF, ...opts?.backoff }
    this.rng = opts?.rng ?? Math.random
  }

  async enqueue(input: EnqueueInput): Promise<EnqueueResult> {
    const now = input.now ?? nowS()
    const id = input.id ?? randomBytes(8).toString('hex')
    const insert = 'INSERT INTO work_queue (id, tenant_id, kind, status, attempts, max_attempts, not_before, created_at, dedupe_key) VALUES (?, ?, ?, \'pending\', 0, ?, ?, ?, ?)'
    const args = [id, input.tenantId, input.kind, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS, input.notBefore ?? now, now, input.dedupeKey ?? null]
    const backlog = input.maxBacklog
    if (backlog !== undefined && !(Number.isInteger(backlog) && backlog >= 0)) throw new Error('maxBacklog must be a non-negative integer')
    if (!input.dedupeKey && backlog === undefined) { await this.db.run(insert, args); return { id, created: true } }
    // The partial unique index (active items only) is the dedupe check: the INSERT itself decides, no check-then-insert
    // window. A duplicate id still throws (primary key), as in the SQLite adapter.
    return this.db.tx(function* (t): TxBody<EnqueueResult> {
      const active = (): TxBody<{ id: string } | undefined> => t.get<{ id: string }>("SELECT id FROM work_queue WHERE tenant_id = ? AND kind = ? AND dedupe_key = ? AND status IN ('pending','claimed')", [input.tenantId, input.kind, input.dedupeKey!])
      if (backlog !== undefined) {
        // One admission at a time per tenant and kind: the counter row is locked to commit on Postgres.
        yield* t.run('INSERT INTO work_queue_meta (k, v) VALUES (?, 0) ON CONFLICT (k) DO UPDATE SET v = work_queue_meta.v + 1', [`a:${input.tenantId}:${input.kind}`])
        if (input.dedupeKey) { const w = yield* active(); if (w) return { id: w.id, created: false } }
        const n = Number((yield* t.get<{ c: number }>("SELECT count(*) AS c FROM work_queue WHERE tenant_id = ? AND kind = ? AND status IN ('pending','claimed')", [input.tenantId, input.kind]))!.c)
        if (n >= backlog) return { id: '', created: false, refused: 'backlog' }
      }
      if (!input.dedupeKey) { yield* t.run(insert, args); return { id, created: true } }
      const r = yield* t.run(`${insert} ON CONFLICT (tenant_id, kind, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending','claimed') DO NOTHING`, args)
      if (r.changes === 1) return { id, created: true }
      return { id: (yield* active())!.id, created: false }
    })
  }

  // Only DbQueue serves the shared scan lane. Its domain store supplies a bounded positive
  // list, also applied to expiry, so this worker cannot spend another build's retry or token.
  async claim(opts?: ClaimOptions, eligibleScans?: string[]): Promise<Claim | null> {
    if (eligibleScans && (!eligibleScans.length || opts?.kinds?.length !== 1 || opts.kinds[0] !== 'scan')) return null
    const now = opts?.now ?? nowS()
    const perTenant = opts?.perTenantInFlight ?? 1
    const maxInFlight = opts?.maxInFlight ?? 3
    const lease = opts?.leaseSeconds ?? DEFAULT_LEASE_S
    if (opts?.kinds && opts.kinds.length === 0) return null // fail closed, as the other adapters
    if (opts?.tenants && opts.tenants.length === 0) return null
    if (opts?.lane && !opts.kinds?.length) throw new Error('a lane claim needs kinds')
    const pg = this.db.kind === 'pg'
    const kindList = opts?.kinds ?? []
    // A scoped reap cannot release another build's claim. Its lease still counts
    // toward both caps until it expires. An unknown expiry is not proof of expiry.
    const inFlightSql = (alias: string) => `${alias}status = 'claimed' AND (${alias}lease_expires_at IS NULL OR ${alias}lease_expires_at > ?)`
      + (opts?.lane ? ` AND ${alias}kind IN (${kindList.map(() => '?').join(', ')})` : '')
    const inFlightArgs = [now, ...(opts?.lane ? kindList : [])]
    const rr = opts?.order === 'round_robin'
    const { backoff, rng } = this
    const owner = ownerOf(opts?.owner)
    return this.db.tx(function* (t): TxBody<Claim | null> {
      // Serializes claims across instances on Postgres (row lock to commit); the token is unique and never reused.
      yield* t.run("INSERT INTO work_queue_meta (k, v) VALUES ('token', 0) ON CONFLICT (k) DO NOTHING")
      if (pg) yield* t.get("SELECT v FROM work_queue_meta WHERE k = 'token' FOR UPDATE")
      yield* reapIn(t, now, backoff, rng, eligibleScans)
      const inFlight = Number((yield* t.get<{ c: number }>(`SELECT count(*) AS c FROM work_queue WHERE ${inFlightSql('')}`, inFlightArgs))!.c)
      if (inFlight >= maxInFlight) return null
      const kinds = opts?.kinds?.length ? `AND w.kind IN (${opts.kinds.map(() => '?').join(', ')})` : ''
      const tenants = opts?.tenants?.length ? `AND w.tenant_id IN (${opts.tenants.map(() => '?').join(', ')})` : ''
      const ids = opts?.exceptIds?.length ? `AND w.id NOT IN (${opts.exceptIds.map(() => '?').join(', ')})` : ''
      const scope = eligibleScans ? `AND w.id IN (${eligibleScans.map(() => '?').join(', ')})` : ''
      // FIFO: the oldest claimable item whose tenant is under its in-flight cap (head-of-line across tenants).
      // Round-robin: the tenant whose last claim is oldest (never claimed = 0) first, then its oldest item.
      const row = yield* t.get<Row>(
        `SELECT w.* FROM work_queue w${rr ? " LEFT JOIN work_queue_meta m ON m.k = 't:' || w.tenant_id" : ''}
         WHERE w.status = 'pending' AND w.not_before <= ? ${kinds} ${tenants} ${ids} ${scope}
           AND (SELECT count(*) FROM work_queue c WHERE c.tenant_id = w.tenant_id AND ${inFlightSql('c.')}) < ?
         ORDER BY ${rr ? 'COALESCE(m.v, 0), ' : ''}w.created_at, w.id LIMIT 1${pg ? ' FOR UPDATE OF w SKIP LOCKED' : ''}`,
        [now, ...(opts?.kinds ?? []), ...(opts?.tenants ?? []), ...(opts?.exceptIds ?? []), ...(eligibleScans ?? []), ...inFlightArgs, perTenant])
      if (!row) return null
      const token = Number((yield* t.get<{ v: number }>("UPDATE work_queue_meta SET v = v + 1 WHERE k = 'token' RETURNING v"))!.v)
      yield* t.run('INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [`t:${row.tenant_id}`, token])
      // Who takes this attempt (#836): the latest claimer stays on the row after it settles, and the bounded log keeps the
      // earlier attempts, so a scan that changed hands (a restart, a dead instance) shows both in the store.
      const log = [...readClaimLog(row.claim_log), { attempt: Number(row.attempts) + 1, token, by: owner, at: now }].slice(-CLAIM_LOG_MAX)
      const claimed = yield* t.get<Row>(
        "UPDATE work_queue SET status = 'claimed', attempts = attempts + 1, claimed_at = ?, lease_expires_at = ?, claim_token = ?, claimed_by = ?, claim_log = ? WHERE id = ? AND status = 'pending' RETURNING *",
        [now, now + lease, token, owner, JSON.stringify(log), row.id])
      return claimed ? { item: toItem(claimed), token, leaseExpiresAt: now + lease } : null
    })
  }

  async complete(token: number): Promise<boolean> {
    return (await this.db.tx(function* (t) { return yield* settleIn(t, token, { ok: true }, nowS()) })) === 'done'
  }

  async fail(token: number, opts?: FailOptions): Promise<FailOutcome> {
    const now = opts?.now ?? nowS()
    const { backoff, rng } = this
    return this.db.tx(function* (t): TxBody<FailOutcome> {
      return (yield* settleIn(t, token, { ok: false, error: opts?.error, retryable: opts?.retryable }, now, backoff, rng)) as FailOutcome
    })
  }

  async reapExpired(now?: number): Promise<number> {
    const { backoff, rng } = this
    return this.db.tx(function* (t) { return yield* reapIn(t, now ?? nowS(), backoff, rng) })
  }

  // Remove a terminal (done/failed) item so the same id can be enqueued again (a new scheduling epoch). Fencing tokens
  // come from work_queue_meta, so a retired item's tokens stay dead.
  async retire(id: string): Promise<boolean> {
    return (await this.db.run("DELETE FROM work_queue WHERE id = ? AND status IN ('done', 'failed')", [id])).changes === 1
  }

  // Dead-letter replay: a failed item goes back to pending with its attempts reset, claimable from `now`. Nothing else
  // moves, so a done item, an active one or an unknown id is refused (false). The worker's own domain fencing still
  // decides what the replayed run may write.
  async replay(id: string, now?: number): Promise<boolean> {
    return (await this.db.run("UPDATE work_queue SET status = 'pending', attempts = 0, not_before = ?, last_error = NULL WHERE id = ? AND status = 'failed'", [now ?? nowS(), id])).changes === 1
  }

  async failed(opts?: { kind?: string; limit?: number }): Promise<WorkItem[]> {
    const rows = await this.db.all<Row>(`SELECT * FROM work_queue WHERE status = 'failed'${opts?.kind ? ' AND kind = ?' : ''} ORDER BY created_at DESC, id LIMIT ?`,
      [...(opts?.kind ? [opts.kind] : []), Math.max(1, Math.min(500, opts?.limit ?? 100))])
    return rows.map(toItem)
  }

  // Per-kind depth, dead letters (all, and those created in the last 24 hours), oldest wait and expired claims: what the queue
  // alerts read (lib/queue/alerts.ts).
  // Counts only; no tenant ids or payloads.
  async stats(now?: number, scope: 'all' | 'alerts' = 'all'): Promise<QueueKindStats[]> {
    const t = now ?? nowS()
    // #2327: only the reporting API needs lanes with nothing but completed jobs.
    // Start the readiness aggregate at the status index. Keep *all* failed rows
    // in the total and apply the 24-hour cutoff only to the alert count.
    const filter = scope === 'alerts' ? " WHERE status IN ('pending', 'claimed', 'failed')" : ''
    type StatRow = { kind: string; pending: number; claimed: number; failed: number; failed_recent: number; oldest: number | null; expired: number }
    // A dead letter is work that died. A search the person stopped (its scan ended 'cancelled', or 'stopped_early' with its
    // leads kept) is their own choice: it stays in the total and is not a recent dead letter. Where the scans live in another
    // store than the queue, that cannot be read here and every failed item counts, as before.
    const sql = (stopped: string) => `SELECT kind,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claimed,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN status = 'failed' AND created_at >= ?${stopped} THEN 1 ELSE 0 END) AS failed_recent,
              MIN(CASE WHEN status = 'pending' AND not_before <= ? THEN not_before END) AS oldest,
              SUM(CASE WHEN status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? THEN 1 ELSE 0 END) AS expired
       FROM work_queue${filter} GROUP BY kind ORDER BY kind`
    const args = [t - DEAD_LETTER_WINDOW_S, t, t]
    const NOT_STOPPED = " AND NOT (kind = 'scan' AND EXISTS (SELECT 1 FROM scan_jobs j WHERE j.id = work_queue.id AND j.error IN ('cancelled', 'stopped_early')))"
    let rows: StatRow[]
    try { rows = await this.db.all<StatRow>(sql(NOT_STOPPED), args) } catch (error) {
      // Only a queue-only store lacks the scan table. A transient read failure
      // must be reported as unavailable, never retried with weaker exclusions.
      if ((error as { code?: string })?.code !== '42P01' && !/no such table: (?:main\.)?scan_jobs\b/i.test(String(error))) throw error
      rows = await this.db.all<StatRow>(sql(''), args)
    }
    return rows.map(r => ({ kind: r.kind, pending: Number(r.pending), claimed: Number(r.claimed), failed: Number(r.failed), failedRecent: Number(r.failed_recent), oldestPendingAgeS: r.oldest === null ? 0 : Math.max(0, t - Number(r.oldest)), expiredClaims: Number(r.expired) }))
  }

  async get(id: string): Promise<WorkItem | undefined> {
    const r = await this.db.get<Row>('SELECT * FROM work_queue WHERE id = ?', [id])
    return r ? toItem(r) : undefined
  }

  async depth(opts?: { tenantId?: string; kind?: string; status?: WorkItem['status'] }): Promise<number> {
    const cond: string[] = [], args: string[] = []
    if (opts?.tenantId) { cond.push('tenant_id = ?'); args.push(opts.tenantId) }
    if (opts?.kind) { cond.push('kind = ?'); args.push(opts.kind) }
    if (opts?.status) { cond.push('status = ?'); args.push(opts.status) }
    return Number((await this.db.get<{ c: number }>(`SELECT count(*) AS c FROM work_queue ${cond.length ? `WHERE ${cond.join(' AND ')}` : ''}`, args))!.c)
  }
}
