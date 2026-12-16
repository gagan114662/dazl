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
//   provider_credential  a model-provider credential is present AND the provider has not refused the app's own key
//                        (GetFoolish/dazl-qa#31, #32: on 2026-12-08 the account ran out of credit and this stayed green).
//                        Present: the operator's key for free searches (DAZL_TRIAL_ANTHROPIC_KEY) or, without it, at
//                        least one saved workspace key that may be used; none = reason 'missing'.
//                        Refused, from the app's real calls (lib/ops/model-credential.ts): the most recent call(s) with
//                        the operator's key (a free scan: 'trial'; outside a scan: 'platform') were refused. Red when:
//                          - the provider said the key is invalid (its own 401; reason 'refused') or the account
//                            cannot pay (reason 'out_of_credit'): at the first such answer;
//                          - the provider refused a permission (its own 403; reason 'refused'): at the second in a row;
//                        and only while that refusal is less than REFUSAL_FRESH_S (24 h) old, no call with that key has
//                        succeeded since, and (for a rejected key or permission) the active check has not been answered
//                        ok since. `detail` is one plain sentence ("the model provider refused the last 3 calls with
//                        the trial key: credit balance too low"). A refusal older than 24 h with nothing newer is not
//                        red: `note` says "last refused at <time>, not re-checked". A workspace's own saved key being
//                        refused is that customer's matter: counted in `calls.customer`, never red. Refusals of an
//                        operator key that is no longer set are ignored.
//                        Refused, from the optional active check (lib/ops/model-probe.ts, off unless
//                        DAZL_HEALTH_MODEL_PROBE names a provider): one no-cost request at most once every
//                        DAZL_HEALTH_MODEL_PROBE_EVERY_S (300), kept in between, cut off after 1.5 s. A rejected key or
//                        an account that cannot pay is red; no answer, a rate limit, a server fault or a refused
//                        permission is 'inconclusive', never red. An ok answer ends a rejected-key red from real calls
//                        (the key is accepted now); it does not end an out-of-credit one (a provider may list its
//                        models for an account that cannot pay).
//                        Does NOT show: that the key is not rate limited; a refusal nobody has met yet (no scan ran
//                        and the active check is off); with the active check on, an empty account on a provider that
//                        still answers no-cost requests. After credit is added it stays red until a real call with
//                        that key succeeds (run one scan) or 24 h pass.
// Cheap: the checks run one after another, at most once per DEEP_CACHE_MS; probes inside that window, and probes that
// arrive while a run is in flight, get the same answer. Each check has a 2 s budget (the credential check: 2 s plus the
// active check's 1.5 s cut-off, on the one run per interval that asks the provider).
// Public: the body has check names, a fixed reason word, a count of stuck scans, counts of refused calls per key owner,
// one sentence built here from fixed words, and timings. Never an error message, a key or any part of one, a provider's
// error body or request id, a job or tenant id, or request text. The error itself goes to captureError.
import type { Db } from '../db/client.ts'
import { captureError } from './errors.ts'
import { STALE_RUNNING_S } from '../scan/store.ts'
import { resolveServedCommit } from '../commit-marker.ts'
import { dbBackend, instanceId } from './instance.ts'
import { APP_KEY_OWNERS, KEY_OWNERS, REFUSAL_WORDS, readModelCredential, refusalSentence, type KeyOwner, type RefusalClass } from './model-credential.ts'
import { MODEL_PROBE_ADAPTERS, MODEL_PROBE_TIMEOUT_MS, modelProbeSettings, probeModelKey, type ModelProbeAdapter, type ModelProbeResult } from './model-probe.ts'

