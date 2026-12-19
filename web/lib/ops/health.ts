// Liveness and readiness (docs/PLATFORM.md step 6).
// Liveness: the process answers. No dependency is touched, so a slow database never gets a healthy process restarted.
// Readiness: this instance can serve: the store answers (Postgres when DATABASE_URL is set, else SQLite), its schema
// has every migration this build ships (Postgres), the scan work queue (work_queue, lib/queue) answers in that store,
// and the SQLite file the raw-handle modules still use answers.
// env (when wired): the variables web/docs/DEPLOY.md requires are set and have their basic shape; the body says how
// many are missing, never which or their values, and the names go to the error reporter when the set changes.
// Each check has a 2 s budget (timed() says what it can and cannot interrupt). The response names which check failed,
// never why: the error itself goes to captureError (stderr / alert hook), since /api/health is public.
// store: which engine this instance serves from and its migration version, so a deploy can be verified from outside
// (docs/PLATFORM.md "Postgres cutover"). split: on Postgres, modules still on the raw SQLite handle would keep reading
// and writing the SQLite file, splitting the data between two stores, so the instance is not ready while any remain.
// queue (#355): the shared queue's alerts (lib/queue/alerts.ts: a lane waiting too long, dead letters, expired claims),
// as kinds and counts only. They inform, they do not make the instance unready: a backlog is not a reason to take an
// instance out of rotation, and the alert reaches the error reporter when the set changes. The statistics they are
// read from (DbQueue.stats, a GROUP BY over work_queue) are not part of the mandatory queue check: they are read only
// after the queue answered, under their own smaller budget (statsTimeoutMs), and when they throw, hang or run over it
// the body says alerts null with the reason while the instance stays ready. Only the queue's reachability SELECT can
// fail readiness.
import type { Db } from '../db/client.ts'
import { captureError } from './errors.ts'
import { DbQueue } from '../queue/db.ts'
import { queueAlerts, type QueueAlert } from '../queue/alerts.ts'
import { getMasterKey } from '../secrets.ts'
import type { DeletionCheck, MailCheck } from './launch-checks.ts'
import type { OutboxCheck } from '../system-mail.ts'

export type CheckResult = { ok: true; ms: number } | { ok: false; ms: number; reason: 'error' | 'timeout' | 'behind' }
export interface Readiness {
  ok: boolean
  launch: { ok: boolean; required: boolean }
  // applied: the highest PG migration recorded in the store (null on SQLite, or when it could not be read)
  store: { engine: Db['kind'] | 'unknown'; migrations: { shipped: number; applied: number | null }; raw_sqlite_modules: number }
  // The alerts when the queue answered and its statistics were read within their own budget; alerts null with the
  // reason when the queue answered but the statistics could not be read (informational: the instance stays ready);
  // null when the queue itself did not answer (checks.queue says why) or was not tried because the store failed.
  queue: { alerts: QueueAlert[] } | { alerts: null; reason: 'error' | 'timeout' } | null
  checks: {
    store: CheckResult & { engine: Db['kind'] | 'unknown' }
    schema: CheckResult | { ok: true; skipped: 'sqlite' }
    queue: CheckResult
    sqlite: CheckResult
    split: { ok: true; skipped: 'sqlite' } | { ok: boolean; raw_sqlite_modules: number }
    env: { ok: boolean; missing: number } | { ok: true; skipped: 'not_wired' }
    // #1089: can account mail leave the host, and can an account be deleted (lib/ops/launch-checks.ts)
    mail: MailCheck | { ok: true; skipped: 'not_wired' }
    deletion: DeletionCheck | { ok: true; skipped: 'not_wired' }
    // #1089: is account mail piling up unsent in the stored outbox (lib/system-mail.ts outboxReadiness)
    outbox: OutboxCheck | { ok: true; skipped: 'not_wired' }
  }
}

