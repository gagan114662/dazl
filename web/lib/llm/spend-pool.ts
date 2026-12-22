import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
// Workspace spend pools in the shared store (#363): one row per owner per UTC day and per UTC month, reserved before a
// paid call and moved to the vendor-reported cost after it. Replaces the per-process ownerPool Map, so a restart, a
// retry, a second job or a second instance draws on the same limit and can never reset it.
//
// A reservation is one transaction over every window it must fit: each row is created at zero if missing, then raised
// only WHERE reserved_usd + usd <= limit. On Postgres the UPDATE takes the row lock and re-checks the condition against
// the committed value, so concurrent reservations from any number of processes never pass the limit together; on
// SQLite the Db layer's transaction is IMMEDIATE (one writer). Any window that does not fit refuses the whole
// reservation and nothing is written.
//
// Columns keep estimates and vendor-reported totals apart:
//   reserved_usd - the authority: reservations (worst-case estimates) plus settled costs; what the limit is checked against
//   reported_usd - the sum of costs the vendor itself reported for settled calls (a billed figure, never an estimate)
//   calls        - reservations admitted
// On the Db layer (both engines). Tenant scope: every statement is keyed by the owner id it was given.
import { asDb, type DbLike, type Tx, type TxBody } from '../db/client.ts'
import { SpendRefused } from './spend-guard.ts'
import { qaClaudeOnlyNativeSearchJob } from '../scan/qa-provider-policy.ts'
import { CLAUDE_SEARCH_MODEL, claudeSearchEstimate } from './claude-web-search-estimate.ts'
import { apiKeyAccess } from './model-access.ts'

export type PoolWindow = 'day' | 'month'
export interface PoolLimits { day?: number | null; month?: number | null }
export interface PoolRow { tenant_id: string; period: string; reserved_usd: number; reported_usd: number; calls: number; updated_at: number }

export function periodOf(w: PoolWindow, nowS: number): string {
  const iso = new Date(nowS * 1000).toISOString()
  return w === 'day' ? `d:${iso.slice(0, 10)}` : `m:${iso.slice(0, 7)}`
}

// Rounding guard: amounts are stored as doubles; a reservation that fits to within a nano-dollar fits.
const EPS = 1e-9
// A pending-settlement marker this old belongs to a call whose accounting did not land: a completion times out after
// 150 s (SCAN_LLM_TIMEOUT_MS) plus a token count, so a live call's marker is never this old. A marker whose settle is
// KNOWN to have failed is marked at once (markFailed: updated_at 0), so it refuses without waiting.
export const PENDING_STALE_S = 5 * 60
// Failure marks this process could not write yet (the store was down), per store and owner. Every reservation of that
// owner in this process first writes them and refuses until it can; a background retry writes them as soon as the store
// answers, so other instances are stopped too. Lost on a restart: the marker itself stays and refuses once stale.
const unflushed = new WeakMap<object, Map<string, Set<string>>>()
const RETRY_MS = 5_000
// How long a reservation waits for another call of the same owner to settle before it is refused ('busy').
export const BUSY_WAIT_MS = 10_000
const BUSY_POLL_MS = 100
function pendingMarks(d: object, owner: string): Set<string> {
  let byOwner = unflushed.get(d); if (!byOwner) { byOwner = new Map(); unflushed.set(d, byOwner) }
  let set = byOwner.get(owner); if (!set) { set = new Set(); byOwner.set(owner, set) }
  return set
}
const pendingPeriod = (id: string) => {
  if (!/^(?:[0-9a-f]{10}|n[0-9a-z]{9})$/.test(id)) throw new Error('spend pool: invalid pending id')
  return `p:${id}`
}

const nativeMarker = /^p:n[0-9a-z]{9}$/
// For a tracked discovery loop, only a single possible dispatch (or none) is covered
// by this proof. Never infer the number of sends from a job or its dollar amount.
// Every loop pays the scan cap. A request with its own job guard must retain that too.
const expiredNativeScanHolds = `
  SELECT p.period, s.id AS call_id, s.scan_job_id, s.created_at, s.reserve_usd, j.run_budget, s.reason
  FROM scan_spend_calls s
  JOIN scan_jobs j ON j.id = s.scan_job_id AND j.user_id = s.user_id
  JOIN tenant_spend_pools p ON p.tenant_id = s.user_id
    AND ((p.period LIKE 'p:n%' AND p.period = 'p:' || s.id)
      OR (p.period LIKE 'p:%' AND s.reason = 'native_legacy_link:' || p.period))
  WHERE p.tenant_id = ? AND p.updated_at <= ?
    AND s.kind = 'llm.anthropic.web_search'
    AND s.status = 'reserved' AND s.actual_usd IS NULL AND s.settled_at IS NULL
    AND s.reserve_usd > 0 AND p.reserved_usd = s.reserve_usd AND p.reported_usd = 0 AND p.calls = 0 AND s.created_at <= ?
    AND s.attempt = 1 AND j.attempts = 1 AND j.funded_by = 'user'
    AND j.status = 'failed' AND j.error = 'accounting_uncertain' AND j.claimed_at IS NULL
    AND j.finished_at >= s.created_at AND j.finished_at <= ?
    AND j.spend_cap_reserved_usd >= s.reserve_usd
    AND (CASE WHEN substr(s.reason,1,12) = 'native_loop:' THEN
      p.updated_at = s.created_at AND
      ((s.reason IN ('native_loop:cap:0','native_loop:cap:1') AND j.spend_reserved_usd IS NULL)
        OR (s.reason IN ('native_loop:job:0','native_loop:job:1') AND j.spend_reserved_usd >= s.reserve_usd))
      ELSE j.spend_reserved_usd >= s.reserve_usd END)`