export const DEEP_CACHE_MS = 15_000
const PROBE_KEY = 'health:deep'
const NOTE_PRESENCE = 'presence only: not checked with the provider'
const NOTE_CALLS = "from the app's most recent model calls"
const NOTE_CALLS_AND_PROBE = "from the app's most recent model calls and a no-cost check with the provider"
// the reason word for each refusal class (ops/uptime/probe.mjs has the alert's words for each)
const REFUSAL_REASON: Record<RefusalClass, 'refused' | 'out_of_credit'> = { key_rejected: 'refused', out_of_credit: 'out_of_credit', permission_denied: 'refused' }
// A refusal older than this, with no newer call or check, no longer says what the provider would answer now.
export const REFUSAL_FRESH_S = 24 * 3600
// How many refusals in a row turn the check red: an invalid key or an empty account says so itself, once; a refused
// permission can be one request's (a model this key may not use), so it takes two.
const RED_AFTER: Record<RefusalClass, number> = { key_rejected: 1, out_of_credit: 1, permission_denied: 2 }
const at = (s: number) => new Date(s * 1000).toISOString().slice(0, 16) + 'Z'
type OwnerCalls = { refused_in_a_row: number; refused_total: number; class: RefusalClass | null; refused_at: number | null }
// what the active check last said: 'off' = not switched on, 'no_key' = switched on with no key set for that provider
type ProbeState = 'off' | 'no_key' | ModelProbeResult
// at: on the cache clock (ms); atS: the store's time (s), to compare with a recorded refusal
interface ProbeMemory { at: number; atS: number; result: ModelProbeResult }