export interface ReadinessDeps {
  db: () => Promise<Db>
  sqlite: () => { prepare(sql: string): { get(): unknown } }
  // versions of the PG migrations this build ships (lib/db/migrations/pg)
  migrations: () => number[]
  // modules still on the raw SQLite handle (lib/db/pg-port-status.ts); 0 when every module is on Db
  rawSqliteModules?: () => number
  // the process environment to check against REQUIRED_ENV; the route passes process.env, unit callers may leave it out
  env?: () => Record<string, string | undefined>
  // #1089: the route wires both; unit callers may leave them out (reported as skipped: 'not_wired')
  mail?: () => MailCheck
  deletion?: () => DeletionCheck
  outbox?: () => Promise<OutboxCheck>
  // true: mail and deletion are part of `ok` (DAZL_READY_REQUIRES_LAUNCH=1); otherwise they are reported only
  launchRequired?: () => boolean
  timeoutMs?: number
  // budget for the optional queue statistics (the alerts), separate from the checks': min(timeoutMs, 500 ms) by default
  statsTimeoutMs?: number
  clock?: () => number
}

// web/docs/DEPLOY.md "Required": present, and the shape each one must have (a value of the wrong kind fails as surely
// as an empty one, e.g. a publishable key where the secret key belongs, or a master key that is not 32 bytes).
export const REQUIRED_ENV: readonly (readonly [string, (v: string) => boolean])[] = [
  ['DB_PATH', v => v.trim().length > 0],
  // exactly what the key's consumer accepts (lib/secrets.ts getMasterKey: decodes to 32 bytes), so readiness never
  // disagrees with the app about a key; it is not a strict base64 check, by intent
  ['DAZL_MASTER_KEY', v => { try { getMasterKey({ DAZL_MASTER_KEY: v } as unknown as NodeJS.ProcessEnv); return true } catch { return false } }],
  ['PUBLIC_BASE_URL', v => absoluteHttpUrl(v)],
  ['STRIPE_SECRET_KEY', v => /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/.test(v)],
  ['STRIPE_PRICE_PRO', v => /^price_[A-Za-z0-9]+$/.test(v)],
  ['STRIPE_WEBHOOK_SECRET', v => /^whsec_[A-Za-z0-9]+$/.test(v)],
]
// A usable absolute http(s) base for generated links: the whole value parses as a URL, with a real host, no
// credentials, no query or fragment, and no whitespace anywhere (new URL would quietly trim or encode it).
export function absoluteHttpUrl(v: string): boolean {
  if (/\s/.test(v)) return false
  let u: URL
  try { u = new URL(v) } catch { return false }
  return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.length > 0 && !u.username && !u.password && !u.search && !u.hash
}
export function missingEnv(env: Record<string, string | undefined>): string[] {
  return REQUIRED_ENV.filter(([name, ok]) => { const v = env[name]; return !v || !ok(v) }).map(([name]) => name)
}
// Reported when the missing set changes, not on every probe (a load balancer asks every few seconds).
let lastMissing = ''
export const resetEnvReport = () => { lastMissing = '' }
function envCheck(env: Record<string, string | undefined>): { ok: boolean; missing: number } {
  const missing = missingEnv(env)
  const key = missing.join(',')
  if (key && key !== lastMissing) captureError(new Error(`required environment missing or malformed: ${key}`), { source: 'health', where: 'readiness:env' })
  lastMissing = key
  return { ok: missing.length === 0, missing: missing.length }
}

class Timeout extends Error { constructor() { super('readiness check timed out'); this.name = 'Timeout' } }

// The timer only bounds asynchronous waits (the PG pool, network I/O): it starts before the check and rejects when the
// event loop gets to it. Synchronous work (better-sqlite3 queries, opening and migrating the SQLite file on first use)
// cannot be cut short on this thread: the probe waits for it, so a SQLite call blocked on a lock holds the probe for up
// to better-sqlite3's busy timeout (5 s by default). Such a check is still reported as failed ('timeout') when it
// returns over budget, so a slow store never reads as ready.
export async function timed(name: string, f: () => Promise<'ok' | 'behind'>, timeoutMs: number, clock: () => number): Promise<CheckResult> {
  const t0 = clock()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Timeout()), timeoutMs) })
  try {
    const r = await Promise.race([Promise.resolve().then(f), deadline])
    const ms = clock() - t0
    if (ms > timeoutMs) throw new Timeout() // finished, but over budget (synchronous work the timer could not preempt)
    return r === 'ok' ? { ok: true, ms } : { ok: false, ms, reason: 'behind' }
  } catch (e) {
    captureError(e, { source: 'health', where: `readiness:${name}` })
    return { ok: false, ms: clock() - t0, reason: e instanceof Timeout ? 'timeout' : 'error' }
  } finally { clearTimeout(timer); deadline.catch(() => {}) }
}