const expiryArgs = (owner: string, cutoff: number) => [owner, cutoff, cutoff, cutoff]
const allPoolRows = `SELECT tenant_id, period, reserved_usd, reported_usd, calls, updated_at FROM tenant_spend_pools WHERE tenant_id = ? ORDER BY period`

interface NativeHoldProof { period: string; reason?: string | null; call_id?: string; scan_job_id: string; created_at: number; reserve_usd: number; run_budget: string | null }
const legacyMarker = /^p:[0-9a-f]{10}$/
const legacyFailedNativeCalls = `
  SELECT s.id, s.scan_job_id, s.created_at, s.reserve_usd, j.created_at AS job_created_at, j.run_budget, j.estimate, r.report
  FROM scan_spend_calls s JOIN scan_jobs j ON j.id = s.scan_job_id AND j.user_id = s.user_id
  LEFT JOIN scan_run_report r ON r.job_id = j.id AND r.attempt = s.attempt
  WHERE s.user_id = ? AND s.kind = 'llm.anthropic.web_search' AND s.status = 'reserved' AND s.reason IS NULL
    AND s.actual_usd IS NULL AND s.settled_at IS NULL AND s.reserve_usd > 0
    AND s.attempt = 1 AND j.attempts = 1 AND j.funded_by = 'user'
    AND j.status = 'failed' AND j.error = 'accounting_uncertain' AND j.claimed_at IS NULL
    AND s.created_at <= ? AND j.created_at <= s.created_at AND j.finished_at >= s.created_at AND j.finished_at <= ?
    AND j.spend_cap_reserved_usd >= s.reserve_usd AND j.spend_reserved_usd >= s.reserve_usd
    AND NOT EXISTS (SELECT 1 FROM scan_spend_calls rival WHERE rival.user_id = s.user_id AND rival.id <> s.id
      AND LENGTH(rival.id) = 20 AND rival.kind = s.kind AND rival.status = 'reserved' AND rival.reason IS NULL)
    AND EXISTS (SELECT 1 FROM scan_source_runs a WHERE a.job_id = j.id AND a.attempt = s.attempt
      AND a.collector = 'search:anthropic_web' AND a.status = 'error' AND a.inserted_count = 0)
    AND EXISTS (SELECT 1 FROM scan_model_calls c WHERE c.job_id = j.id AND c.tenant_id = j.user_id AND c.attempt = s.attempt
      AND c.stage = 'native_web_search' AND c.method = 'research' AND c.model_served IS NULL
      AND c.outcome = 'error' AND c.input_tokens IS NULL AND c.output_tokens IS NULL)
  ORDER BY s.created_at DESC LIMIT 2`
interface LegacyProof extends Omit<NativeHoldProof, 'period'> { id: string; job_created_at: number; estimate: string | null; report: string | null }
const onlyFailedLegacyMarker = (rows: PoolRow[]) => {
  const old = rows.filter(r => legacyMarker.test(r.period))
  return old.length === 1 && Number(old[0].updated_at) === 0 && old[0].calls === 0 && old[0].reported_usd === 0 && old[0].reserved_usd > 0 ? old[0] : null
}
const validEpoch = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 253402300799
function provenLegacyHold(rows: PoolRow[], legacy: LegacyProof[]): (NativeHoldProof & { id: string }) | null {
  const marker = onlyFailedLegacyMarker(rows)
  // Never infer from same tenant, amount, timestamps or even a reaped native call alone.
  if (!marker || legacy.length !== 1) return null
  const p = legacy[0]
  if (!/^[0-9a-f]{20}$/.test(p.id) || p.reserve_usd !== marker.reserved_usd ||
      !validEpoch(p.created_at) || !validEpoch(p.job_created_at) || p.job_created_at > p.created_at ||
      periodOf('day', p.job_created_at) !== periodOf('day', p.created_at) ||
      !qaClaudeOnlyNativeSearchJob(p.run_budget)) return null
  try {
    // The saved month cap is named-owner-only. The strict local pin runs in the same deployment process as
    // admission, so that branch used a tracked owner pool. The old runner writes its estimate into the report
    // only after both holds are durable. It records known actual USD before settlement; the only path that
    // could remove the marker despite a reserved transport row therefore cannot have this unknown-actual receipt.
    // A naked reaper never writes this receipt. The old owner pool cannot create another marker until its own
    // marker settles; no automatic path replaces a failed, unknown-actual marker.
    const est = JSON.parse(p.estimate ?? 'null')
    const report = JSON.parse(p.report ?? 'null')?.native_web_search
    if (est?.payer !== 'you' || !Number.isFinite(est?.cap?.month_cap_usd) || est.cap.month_cap_usd <= 0 ||
        !report || report.actual_usd !== null || report.reported_input_tokens !== null ||
        report.reported_output_tokens !== null || report.searches !== null || report.estimate_exceeded !== null ||
        report.soft_estimate !== true || report.expected_model !== CLAUDE_SEARCH_MODEL ||
        report.estimated_usd !== p.reserve_usd ||
        claudeSearchEstimate(report.counted_prompt_tokens).estimatedUsd !== p.reserve_usd) return null
  } catch { return null }
  return { id: p.id, period: marker.period, scan_job_id: p.scan_job_id, created_at: p.created_at, reserve_usd: p.reserve_usd, run_budget: p.run_budget }
}

