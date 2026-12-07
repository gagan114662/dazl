// Deep health (/api/health/deep): can this deployment actually run a scan? /api/health is one SELECT 1 per store and
// answers ok while scans cannot run; it stays as it is, because the production deploy's smoke test and blue/green
// switch read it (ops/prod/deploy-prod.sh) and must stay fast. Nothing in a deploy reads this path.
// 200 only when all three hold, else 503 with the failing checks named:
//   db_write             the configured store (Postgres when DATABASE_URL is set, else SQLite) accepts a write: one
//                        fixed row in work_queue_meta ('health:deep') is overwritten and read back in one transaction.
//                        The table does not grow and holds no tenant data.
//                        Does NOT show: that every table is writable, that there is disk space for a large write, or
//                        (on Postgres) anything about the SQLite file.
//   scan_progress        no scan is 'running' with its claim not renewed for longer than the reaper's own limit
//                        (STALE_RUNNING_S, lib/scan/store.ts; the runner renews claimed_at at every phase and paid
//                        call, lib/scan/runner.ts assertOwned). This is the reaper's own WHERE clause, so a row counted
//                        here is one the reaper would end. Nothing running passes.
//                        Does NOT show: that a worker is alive when nothing is running, or that queued scans are being
//                        claimed (the queue alerts in /api/ready and /api/health/scheduler cover waiting work). After a
//                        worker dies it reads stuck until the reaper next runs (a status read or the next tick).
//   provider_credential  a model-provider credential is present: the operator's key for free searches
//                        (DAZL_TRIAL_ANTHROPIC_KEY) or, without it, at least one saved workspace key that may be used.
//                        Presence only. Does NOT show that the provider accepts the key, that it has credit, or that
//                        it is not rate limited: the provider is never called from here.
// Cheap: the checks run one after another, at most once per DEEP_CACHE_MS; probes inside that window, and probes that
// arrive while a run is in flight, get the same answer. Each check has a 2 s budget.
// Public: the body has check names, a fixed reason word, a count of stuck scans and timings. Never an error message, a
// key or any part of one, a job or tenant id, or request text. The error itself goes to captureError.
import type { Db } from '../db/client.ts'
import { captureError } from './errors.ts'
import { STALE_RUNNING_S } from '../scan/store.ts'
import { resolveServedCommit } from '../commit-marker.ts'
import { dbBackend, instanceId } from './instance.ts'

export const DEEP_CACHE_MS = 15_000
const PROBE_KEY = 'health:deep'
const CREDENTIAL_NOTE = 'presence only: not checked with the provider'

type Reason = 'error' | 'timeout'
type Failed<R extends string> = { ok: false; ms: number; reason: R }
export interface DeepHealth {
  ok: boolean
  // the names of the checks that failed, in the order they ran
  failing: ('db_write' | 'scan_progress' | 'provider_credential')[]
  checks: {
    db_write: { ok: true; ms: number } | Failed<Reason | 'mismatch'>
    scan_progress: ({ ok: true; ms: number; stuck: 0 } | (Failed<Reason> & { stuck: null }) | (Failed<'stuck'> & { stuck: number })) & { limit_s: number }
    provider_credential: ({ ok: true; ms: number } | Failed<Reason | 'missing'>) & { note: string }
  }
}
export interface DeepHealthDeps {
  db: () => Promise<Db>
  env: () => Record<string, string | undefined>
  // the store's time in seconds (scan_jobs.claimed_at is epoch seconds)
  now?: () => number
  // the clock the cache window is measured on, in ms
  cacheClock?: () => number
  timeoutMs?: number
  staleRunningS?: number
}

class Timeout extends Error { constructor() { super('deep health check timed out'); this.name = 'Timeout' } }
const mismatch = () => Object.assign(new Error('deep health write did not read back'), { mismatch: true as const })

// Runs one check under its budget. A throw, a stall or an over-budget finish is a failed check with a fixed reason; the
// error goes to the reporter. As in lib/ops/health.ts timed(): the timer cannot interrupt synchronous SQLite work, so
// such a check is reported failed when it returns over budget.
async function run<T>(name: string, f: () => Promise<T>, timeoutMs: number): Promise<{ ok: true; ms: number; value: T } | Failed<Reason | 'mismatch'>> {
  const t0 = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Timeout()), timeoutMs) })
  try {
    const value = await Promise.race([Promise.resolve().then(f), deadline])
    const ms = Date.now() - t0
    if (ms > timeoutMs) throw new Timeout()
    return { ok: true, ms, value }
  } catch (e) {
    captureError(e, { source: 'health', where: `health-deep:${name}` })
    return { ok: false, ms: Date.now() - t0, reason: e instanceof Timeout ? 'timeout' : (e as { mismatch?: boolean } | null)?.mismatch === true ? 'mismatch' : 'error' }
  } finally { clearTimeout(timer); deadline.catch(() => {}) }
}