// #1089: the outbox closure includes DB acquisition (health-route wires getDb inside it), so it gets the
// same containment as the timed checks: a rejection or a stall becomes a failed check, never a thrown or
// hung readiness. The response carries only the failed state — the error itself is captured server-side,
// never exposed. A stalled closure is left behind (raced, nothing awaits it afterwards), like timed().
async function timedOutbox(f: () => Promise<OutboxCheck>, timeoutMs: number): Promise<OutboxCheck> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Timeout()), timeoutMs) })
  try { return await Promise.race([Promise.resolve().then(f), deadline]) }
  catch (e) { captureError(e, { source: 'health', where: 'readiness:outbox' }); return { ok: false, reason: 'error' } }
  finally { clearTimeout(timer); deadline.catch(() => {}) }
}

export async function readiness(d: ReadinessDeps): Promise<Readiness> {
  const timeoutMs = d.timeoutMs ?? 2000, statsMs = d.statsTimeoutMs ?? Math.min(timeoutMs, 500), clock = d.clock ?? Date.now
  let db: Db | undefined
  const store = await timed('store', async () => { db = await d.db(); await db.get('SELECT 1 AS x'); return 'ok' }, timeoutMs, clock)
  const engine = db?.kind ?? 'unknown'
  const shipped = Math.max(0, ...d.migrations())
  let applied: number | null = null
  const schema = engine === 'sqlite' ? { ok: true as const, skipped: 'sqlite' as const }
    : !store.ok ? { ok: false as const, ms: 0, reason: store.reason === 'timeout' ? 'timeout' as const : 'error' as const }
    : await timed('schema', async () => {
      const row = await db!.get<{ v: number | string | null }>('SELECT max(version) AS v FROM dazl_schema_migrations')
      applied = Number(row?.v ?? 0)
      return applied >= shipped ? 'ok' : 'behind'
    }, timeoutMs, clock)
  // the shared scan queue, mandatory: its table answers in the configured store (reachability only; no tenant row is
  // returned)
  const queue: CheckResult = !store.ok ? { ok: false, ms: 0, reason: store.reason === 'timeout' ? 'timeout' : 'error' }
    : await timed('queue', async () => { await db!.get('SELECT 1 AS x FROM work_queue LIMIT 1'); return 'ok' }, timeoutMs, clock)
  // Its alert statistics, informational: read only once the queue answered, under their own budget, outside the
  // mandatory check. A read that throws, hangs or runs over budget leaves the instance ready and the body says so
  // (alerts null with the reason); the cause goes to the reporter. The timer wins against a hanging read and the read
  // is left behind (timed() races it, nothing awaits it afterwards), so it cannot hold the probe or the response.
  let alerts: QueueAlert[] | null = null
  const stats = !queue.ok ? null
    : await timed('queue:stats', async () => { alerts = queueAlerts(await new DbQueue(db!).stats(undefined, 'alerts')); return 'ok' }, statsMs, clock)
  // alerts read over budget (synchronous work the timer could not preempt) count as not read, like any other check
  const read = stats?.ok ? alerts : null
  if (read) reportQueueAlerts(read)
  const queueBody: Readiness['queue'] = stats === null ? null
    : read ? { alerts: read } : { alerts: null, reason: !stats.ok && stats.reason === 'timeout' ? 'timeout' : 'error' }
  const sqlite = await timed('sqlite', async () => { d.sqlite().prepare('SELECT 1').get(); return 'ok' }, timeoutMs, clock)
  const raw = d.rawSqliteModules?.() ?? 0
  const split = engine === 'sqlite' ? { ok: true as const, skipped: 'sqlite' as const } : { ok: raw === 0, raw_sqlite_modules: raw }
  const env = d.env ? envCheck(d.env()) : { ok: true as const, skipped: 'not_wired' as const }
  const mail = d.mail ? d.mail() : { ok: true as const, skipped: 'not_wired' as const }
  const deletion = d.deletion ? d.deletion() : { ok: true as const, skipped: 'not_wired' as const }
  const outbox = d.outbox ? { ...await timedOutbox(d.outbox, timeoutMs) } : { ok: true as const, skipped: 'not_wired' as const }
  reportLaunchChecks(mail, deletion, outbox)
  if (!('skipped' in outbox) && (outbox.ok || outbox.reason === 'stale')) {
    const recovery = outbox.recovery
    if (recovery?.stale && !reportedRecovery) captureError(new Error(`Account mail pending: ${recovery.pending}, oldest age ${recovery.oldest_age_s}s`), { source: 'health', where: 'readiness:account-mail' })
    reportedRecovery = recovery?.stale === true
    // Public readiness must not reveal a change in account-link activity after a reset request.
    // Only the private monitor receives counts and ages. The shared read stays intact.
    delete outbox.recovery
  }
  return {
    ok: store.ok && schema.ok && queue.ok && sqlite.ok && split.ok && env.ok && (d.launchRequired?.() ? mail.ok && deletion.ok && outbox.ok : true),
    // #1089: can a stranger use this deployment (account mail leaves the host, an account can be deleted)? Part of `ok`
    // only where the operator requires it; always stated here.
    launch: { ok: mail.ok && deletion.ok && outbox.ok, required: d.launchRequired?.() === true },
    store: { engine, migrations: { shipped, applied }, raw_sqlite_modules: raw },
    queue: queueBody,
    checks: { store: { ...store, engine }, schema, queue, sqlite, split, env, mail, deletion, outbox },
  }
}