function fullyRetainedExpiredMarkers(rows: PoolRow[], proofs: NativeHoldProof[], nextJob: string | undefined, legacy: LegacyProof[]): Set<string> {
  const windowAmounts = new Map(rows.map(r => [r.period, r.reserved_usd]))
  const due = new Map<string, number>(), proven = new Map<string, { job: string; windows: [string, string] }>()
  const old = provenLegacyHold(rows, legacy)
  const candidates = [...proofs, ...(old ? [old] : [])]
  const multiplicity = new Map<string, number>()
  for (const p of candidates) multiplicity.set(p.period, (multiplicity.get(p.period) ?? 0) + 1)
  for (const p of candidates) {
    if (multiplicity.get(p.period) !== 1) continue
    const typedMarker = nativeMarker.test(p.period)
    // Company First uses the same native ledger but not the old QA budget. Require the real
    // typed transport identity; the legacy proof and its heuristics remain pinned to QA only.
    const loop = p.reason?.startsWith('native_loop:')
    const boundedLoop = typedMarker && p.period === 'p:' + p.call_id && /^native_loop:(job|cap):[01]$/.test(p.reason ?? '')
    if (loop && (!boundedLoop || nextJob === undefined)) continue
    const ordinaryNative = typedMarker && p.period === 'p:' + p.call_id && hasCompanyFirstBudget(p.run_budget)
    if ((!typedMarker && !legacyMarker.test(p.period)) || !validEpoch(p.created_at) ||
        !Number.isFinite(p.reserve_usd) || p.reserve_usd <= 0 || !(boundedLoop || ordinaryNative || qaClaudeOnlyNativeSearchJob(p.run_budget))) continue
    // This is the exact reservation epoch of the outer owner pool, not the later transport clock.
    const windows: [string, string] = [periodOf('day', p.created_at), periodOf('month', p.created_at)]
    for (const w of windows) due.set(w, (due.get(w) ?? 0) + p.reserve_usd)
    proven.set(p.period, { job: p.scan_job_id, windows })
  }
  const expired = new Set<string>()
  for (const [period, p] of proven) {
    // Count all old obligations in a shared bucket, even for a caller asking about one of those old jobs.
    if (p.job !== nextJob && p.windows.every(w => (windowAmounts.get(w) ?? -Infinity) + EPS >= due.get(w)!)) expired.add(period)
  }
  return expired
}
const anyStaleNative = (rows: PoolRow[], cutoff: number) =>
  rows.some(r => (nativeMarker.test(r.period) || legacyMarker.test(r.period)) && Number(r.updated_at) <= cutoff)

// Use this only to admit a different scan. The exact holds and both original reserved window amounts remain in storage.
export async function scanPoolRows(d: DbLike, owner: string, now: number): Promise<PoolRow[]> {
  const db = asDb(d)
  const rows = await poolRows(db, owner)
  const cutoff = now - PENDING_STALE_S
  if (db.kind !== 'sqlite') return rows
  const legacy = onlyFailedLegacyMarker(rows) ? await db.all<LegacyProof>(legacyFailedNativeCalls, [owner, cutoff, cutoff]).catch(() => []) : []
  const linked = anyStaleNative(rows, cutoff) ? await db.all<NativeHoldProof>(expiredNativeScanHolds, expiryArgs(owner, cutoff)).catch(() => []) : []
  const retainedNonBlocking = fullyRetainedExpiredMarkers(rows, linked, '', legacy)
  return rows.filter(r => !retainedNonBlocking.has(r.period))
}

function* nativeClaimLost(t: Tx, owner: string, period: string, loopOnly = false): TxBody<boolean> {
  return !!(yield* t.get(`SELECT 1 FROM scan_spend_calls s WHERE s.user_id = ? AND s.id = ?
        AND s.kind = 'llm.anthropic.web_search' AND s.status = 'reserved'
        AND (? = 0 OR substr(s.reason,1,12) = 'native_loop:')
        AND NOT EXISTS (SELECT 1 FROM scan_jobs j WHERE j.id = s.scan_job_id AND j.user_id = s.user_id
          AND j.attempts = s.attempt AND j.status = 'running' AND j.claimed_at IS NOT NULL)`, [owner, period.slice(2), loopOnly ? 1 : 0]))
}