type Reason = 'error' | 'timeout'
type Failed<R extends string> = { ok: false; ms: number; reason: R }
export interface DeepHealth {
  ok: boolean
  // the names of the checks that failed, in the order they ran
  failing: ('db_write' | 'scan_progress' | 'provider_credential')[]
  checks: {
    db_write: { ok: true; ms: number } | Failed<Reason | 'mismatch'>
    scan_progress: ({ ok: true; ms: number; stuck: 0 } | (Failed<Reason> & { stuck: null }) | (Failed<'stuck'> & { stuck: number })) & { limit_s: number }
    provider_credential: ({ ok: true; ms: number } | Failed<Reason | 'missing' | 'refused' | 'out_of_credit'>) & {
      note: string
      // one plain sentence, only when the provider refused the app's key
      detail?: string
      // per key owner, from the app's real calls; null = none recorded for that owner, or (the whole field) not read
      calls: Record<KeyOwner, OwnerCalls | null> | null
      probe: ProbeState
    }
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
  // the active check (lib/ops/model-probe.ts): its transport, its cut-off and the providers it knows
  fetchImpl?: typeof fetch
  probeTimeoutMs?: number
  adapters?: Record<string, ModelProbeAdapter>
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

// The active check's answer, asked at most once per its interval (the caller's `memory` outlives the 15 s health cache).
// An answer that says nothing keeps an earlier refusal standing and is tried again after the interval.
async function activeCheck(d: DeepHealthDeps, env: Record<string, string | undefined>, memory: { probe: ProbeMemory | null }, clock: () => number, nowS: number): Promise<ProbeState> {
  const s = modelProbeSettings(env, d.adapters ?? MODEL_PROBE_ADAPTERS)
  if (!s) { memory.probe = null; return 'off' }
  if (!s.key) { memory.probe = null; return 'no_key' }
  const last = memory.probe
  if (last && clock() - last.at < s.everyMs) return last.result
  const got = await probeModelKey(s.adapter, s.key, d.fetchImpl ?? fetch, d.probeTimeoutMs ?? MODEL_PROBE_TIMEOUT_MS)
  // an answer that says nothing leaves an earlier refusal as it was (with its own time)
  if (got === 'inconclusive' && last && last.result !== 'ok') { memory.probe = { ...last, at: clock() }; return last.result }
  memory.probe = { at: clock(), atS: nowS, result: got }
  return got
}

async function compute(d: DeepHealthDeps, memory: { probe: ProbeMemory | null }, clock: () => number): Promise<DeepHealth> {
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

  // (c) present, and not refused by the provider. The store is asked for a workspace key only when the operator's own
  // key is absent; refusals of the operator's key count only while that key is set.
  const c = await run('provider_credential', async () => {
    const env = d.env()
    const operator = !!env.DAZL_TRIAL_ANTHROPIC_KEY?.trim()
    const db = await d.db()
    // the same rule as lib/llm/key-store.ts HAS_USABLE_KEY_SQL, across workspaces: one row is enough, none is read
    const present = operator || !!(await db.get("SELECT 1 AS x FROM tenant_llm_keys WHERE vendor <> 'openai' LIMIT 1"))
    const rec = await readModelCredential(db)
    const calls = Object.fromEntries(KEY_OWNERS.map(o => [o, rec[o] ? { refused_in_a_row: rec[o].refused_in_a_row, refused_total: rec[o].refused_total, class: rec[o].class, refused_at: rec[o].refused_at } : null])) as Record<KeyOwner, OwnerCalls | null>
    // the app's own key refused on its most recent real call: the owner refused last speaks
    const first = !operator ? undefined : APP_KEY_OWNERS.flatMap(o => { const r = rec[o]; return r && r.refused_in_a_row > 0 && r.class ? [{ owner: o, n: r.refused_in_a_row, cls: r.class, at: r.refused_at ?? 0 }] : [] }).sort((a, b) => b.at - a.at)[0]
    const probe = await activeCheck(d, env, memory, clock, now)
    const probed = probe !== 'off' && probe !== 'no_key'
    const seen = APP_KEY_OWNERS.some(o => rec[o] !== null)
    let note = probed ? NOTE_CALLS_AND_PROBE : seen ? NOTE_CALLS : NOTE_PRESENCE
    // does that refusal still say what the provider would answer now?
    let standing = first
    if (first && now - first.at >= REFUSAL_FRESH_S) { standing = undefined; note = `last refused at ${at(first.at)}, not re-checked` }
    else if (first && first.cls !== 'out_of_credit' && probe === 'ok' && (memory.probe?.atS ?? 0) >= first.at) { standing = undefined; note = `last refused at ${at(first.at)}; a no-cost check with the provider has been accepted since` }
    else if (first && first.n < RED_AFTER[first.cls]) standing = undefined
    const red: { reason: 'missing' | 'refused' | 'out_of_credit'; detail?: string } | null = !present ? { reason: 'missing' }
      : standing ? { reason: REFUSAL_REASON[standing.cls], detail: refusalSentence(standing.owner, standing.n, standing.cls) }
      : probe === 'key_rejected' || probe === 'out_of_credit' ? { reason: REFUSAL_REASON[probe], detail: `the model provider refused a no-cost check of the app's key: ${REFUSAL_WORDS[probe]}` }
      : null
    return { red, note, calls, probe }
  }, timeoutMs + (d.probeTimeoutMs ?? MODEL_PROBE_TIMEOUT_MS))
  const provider_credential: DeepHealth['checks']['provider_credential'] = !c.ok ? { ok: false, ms: c.ms, reason: c.reason === 'timeout' ? 'timeout' : 'error', note: NOTE_PRESENCE, calls: null, probe: 'off' }
    : c.value.red ? { ok: false, ms: c.ms, reason: c.value.red.reason, ...(c.value.red.detail ? { detail: c.value.red.detail } : {}), note: c.value.note, calls: c.value.calls, probe: c.value.probe }
    : { ok: true, ms: c.ms, note: c.value.note, calls: c.value.calls, probe: c.value.probe }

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
  const memory: { probe: ProbeMemory | null } = { probe: null }
  const check = (): Promise<DeepHealth> => {
    if (cached && clock() - cached.at < DEEP_CACHE_MS) return Promise.resolve(cached.value)
    return inFlight ??= compute(d, memory, clock).then(value => { cached = { at: clock(), value }; return value }).finally(() => { inFlight = null })
  }
  return Object.assign(check, { ageS: () => cached ? Math.max(0, Math.floor((clock() - cached.at) / 1000)) : 0 })
}

// age_s: how old the answer is (0 to 15), so a reader can tell a stored answer from a fresh one.
export async function deepHealthResponse(check: DeepHealthCheck): Promise<Response> {
  const h = await check()
  return Response.json({ ok: h.ok, commit: resolveServedCommit(), instance: instanceId(), db: dbBackend(), age_s: check.ageS(), failing: h.failing, checks: h.checks },
    { status: h.ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
}