// One error record when the mail or deletion state changes to a SETTLED failure (not on every probe), like the env check.
// verify_pending is not a failure: the mail check never waits, so the first probe after every start reads pending, and a
// healthy deployment must not raise an alert each time it starts. While mail is pending, the mail part of the key keeps
// its last settled value, so a re-verification changes nothing by itself — but pending must not mask the other checks
// (Qodo): an outbox or deletion failure that lands while mail is pending still reports.
let lastLaunch = '', lastMailPart = '', reportedRecovery = false
export const resetLaunchReport = () => { lastLaunch = ''; lastMailPart = ''; reportedRecovery = false }
function reportLaunchChecks(mail: { ok: boolean; reason?: string }, deletion: { ok: boolean; reason?: string }, outbox: { ok: boolean; reason?: string } = { ok: true }): void {
  const pending = !mail.ok && mail.reason === 'verify_pending'
  const mailPart = pending ? lastMailPart : mail.ok ? '' : `mail:${mail.reason}`
  const key = [mailPart, deletion.ok ? '' : `deletion:${deletion.reason}`, outbox.ok ? '' : `outbox:${outbox.reason}`].filter(Boolean).join(',')
  if (key && key !== lastLaunch) captureError(new Error(`not ready for customers: ${key}`), { source: 'health', where: 'readiness:launch' })
  lastLaunch = key
  if (!pending) lastMailPart = mailPart
}

// One error record when the set of queue alerts changes (not on every probe), like the env check.
let lastAlerts = ''
function reportQueueAlerts(alerts: QueueAlert[]): void {
  const key = alerts.map(a => `${a.kind}:${a.alert}`).sort().join(',')
  if (key === lastAlerts) return
  lastAlerts = key
  if (key) captureError(new Error(`queue alerts: ${key}`), { source: 'health', where: 'readiness:queue' })
}

// Database reachability for /api/health (lib/ops/health-route.ts): the SQLite file the app opens, and Postgres when
// DATABASE_URL is set ('not_configured' otherwise, which is not a failure). One cheap query each, on the same 2 s budget
// as readiness. ok only when every configured store answers. Lighter than readiness: no schema, queue or env checks.
export interface DbHealth {
  ok: boolean
  checks: { sqlite: CheckResult; postgres: CheckResult | { ok: true; skipped: 'not_configured' } }
}
export async function dbHealth(d: { sqlite: () => { prepare(sql: string): { get(): unknown } }; postgres: (() => Promise<Db>) | null; timeoutMs?: number; clock?: () => number }): Promise<DbHealth> {
  const timeoutMs = d.timeoutMs ?? 2000, clock = d.clock ?? Date.now
  const sqlite = await timed('health:sqlite', async () => { d.sqlite().prepare('SELECT 1').get(); return 'ok' }, timeoutMs, clock)
  const pg = d.postgres
  const postgres = pg ? await timed('health:postgres', async () => { await (await pg()).get('SELECT 1 AS x'); return 'ok' }, timeoutMs, clock)
    : { ok: true as const, skipped: 'not_configured' as const }
  return { ok: sqlite.ok && postgres.ok, checks: { sqlite, postgres } }
}