// Once terminal provenance exists, even a delayed legacy callback may not release or reprice its pool hold.
function* assertMarkerSettlementAllowed(t: Tx, owner: string, period: string, now: number): TxBody<void> {
  if (t.kind !== 'sqlite') return
  if (nativeMarker.test(period)) {
    // The reaper may win between checking ownership and settling the pool. Serialize
    // this last check with removing the marker, including a zero-delta keep.
    if (yield* nativeClaimLost(t, owner, period)) throw new SpendRefused('ownership_lost')
    return
  }
  if (!legacyMarker.test(period)) return
  // Old native proof and seals apply only to failed marker rows. Normal pending generic work, including a
  // provider-refused call whose reserve is kept, must not require the scan schema to settle its own hold.
  const failed = yield* t.get('SELECT 1 FROM tenant_spend_pools WHERE tenant_id = ? AND period = ? AND updated_at = 0 AND calls = 0 AND reported_usd = 0 AND reserved_usd > 0',
    [owner, period])
  if (!failed) return
  // Some SQLite Db clients legitimately contain only the owner pool. A seal or native report cannot exist there.
  // A yielded SQL statement failure aborts Db.tx; inspect schema before referencing an optional table.
  const tables = new Set((yield* t.all<{ name: string }>('PRAGMA table_list')).map(row => row.name))
  if (!tables.has('scan_spend_calls')) return
  // Unlike admission, reject a sealed late callback even if another marker now exists or its job was removed.
  const sealed = yield* t.get("SELECT 1 FROM scan_spend_calls WHERE user_id = ? AND kind = 'llm.anthropic.web_search' AND status = 'reserved' AND reason = ? LIMIT 1",
    [owner, 'native_legacy_link:' + period])
  if (sealed) throw new SpendRefused('ownership_lost')
  if (!['scan_jobs', 'scan_run_report', 'scan_source_runs', 'scan_model_calls'].every(table => tables.has(table))) return
  const rows = yield* t.all<PoolRow>(allPoolRows, [owner])
  if (onlyFailedLegacyMarker(rows)?.period !== period) return
  const legacy = yield* t.all<LegacyProof>(legacyFailedNativeCalls, [owner, now, now])
  if (provenLegacyHold(rows, legacy)?.period === period) throw new SpendRefused('ownership_lost')
}

export interface SharedPool {
  readonly owner: string
  readonly limits: PoolLimits
  // The pool's clock (epoch seconds): the one time source for which day and month a reservation lands in.
  now(): number
  // pendingId: also write a pending-settlement marker (period 'p:<id>') that only this reservation's settle or exhaust
  // removes. A fresh marker is waited on for up to busyWaitMs, then 'busy'; a stale/failed marker refuses with
  // 'accounting_unsettled'. A different SQLite scan can proceed past an expired, provably linked terminal native
  // hold only. This does not remove that marker or release any reserved dollars; all other callers stay fenced.
  reserve(usd: number, nowS?: number, pendingId?: string, busyUntilMs?: number): Promise<number>
  // delta moves the reservation (negative releases what the call did not use); reportedUsd adds the vendor's figure.
  // reservedAtS is when the reservation was made: it settles in the windows it was reserved in.
  // With pendingId the marker is removed in the same transaction; a marker already gone means this reservation was
  // settled before, and nothing moves (a retry is a no-op).
  settle(deltaUsd: number, reportedUsd: number | null, reservedAtS: number, pendingId?: string): Promise<void>
  // A call whose cost is unknown: the shortest window it was reserved in (the day when a day limit is set, else the
  // month) counts as spent up to its limit, so every later reservation in it is refused until the window turns; the
  // month keeps the call's full reservation. Throws (nothing written) when the row is missing.
  exhaust(reservedAtS: number, pendingId?: string): Promise<void>
  // This reservation's settle is known to have failed: mark its marker so every guard, path and instance refuses now.
  // If the store does not take the write, it is kept and retried (see unflushed); never throws.
  markFailed(pendingId: string): Promise<void>
  // Write this process's unwritten failure marks for the owner; false when the store still does not take them.
  flushFailed(): Promise<boolean>
  // Read-only: the smallest room left (limit - reserved) across the windows now; Infinity with no limits. Never reserves or latches.
  headroom?(nowS?: number): Promise<number>
}

function windows(limits: PoolLimits): [PoolWindow, number][] {
  const out: [PoolWindow, number][] = []
  for (const w of ['day', 'month'] as const) {
    const v = limits[w]
    if (v !== null && v !== undefined) out.push([w, v])
  }
  return out
}