async function compute(d: DeepHealthDeps): Promise<DeepHealth> {
  const timeoutMs = d.timeoutMs ?? 2000, limit = d.staleRunningS ?? STALE_RUNNING_S
  const now = (d.now ?? (() => Math.floor(Date.now() / 1000)))()

  // (a) write and read back, in one transaction so another instance's probe cannot be what is read
  const stamp = Math.floor(Math.random() * 2 ** 40)
  const w = await run('db_write', async () => {
    const db = await d.db()
    const row = await db.tx(function* (t) {
      yield* t.run('INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [PROBE_KEY, stamp])
      return yield* t.get<{ v: number | string }>('SELECT v FROM work_queue_meta WHERE k = ?', [PROBE_KEY])
    })
    if (Number(row?.v) !== stamp) throw mismatch()
  }, timeoutMs)
  const db_write: DeepHealth['checks']['db_write'] = w.ok ? { ok: true, ms: w.ms } : w

  // (b) the reaper's own definition of a dead attempt (reapStaleRunningJobs): running, claim older than the limit
  const p = await run('scan_progress', async () => {
    const row = await (await d.db()).get<{ c: number | string }>("SELECT count(*) AS c FROM scan_jobs WHERE status = 'running' AND claimed_at < ?", [now - limit])
    const n = Number(row?.c ?? 0)
    if (!Number.isFinite(n)) throw new Error('stuck count unreadable')
    return n
  }, timeoutMs)
  const scan_progress: DeepHealth['checks']['scan_progress'] = !p.ok ? { ok: false, ms: p.ms, reason: p.reason === 'timeout' ? 'timeout' : 'error', stuck: null, limit_s: limit }
    : p.value > 0 ? { ok: false, ms: p.ms, reason: 'stuck', stuck: p.value, limit_s: limit } : { ok: true, ms: p.ms, stuck: 0, limit_s: limit }

  // (c) presence only; the store is asked only when the operator's own key is absent
  const c = await run('provider_credential', async () => {
    if (d.env().DAZL_TRIAL_ANTHROPIC_KEY?.trim()) return true
    // the same rule as lib/llm/key-store.ts HAS_USABLE_KEY_SQL, across workspaces: one row is enough, none is read
    return !!(await (await d.db()).get("SELECT 1 AS x FROM tenant_llm_keys WHERE vendor <> 'openai' LIMIT 1"))
  }, timeoutMs)
  const provider_credential: DeepHealth['checks']['provider_credential'] = !c.ok ? { ok: false, ms: c.ms, reason: c.reason === 'timeout' ? 'timeout' : 'error', note: CREDENTIAL_NOTE }
    : c.value ? { ok: true, ms: c.ms, note: CREDENTIAL_NOTE } : { ok: false, ms: c.ms, reason: 'missing', note: CREDENTIAL_NOTE }

  const failing: DeepHealth['failing'] = []
  if (!db_write.ok) failing.push('db_write')
  if (!scan_progress.ok) failing.push('scan_progress')
  if (!provider_credential.ok) failing.push('provider_credential')
  reportFailing(failing)
  return { ok: failing.length === 0, failing, checks: { db_write, scan_progress, provider_credential } }
}

// One error record when the set of failing checks changes (not on every probe), like the readiness env check.
let lastFailing = ''
export const resetDeepHealthReport = () => { lastFailing = '' }
function reportFailing(failing: string[]): void {
  const key = failing.join(',')
  if (key && key !== lastFailing) captureError(new Error(`deep health failing: ${key}`), { source: 'health', where: 'health-deep:failing' })
  lastFailing = key
}

export type DeepHealthCheck = (() => Promise<DeepHealth>) & { ageS: () => number }
// A probe with its own cache: one run of the checks per DEEP_CACHE_MS, shared by every caller in that window and by
// callers that arrive while it runs. A run that throws (it should not: every check is contained) is not cached.
export function makeDeepHealth(d: DeepHealthDeps): DeepHealthCheck {
  const clock = d.cacheClock ?? Date.now
  let cached: { at: number; value: DeepHealth } | null = null
  let inFlight: Promise<DeepHealth> | null = null
  const check = (): Promise<DeepHealth> => {
    if (cached && clock() - cached.at < DEEP_CACHE_MS) return Promise.resolve(cached.value)
    return inFlight ??= compute(d).then(value => { cached = { at: clock(), value }; return value }).finally(() => { inFlight = null })
  }
  return Object.assign(check, { ageS: () => cached ? Math.max(0, Math.floor((clock() - cached.at) / 1000)) : 0 })
}

// age_s: how old the answer is (0 to 15), so a reader can tell a stored answer from a fresh one.
export async function deepHealthResponse(check: DeepHealthCheck): Promise<Response> {
  const h = await check()
  return Response.json({ ok: h.ok, commit: resolveServedCommit(), instance: instanceId(), db: dbBackend(), age_s: check.ageS(), failing: h.failing, checks: h.checks },
    { status: h.ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
}