export function sharedPool(d: DbLike, owner: string, limits: PoolLimits, clock: () => number = () => Math.floor(Date.now() / 1000), busyWaitMs = BUSY_WAIT_MS, scanJobId?: string, purpose?: 'icp_preview'): SharedPool {
  const db = asDb(d)
  const ws = windows(limits)
  for (const [, v] of ws) if (!(Number.isFinite(v) && v > 0)) throw new Error('spend pool limit must be a positive number')
  const marks = pendingMarks(d as object, owner)
  const flush = async (): Promise<boolean> => {
    for (const m of [...marks]) {
      try {
        const failMarker = 'UPDATE tenant_spend_pools SET updated_at = 0 WHERE tenant_id = ? AND period = ?'
        if (db.kind === 'sqlite' && nativeMarker.test(m)) {
          // Only loop receipts require the original marker timestamp. A delayed write
          // after losing that claim must not destroy it. Ordinary failed settlements
          // still mark the pool immediately, including a retry after a store outage.
          await db.tx(function* (t: Tx): TxBody<void> {
            if (!(yield* nativeClaimLost(t, owner, m, true))) yield* t.run(failMarker, [owner, m])
          })
        } else await db.run(failMarker, [owner, m])
      } catch { return false }
      marks.delete(m)
    }
    return true
  }
  let timer: ReturnType<typeof setInterval> | null = null
  const retryLater = () => {
    if (timer) return
    timer = setInterval(() => { void flush().then(ok => { if (ok && timer) { clearInterval(timer); timer = null } }) }, RETRY_MS)
    timer.unref?.()
  }
  return {
    owner, limits,
    now: clock,
    async markFailed(pendingId) {
      marks.add(pendingPeriod(pendingId))
      if (!(await flush())) retryLater()
    },
    flushFailed: flush,
    async headroom(nowS = clock()) {
      let room = Infinity
      for (const [w, limit] of ws) {
        const row = await db.get<{ reserved_usd: number | string }>('SELECT reserved_usd FROM tenant_spend_pools WHERE tenant_id = ? AND period = ?', [owner, periodOf(w, nowS)])
        room = Math.min(room, limit - Number(row?.reserved_usd ?? 0))
      }
      return room
    },
    async reserve(usd, nowS = clock(), pendingId, busyUntil = Date.now() + busyWaitMs) {
      if (!(Number.isFinite(usd) && usd >= 0)) throw new SpendRefused('reservation_invalid')
      if (ws.length === 0 || (usd === 0 && !pendingId)) return nowS
      // A known accounting failure this process could not record yet: record it first, or refuse.
      if (marks.size > 0 && !(await flush())) throw new SpendRefused('accounting_unsettled')
      const marker = pendingId === undefined ? null : pendingPeriod(pendingId)
      let ok: boolean
      try {
        ok = await db.tx(function* (t: Tx): TxBody<boolean> {
          // SQLite already holds its write lock: check the existing reservation before raising any new window
          // amount (a new reservation must not supply apparent proof of an old charge remaining held).
          // Only the named-owner ICP preview and a distinct scan may reuse proven terminal-hold accounting.
          const checkTerminalNative = t.kind === 'sqlite' && (!!scanJobId || purpose === 'icp_preview')
          let legacySeal: ReturnType<typeof provenLegacyHold> = null
          if (checkTerminalNative) {
            const rows = yield* t.all<PoolRow>(allPoolRows, [owner])
            const cutoff = nowS - PENDING_STALE_S
            let legacy: LegacyProof[] = []
            if (onlyFailedLegacyMarker(rows)) {
              try { legacy = yield* t.all<LegacyProof>(legacyFailedNativeCalls, [owner, cutoff, cutoff]) } catch { /* no provenance: do not ignore the marker */ }
            }
            let linked: NativeHoldProof[] = []
            if (anyStaleNative(rows, cutoff)) {
              try { linked = yield* t.all<NativeHoldProof>(expiredNativeScanHolds, expiryArgs(owner, cutoff)) } catch { /* no provenance: do not ignore the marker */ }
            }
            const retainedNonBlocking = fullyRetainedExpiredMarkers(rows, linked, scanJobId, legacy)
            const proved = provenLegacyHold(rows, legacy)
            if (proved && retainedNonBlocking.has(proved.period)) legacySeal = proved
            let oldest = Infinity
            for (const p of rows) if (p.period.startsWith('p:') && !retainedNonBlocking.has(p.period)) oldest = Math.min(oldest, Number(p.updated_at))
            if (oldest !== Infinity) throw new SpendRefused(oldest <= nowS - PENDING_STALE_S ? 'accounting_unsettled' : 'busy')
          }
          for (const [w, limit] of ws) {
            const period = periodOf(w, nowS)
            yield* t.run('INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES (?, ?, 0, 0, 0, ?) ON CONFLICT (tenant_id, period) DO NOTHING', [owner, period, nowS])
            const r = yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = reserved_usd + ?, calls = calls + 1, updated_at = ? WHERE tenant_id = ? AND period = ? AND reserved_usd + ? <= ?', [usd, nowS, owner, period, usd, limit + EPS])
            // A window that does not fit: throw so the transaction rolls back every window already raised.
            if (r.changes !== 1) throw new SpendRefused('over_limit')
          }
          // Checked under the window row locks (Postgres: held to commit; SQLite: one writer), so a racing reservation
          // has either committed its marker (seen here) or waits for this one. Any unsettled marker of the owner refuses:
          // a stale or failed one until it is cleared, a fresh one (a call in flight) for now.
          if (!checkTerminalNative) {
            const open = yield* t.get<{ oldest: number | string }>("SELECT MIN(updated_at) AS oldest FROM tenant_spend_pools WHERE tenant_id = ? AND period LIKE 'p:%' HAVING COUNT(*) > 0", [owner])
            if (open) throw new SpendRefused(Number(open.oldest) <= nowS - PENDING_STALE_S ? 'accounting_unsettled' : 'busy')
          }
          // Persist the exact association only after the new distinct reservation passes every check. Reports
          // age out; the original hold is not deleted, adjusted, settled, or moved to a different window.
          if (legacySeal) {
            const link = yield* t.run("UPDATE scan_spend_calls SET reason = ? WHERE id = ? AND user_id = ? AND scan_job_id = ? AND status = 'reserved' AND reason IS NULL",
              ['native_legacy_link:' + legacySeal.period, legacySeal.id, owner, legacySeal.scan_job_id])
            if (link.changes !== 1) throw new SpendRefused('accounting_unsettled')
          }
          if (marker) yield* t.run('INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES (?, ?, ?, 0, 0, ?)', [owner, marker, usd, nowS])
          return true
        })
      } catch (e) {
        if (e instanceof SpendRefused) {
          // Another paid call of this owner is in flight: wait for it to settle, for a bounded time.
          if (e.reason === 'busy' && Date.now() < busyUntil) { await new Promise(r => setTimeout(r, BUSY_POLL_MS)); return this.reserve(usd, clock(), pendingId, busyUntil) }
          throw e
        }
        // The store did not answer: no reservation exists, so the paid call must not happen (fail closed).
        throw new SpendRefused('reservation_not_saved')
      }
      if (!ok) throw new SpendRefused('over_limit')
      return nowS
    },
    async settle(deltaUsd, reportedUsd, reservedAtS, pendingId) {
      const nowS = clock()
      if (ws.length === 0) return
      const delta = Number.isFinite(deltaUsd) ? deltaUsd : 0
      const rep = reportedUsd !== null && Number.isFinite(reportedUsd) && reportedUsd > 0 ? reportedUsd : 0
      const marker = pendingId === undefined ? null : pendingPeriod(pendingId)
      if (delta === 0 && rep === 0 && !marker) return
      // The windows of the reservation's own time: a call that started before midnight settles on the day it was reserved
      // in. Money already spent is recorded even past the limit (later reservations are then refused); never below zero.
      const at = Number.isFinite(reservedAtS) ? reservedAtS : nowS
      // Every window row must exist (the reservation created it): a settle that changes nothing throws and rolls back
      // the windows already moved, so it is never a silent no-op.
      await db.tx(function* (t: Tx): TxBody<void> {
        if (marker) yield* assertMarkerSettlementAllowed(t, owner, marker, nowS)
        if (marker && (yield* t.run('DELETE FROM tenant_spend_pools WHERE tenant_id = ? AND period = ?', [owner, marker])).changes !== 1) return
        if (delta === 0 && rep === 0) return
        for (const [w] of ws) {
          const r = yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = CASE WHEN reserved_usd + ? < 0 THEN 0 ELSE reserved_usd + ? END, reported_usd = reported_usd + ?, updated_at = ? WHERE tenant_id = ? AND period = ?',
            [delta, delta, rep, nowS, owner, periodOf(w, at)])
          if (r.changes !== 1) throw new Error('spend pool settle: window row missing')
        }
      })
    },
    async exhaust(reservedAtS, pendingId) {
      const nowS = clock()
      if (ws.length === 0) return
      const at = Number.isFinite(reservedAtS) ? reservedAtS : nowS
      const marker = pendingId === undefined ? null : pendingPeriod(pendingId)
      await db.tx(function* (t: Tx): TxBody<void> {
        if (marker) yield* assertMarkerSettlementAllowed(t, owner, marker, nowS)
        if (marker && (yield* t.run('DELETE FROM tenant_spend_pools WHERE tenant_id = ? AND period = ?', [owner, marker])).changes !== 1) return
        for (const [w, limit] of ws.slice(0, 1)) {
          const r = yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = CASE WHEN reserved_usd < ? THEN ? ELSE reserved_usd END, updated_at = ? WHERE tenant_id = ? AND period = ?',
            [limit, limit, nowS, owner, periodOf(w, at)])
          if (r.changes !== 1) throw new Error('spend pool exhaust: window row missing')
        }
      })
    },
  }
}

export async function poolRows(d: DbLike, owner: string): Promise<PoolRow[]> {
  return asDb(d).all<PoolRow>(allPoolRows, [owner])
}

// Spend caps (#846 / #847): every account is capped per UTC day and per UTC month, never unlimited. Each window's
// number comes from, in order:
//   1. the account's own entry, "<owner id>:<usd>,..." (exact id match):
//        DAZL_RUN_MAX_USD_USERS         per owner per UTC day
//        DAZL_OWNER_MONTH_MAX_USD_USERS per owner per UTC month
//   2. the deployment default for every other account:
//        DAZL_OWNER_DAY_MAX_USD   (built-in default OWNER_DAY_DEFAULT_USD)
//        DAZL_OWNER_MONTH_MAX_USD (built-in default OWNER_MONTH_DEFAULT_USD)
//   3. the built-in default.
// A value must be a plain decimal above 0. Anything else (missing, empty, "0", negative, "Infinity", 1e2, 0x10, text) is not a
// limit: the next source applies, so a typo or a 0 can never mean "unlimited", and a missing setting is never zero
// either. A value above the hard ceiling (OWNER_DAY_CEILING_USD / OWNER_MONTH_CEILING_USD) is clamped to it.
// Accounts with their own entry keep the guard path they had before (PooledGuard in the runner and ownerGuarded);
// every other account is reserved at the model transport (lib/scan/spend-cap.ts reserveScanSpend, accountLimits).
export const OWNER_DAY_DEFAULT_USD = 10
export const OWNER_MONTH_DEFAULT_USD = 100
export const OWNER_DAY_CEILING_USD = 100
export const OWNER_MONTH_CEILING_USD = 1000
export const CAP_ENV = {
  day: { account: 'DAZL_RUN_MAX_USD_USERS', deployment: 'DAZL_OWNER_DAY_MAX_USD', dflt: OWNER_DAY_DEFAULT_USD, ceiling: OWNER_DAY_CEILING_USD },
  month: { account: 'DAZL_OWNER_MONTH_MAX_USD_USERS', deployment: 'DAZL_OWNER_MONTH_MAX_USD', dflt: OWNER_MONTH_DEFAULT_USD, ceiling: OWNER_MONTH_CEILING_USD },
} as const
type Env = Record<string, string | undefined>
// A plain decimal (digits, an optional fraction; surrounding spaces allowed) above 0, or null (not a limit): no sign,
// exponent, hex, "Infinity" or unicode digits (#846 review R7), as the scan cap reads its settings.
const DECIMAL = /^\d{1,9}(?:\.\d{1,9})?$/
function positiveUsd(raw: string | undefined): number | null {
  if (typeof raw !== 'string' || !DECIMAL.test(raw.trim())) return null
  const n = Number(raw.trim())
  return Number.isFinite(n) && n > 0 ? n : null
}
// This owner's entries in a "<owner id>:<usd>,..." list (exact id match): the first VALID one (#846 review R7: "A:0,A:5"
// is 5), and whether any entry for the owner was present at all.
function ownerEntry(name: string, userId: string, env: Env): { usd: number | null; present: boolean } {
  let present = false
  for (const part of (env[name] ?? '').split(',')) {
    const i = part.lastIndexOf(':'); if (i < 0) continue
    if (part.slice(0, i).trim() !== userId) continue
    present = true
    const n = positiveUsd(part.slice(i + 1))
    if (n !== null) return { usd: n, present }
  }
  return { usd: null, present }
}
// One owner's valid entry in an operator list, clamped to its window's ceiling; null when the owner has none or it is
// not a positive number (then the deployment default applies, see windowCap).
export function ownerSetting(name: string, userId: string, env: Env): number | null {
  const n = ownerEntry(name, userId, env).usd
  if (n === null) return null
  const w = name === CAP_ENV.month.account ? CAP_ENV.month : name === CAP_ENV.day.account ? CAP_ENV.day : null
  return w ? Math.min(n, w.ceiling) : n
}
// Where a cap's number came from, for the operator's check (app/api/internal/spend-caps).
export interface CapValue {
  usd: number
  source: 'account' | 'env' | 'default'
  env: string                  // the setting the number came from (the built-in default names the setting that would override it)
  clamped: boolean             // the setting was above the ceiling and was lowered to it
  ignored: string[]            // settings that were present but not a positive number, so the next source applied
}
export function windowCap(w: PoolWindow, userId: string | null, env: Env = process.env): CapValue {
  const c = CAP_ENV[w], ignored: string[] = []
  if (userId !== null) {
    const e = ownerEntry(c.account, userId, env)
    if (e.usd !== null) return { usd: Math.min(e.usd, c.ceiling), source: 'account', env: c.account, clamped: e.usd > c.ceiling, ignored }
    if (e.present) ignored.push(c.account)
  }
  const raw = env[c.deployment]
  const n = positiveUsd(raw)
  if (n !== null) return { usd: Math.min(n, c.ceiling), source: 'env', env: c.deployment, clamped: n > c.ceiling, ignored }
  if (raw !== undefined) ignored.push(c.deployment)
  return { usd: c.dflt, source: 'default', env: c.deployment, clamped: false, ignored }
}
// The typed refusal reason of the owner pool's guard (PooledGuard.label): a reservation refused by the shared
// day/month pool is NOT a refusal by the run's own budget, and the report's stop provenance must say which.
export const OWNER_POOL_LIMIT_REASON = 'owner_pool_limit'

// Subscription identities are operator-authorized after verifying the gateway's OAuth route.
// This removes only their daily AI window; API routes and other customers keep their caps.
export function accountLimits(userId: string, env: Env = process.env): { day: number | null; month: number } {
  const subscription = !apiKeyAccess(env) && env.DAZL_HERMES_SEARCH === '1' &&
    (env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS ?? '').split(',').some(id => id.trim() === userId && id.trim() !== '*')
  return { day: subscription ? null : windowCap('day', userId, env).usd, month: windowCap('month', userId, env).usd }
}
// The limits of an account the operator named in DAZL_RUN_MAX_USD_USERS or DAZL_OWNER_MONTH_MAX_USD_USERS (a valid
// entry in either), for the PooledGuard path it had before; null for every other account (capped at the transport by
// accountLimits instead). A named account's other window is the deployment default, never unlimited.
export function ownerLimits(userId: string, env: Env = process.env): PoolLimits | null {
  if (ownerSetting(CAP_ENV.day.account, userId, env) === null && ownerSetting(CAP_ENV.month.account, userId, env) === null) return null
  return accountLimits(userId, env)
}

// One reservation on an owner's windows inside a caller's transaction (lib/scan/spend-cap.ts, the transport path).
// Each window row is created at zero if missing and raised only WHERE it still fits; a window that does not fit
// undoes the windows already raised in this same transaction (under their row locks) and returns false, so the
// caller can record its refusal and commit. Nothing is written for 0 USD.
export function* reservePoolWindows(t: Tx, owner: string, limits: PoolLimits, usd: number, nowS: number): TxBody<boolean> {
  if (!(Number.isFinite(usd) && usd >= 0)) return false
  if (usd === 0) return true
  const raised: string[] = [], created: string[] = []
  for (const [w, limit] of windows(limits)) {
    const period = periodOf(w, nowS)
    if ((yield* t.run('INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES (?, ?, 0, 0, 0, ?) ON CONFLICT (tenant_id, period) DO NOTHING', [owner, period, nowS])).changes === 1) created.push(period)
    const r = yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = reserved_usd + ?, calls = calls + 1, updated_at = ? WHERE tenant_id = ? AND period = ? AND reserved_usd + ? <= ?', [usd, nowS, owner, period, usd, limit + EPS])
    if (r.changes !== 1) {
      for (const p of raised) yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = CASE WHEN reserved_usd - ? < 0 THEN 0 ELSE reserved_usd - ? END, calls = calls - 1 WHERE tenant_id = ? AND period = ?', [usd, usd, owner, p])
      // A refusal leaves the store as it found it: a window row this reservation created goes again.
      for (const p of created) yield* t.run('DELETE FROM tenant_spend_pools WHERE tenant_id = ? AND period = ? AND calls = 0', [owner, p])
      return false
    }
    raised.push(period)
  }
  return true
}
// #1167: is either window of this account already at its cap? Read in the caller's transaction. Used for the paid steps that are not
// counted on the windows themselves (search, fetch, render, enrichment): an account at its day or month cap sends nothing.
export function* poolWindowsFull(t: Tx, owner: string, limits: PoolLimits, nowS: number): TxBody<boolean> {
  for (const [w, limit] of windows(limits)) {
    const r = yield* t.get<{ reserved_usd: number | string }>('SELECT reserved_usd FROM tenant_spend_pools WHERE tenant_id = ? AND period = ?', [owner, periodOf(w, nowS)])
    if (r && Number(r.reserved_usd) >= limit - EPS) return true
  }
  return false
}
// Undo a reservePoolWindows that returned true, in the same transaction (the caller's own step refused after it).
export function* releasePoolWindows(t: Tx, owner: string, limits: PoolLimits, usd: number, atS: number): TxBody<void> {
  if (!(Number.isFinite(usd) && usd > 0)) return
  for (const [w] of windows(limits)) {
    const period = periodOf(w, atS)
    yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = CASE WHEN reserved_usd - ? < 0 THEN 0 ELSE reserved_usd - ? END, calls = calls - 1 WHERE tenant_id = ? AND period = ?', [usd, usd, owner, period])
    // a window row left with nothing in it (this reservation made it, or it was this call alone) goes, so a refused call changes nothing (XHawk on #1154)
    yield* t.run('DELETE FROM tenant_spend_pools WHERE tenant_id = ? AND period = ? AND calls <= 0 AND reserved_usd <= 0 AND reported_usd <= 0', [owner, period])
  }
}
// Move a reservation made at atS by delta (to the vendor-reported cost) in every window it was made in; reported adds
// the vendor's own figure. Never below zero; an overrun is recorded past the limit (later reservations then refuse).
export function* settlePoolWindows(t: Tx, owner: string, limits: PoolLimits, delta: number, reported: number, atS: number, nowS: number): TxBody<void> {
  const d = Number.isFinite(delta) ? delta : 0, rep = Number.isFinite(reported) && reported > 0 ? reported : 0
  if (d === 0 && rep === 0) return
  for (const [w] of windows(limits)) {
    const r = yield* t.run('UPDATE tenant_spend_pools SET reserved_usd = CASE WHEN reserved_usd + ? < 0 THEN 0 ELSE reserved_usd + ? END, reported_usd = reported_usd + ?, updated_at = ? WHERE tenant_id = ? AND period = ?',
      [d, d, rep, nowS, owner, periodOf(w, atS)])
    // the reserved window row must still be there (XHawk on #1154): a missing row is an accounting failure, never a silent success; the transaction
    // rolls back, the hold keeps its worst case and the caller records the failure
    if (r.changes !== 1) throw new Error('spend_pool_window_missing')
  }
}

export function migrateSpendPools(db: { exec(sql: string): unknown }): void {
  db.exec(`CREATE TABLE IF NOT EXISTS tenant_spend_pools (
    tenant_id TEXT NOT NULL, period TEXT NOT NULL CHECK (length(period) <= 12),
    reserved_usd REAL NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0), reported_usd REAL NOT NULL DEFAULT 0 CHECK (reported_usd >= 0),
    calls INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, period)
  )`)
}
