// What the model provider answered the app's most recent real calls, kept where the deep health check can read it
// (GetFoolish/dazl-qa#31, #32). On 2026-12-08 the model account ran out of credit, no search could run, and deep
// health stayed green because it only checked that a key was PRESENT.
//
// Provider-neutral: nothing here imports a vendor's SDK or names a vendor's address. A call site reads the provider's
// answer once (lib/llm/provider-outcome.ts) and hands the plain outcome over (noteModelOutcome). Of its classes only
// three are kept:
//   ok                a 2xx: ends the run of refusals
//   key_rejected      the provider's own 401 (an invalid key) -> 'key_rejected'; its own 403 (a permission it does not
//                     give this key) -> 'permission_denied'
//   out_of_credit     the account cannot pay
// Everything else (a rejected request, a rate limit, an overloaded or failing provider, a timeout, a 4xx that did not
// come from the provider) is neither a refusal of the credential nor proof that it works: nothing is recorded and the
// run of refusals stands. A token count costs nothing and may be answered for an account that cannot pay: its refusal
// is recorded, its success is not (refusalsOnly).
//
// Whose key it was comes from the caller's scope (withModelKeyOwner), never from the key:
//   trial      the operator's key funding a free scan (DAZL_TRIAL_ANTHROPIC_KEY, lib/scan/trial.ts)
//   platform   the same operator key used outside a scan (a platform draft, the free website read)
//   customer   a workspace's own saved key. Its refusal is the customer's matter: counted, never a red check.
// A call made outside any scope records nothing; test/model-call-sites.test.ts lists every place the app sends a model
// request and every user of the operator's key, and fails when one is neither recorded nor exempt with a reason.
// trial and platform are the same operator key, so a success with either ends the run of refusals of both.
//
// Where: the existing global key/value table work_queue_meta (k TEXT PRIMARY KEY, v integer; SQLite and Postgres, no
// tenant data, lib/tenant/scope.ts), five whole numbers per owner under 'model:<owner>:...'. No new table. What is
// stored is counts, a class number and two times. Never the key or any part of it, the provider's message, a request
// id, a tenant or a job.
//
// Never on the model call's path: noteModelOutcome only adds to a small in-memory tally per store and owner. A timer
// writes the tally at most once every FLUSH_MS, one write-only transaction per store. On the app's SQLite handle that
// write does not wait for a lock: the busy timeout is zero for it, and on contention (or any failure) the tally is kept
// and tried again with the next one, up to MAX_TRIES. On the Db layer (Postgres) it is given STORE_WAIT_MS. A success
// with nothing else to say is written at most once every OK_EVERY_MS per store and owner, EXCEPT when the store says
// the key is refused (several app processes share the store: the refusal may be another's): the stored state is read
// first and the success written, so a success anywhere ends a red check within FLUSH_MS. A success never ends a run
// of refusals that is later than it. So: a process that exits
// within FLUSH_MS of a call loses that call's record, and a refusal reaches the health check up to FLUSH_MS late.
import { AsyncLocalStorage } from 'node:async_hooks'
import type Database from 'better-sqlite3'
import { getDb, sqliteDb, sqliteTransaction, type Db, type DbLike, type Tx, type TxBody } from '../db/client.ts'
import { listenForProviderOutcomes, type ProviderOutcome } from '../llm/provider-outcome.ts'
import { captureError } from './errors.ts'

export type KeyOwner = 'trial' | 'platform' | 'customer'
export type RefusalClass = 'key_rejected' | 'out_of_credit' | 'permission_denied'
export const KEY_OWNERS: readonly KeyOwner[] = ['trial', 'platform', 'customer']
// the owners whose refusal is the app's own problem (a red check)
export const APP_KEY_OWNERS: readonly KeyOwner[] = ['trial', 'platform']
const CLASS_CODE: Record<RefusalClass, number> = { key_rejected: 1, out_of_credit: 2, permission_denied: 3 }
const CLASS_OF: Record<number, RefusalClass> = { 1: 'key_rejected', 2: 'out_of_credit', 3: 'permission_denied' }
// The only words about a refusal that ever leave the server. Fixed here; nothing from the provider is quoted.
export const REFUSAL_WORDS: Record<RefusalClass, string> = { key_rejected: 'key rejected', out_of_credit: 'credit balance too low', permission_denied: 'permission refused' }

// What a provider outcome means for the credential: 'ok', a refusal class, or null (says nothing).
export function credentialOutcome(o: ProviderOutcome): 'ok' | RefusalClass | null {
  if (o.class === 'ok') return 'ok'
  if (o.class === 'out_of_credit') return 'out_of_credit'
  if (o.class === 'key_rejected') return o.status === 401 ? 'key_rejected' : 'permission_denied'
  return null
}

export function refusalSentence(owner: KeyOwner, inARow: number, cls: RefusalClass): string {
  return `the model provider refused the last ${inARow === 1 ? 'call' : `${inARow} calls`} with the ${owner} key: ${REFUSAL_WORDS[cls]}`
}

// ok_at: when a call with this owner's key last succeeded (as far as this record knows), in epoch seconds.
export interface OwnerRecord { refused_in_a_row: number; refused_total: number; class: RefusalClass | null; refused_at: number | null; ok_at: number | null }
export type ModelCredentialRecord = Record<KeyOwner, OwnerRecord | null>

const FIELDS = ['streak', 'class', 'refused_at', 'refused_total', 'ok_at'] as const
const key = (owner: KeyOwner, field: (typeof FIELDS)[number]) => `model:${owner}:${field}`
const ADD = 'INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = work_queue_meta.v + excluded.v'
const SET = 'INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v'
// a time only moves forward: another process may already have written a later one
const SET_LATER = 'INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = CASE WHEN excluded.v > work_queue_meta.v THEN excluded.v ELSE work_queue_meta.v END'
// A success ends the stored run of refusals unless a refusal LATER than it is already stored (written by another
// process while this success waited in memory). Times are whole seconds: on a tie the success wins.
const END_RUN = 'UPDATE work_queue_meta SET v = 0 WHERE k = ? AND NOT EXISTS (SELECT 1 FROM work_queue_meta later WHERE later.k = ? AND later.v > ?)'

// What happened with one owner's key since the last write: `cleared` = a success was seen (the run of refusals before
// it is over), `streak` = refusals since that success (or since the last write), `total` = all refusals.
interface Tally { cleared: boolean; streak: number; total: number; cls: RefusalClass | null; at: number | null; okAt: number | null }
type Tallies = Partial<Record<KeyOwner, Tally>>
const empty = (): Tally => ({ cleared: false, streak: 0, total: 0, cls: null, at: null, okAt: null })
function add(t: Tallies, owner: KeyOwner, outcome: 'ok' | RefusalClass, nowS: number): void {
  if (outcome === 'ok') {
    // the operator's key under either name: one success proves it for both
    for (const o of APP_KEY_OWNERS.includes(owner) ? APP_KEY_OWNERS : [owner]) { const x = (t[o] ??= empty()); x.cleared = true; x.streak = 0; x.okAt = nowS }
    return
  }
  const x = (t[owner] ??= empty())
  x.streak++; x.total++; x.cls = outcome; x.at = nowS
}
// `later` on top of `earlier` (a tally that could not be written, and what has happened since)
function merge(earlier: Tallies, later: Tallies): Tallies {
  const out: Tallies = {}
  for (const o of KEY_OWNERS) {
    const a = earlier[o], b = later[o]
    if (!a || !b) { if (a ?? b) out[o] = { ...(a ?? b)! }; continue }
    out[o] = { cleared: a.cleared || b.cleared, streak: b.cleared ? b.streak : a.streak + b.streak, total: a.total + b.total, cls: b.cls ?? a.cls, at: b.at ?? a.at, okAt: b.okAt ?? a.okAt }
  }
  return out
}
// One write-only transaction (so it begins as a write transaction on SQLite): no statement reads before it writes.
function* statements(t: Tx, tallies: Tallies): TxBody<void> {
  for (const o of KEY_OWNERS) {
    const x = tallies[o]
    if (!x) continue
    // the row exists from the first outcome on (ADD of 0), then the success ends the run, then the refusals after it count
    if (x.cleared || x.streak > 0) yield* t.run(ADD, [key(o, 'streak'), x.cleared ? 0 : x.streak])
    if (x.cleared) {
      yield* t.run(END_RUN, [key(o, 'streak'), key(o, 'refused_at'), x.okAt ?? 0])
      if (x.streak > 0) yield* t.run(ADD, [key(o, 'streak'), x.streak])
    }
    if (x.total > 0) yield* t.run(ADD, [key(o, 'refused_total'), x.total])
    if (x.cls && x.at !== null) { yield* t.run(SET, [key(o, 'class'), CLASS_CODE[x.cls]]); yield* t.run(SET, [key(o, 'refused_at'), x.at]) }
    if (x.okAt !== null) yield* t.run(SET_LATER, [key(o, 'ok_at'), x.okAt])
  }
}

// Writes one outcome now. For the health check's own tests and tools; the app's call sites use noteModelOutcome.
export async function recordModelOutcome(db: Db, owner: KeyOwner, outcome: 'ok' | RefusalClass, nowS: number = Math.floor(Date.now() / 1000)): Promise<void> {
  const t: Tallies = {}
  add(t, owner, outcome, nowS)
  await db.tx(tx => statements(tx, t))
}

// null for an owner = no call with that owner's key has been recorded (neither a refusal nor a success).
export async function readModelCredential(db: Db): Promise<ModelCredentialRecord> {
  const keys = KEY_OWNERS.flatMap(o => FIELDS.map(f => key(o, f)))
  const rows = await db.all<{ k: string; v: number | string }>(`SELECT k, v FROM work_queue_meta WHERE k IN (${keys.map(() => '?').join(',')})`, keys)
  const v = new Map(rows.map(r => [r.k, Number(r.v)]))
  const whole = (n: number | undefined) => (n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : null)
  const out = {} as ModelCredentialRecord
  for (const o of KEY_OWNERS) {
    const streak = whole(v.get(key(o, 'streak')))
    if (streak === null) { out[o] = null; continue }
    out[o] = { refused_in_a_row: streak, refused_total: whole(v.get(key(o, 'refused_total'))) ?? 0, class: streak > 0 ? CLASS_OF[v.get(key(o, 'class')) ?? 0] ?? null : null, refused_at: whole(v.get(key(o, 'refused_at'))), ok_at: whole(v.get(key(o, 'ok_at'))) }
  }
  return out
}

// The store the outcomes go to: the app's SQLite handle (written without waiting for a lock), a Db, or a function that
// gives one. now: the clock for the stored times, in epoch seconds.
export type OutcomeStore = DbLike | (() => Promise<Db>)
export interface ModelKeyScope { owner: KeyOwner; db: OutcomeStore; now?: () => number }
// The store a call site's outcomes go to: the one the health check reads (getDb(): Postgres when DATABASE_URL is set), else the
// caller's own SQLite handle, which in the app is the same file.
export const credentialStore = (handle: DbLike): OutcomeStore => (process.env.DATABASE_URL ? getDb : handle)
const scope = new AsyncLocalStorage<ModelKeyScope>()
export function withModelKeyOwner<T>(s: ModelKeyScope, f: () => T): T { return scope.run(s, f) }
export const modelKeyOwner = (): KeyOwner | null => scope.getStore()?.owner ?? null
// For a call path that learns whose key it uses only after it has started (lib/outreach/draft-llm.ts, lib/scan/icp-from-site.ts).
// No scope: nothing.
export function setModelKeyOwner(owner: KeyOwner): void { const s = scope.getStore(); if (s) s.owner = owner }

export const FLUSH_MS = 2000
export const OK_EVERY_MS = 30_000
const STORE_WAIT_MS = 1000
const MAX_TRIES = 5
// What has not been written yet, per store (lib/db/pg-inventory.ts STATE_NOTES). Emptied by every flush.
const pending = new Map<OutcomeStore, { tallies: Tallies; tries: number }>()
// When this process last wrote a bare success per store and owner (0 after it wrote a refusal).
const lastOkWrite = new WeakMap<OutcomeStore, Partial<Record<KeyOwner, number>>>()
let timer: ReturnType<typeof setTimeout> | null = null
let writeFailureReported = false

// Called by a model call site with the outcome it read. Synchronous and in memory: it never reads a body, never touches
// the store and never throws. refusalsOnly: for a request that costs nothing (a token count).
export function noteModelOutcome(o: ProviderOutcome, opts: { refusalsOnly?: boolean } = {}): void {
  try {
    const s = scope.getStore()
    if (!s) return
    const outcome = credentialOutcome(o)
    if (!outcome || (outcome === 'ok' && opts.refusalsOnly)) return
    let p = pending.get(s.db)
    if (!p) pending.set(s.db, p = { tallies: {}, tries: 0 })
    add(p.tallies, s.owner, outcome, s.now ? s.now() : Math.floor(Date.now() / 1000))
    if (!timer) { timer = setTimeout(() => { void flushModelOutcomes() }, FLUSH_MS); timer.unref?.() }
  } catch { /* the record is best effort: a model call is never failed by it */ }
}
// lib/llm/spend-guard.ts is bundled for the browser and cannot import this module: it reports through provider-outcome.ts
listenForProviderOutcomes(noteModelOutcome)

const isSqliteHandle = (s: OutcomeStore): s is Database.Database => typeof s !== 'function' && !('tx' in s && 'kind' in s)
const storeLate = () => Object.assign(new Error('the model outcome store did not answer in time'), { name: 'TimeoutError' })
async function write(store: OutcomeStore, tallies: Tallies): Promise<void> {
  if (isSqliteHandle(store)) {
    // Never wait for another writer here: this runs on the event loop, and a wait would stop every request for its length.
    const before = store.pragma('busy_timeout', { simple: true })
    store.pragma('busy_timeout = 0')
    try { sqliteTransaction(store, t => statements(t, tallies)) } finally { store.pragma(`busy_timeout = ${Number.isSafeInteger(before) ? before : 5000}`) }
    return
  }
  let late: ReturnType<typeof setTimeout> | undefined
  const work = (async () => { const db = typeof store === 'function' ? await store() : store; await db.tx(t => statements(t, tallies)) })()
  work.catch(() => {})
  try { await Promise.race([work, new Promise<never>((_, rej) => { late = setTimeout(() => rej(storeLate()), STORE_WAIT_MS) })]) } finally { clearTimeout(late) }
}

// The owners whose STORED run of refusals is not over, whoever wrote it. A read; on SQLite it does not wait for a lock.
// A store that cannot be read is treated as "all of them": the success is written rather than skipped.
async function refusedInStore(store: OutcomeStore, owners: KeyOwner[]): Promise<Set<KeyOwner>> {
  try {
    const keys = owners.map(o => key(o, 'streak'))
    const sql = `SELECT k FROM work_queue_meta WHERE v > 0 AND k IN (${keys.map(() => '?').join(',')})`
    let rows: { k: string }[]
    if (isSqliteHandle(store)) {
      const before = store.pragma('busy_timeout', { simple: true })
      store.pragma('busy_timeout = 0')
      try { rows = await sqliteDb(store).all<{ k: string }>(sql, keys) } finally { store.pragma(`busy_timeout = ${Number.isSafeInteger(before) ? before : 5000}`) }
    } else {
      let late: ReturnType<typeof setTimeout> | undefined
      const work = (async () => (typeof store === 'function' ? await store() : store).all<{ k: string }>(sql, keys))()
      work.catch(() => {})
      try { rows = await Promise.race([work, new Promise<never>((_, rej) => { late = setTimeout(() => rej(storeLate()), STORE_WAIT_MS) })]) } finally { clearTimeout(late) }
    }
    return new Set(owners.filter(o => rows.some(r => r.k === key(o, 'streak'))))
  } catch { return new Set(owners) }
}

// Writes what is pending, once per store. Called by the timer; tests and a shutdown may call it. Never throws.
export async function flushModelOutcomes(): Promise<void> {
  if (timer) { clearTimeout(timer); timer = null }
  const batch = [...pending.entries()]
  pending.clear()
  const t = Date.now()
  for (const [store, p] of batch) {
    const oks = lastOkWrite.get(store) ?? {}
    // A success with nothing else to say, written by this process a moment ago, is nothing new: unless the store says
    // the key is refused (another process wrote that since). Then it is written now, so a success anywhere ends the red.
    const quiet = KEY_OWNERS.filter(o => { const x = p.tallies[o]; return !!x && x.cleared && x.total === 0 && !!oks[o] && t - oks[o] < OK_EVERY_MS })
    const refused = quiet.length ? await refusedInStore(store, quiet) : new Set<KeyOwner>()
    const tallies: Tallies = {}
    for (const o of KEY_OWNERS) { const x = p.tallies[o]; if (x && !(quiet.includes(o) && !refused.has(o))) tallies[o] = x }
    if (!Object.keys(tallies).length) continue
    try {
      await write(store, tallies)
      for (const o of KEY_OWNERS) { const x = tallies[o]; if (x) oks[o] = x.total === 0 ? t : 0 }
      lastOkWrite.set(store, oks)
    } catch (e) {
      // kept and written with the next tally; given up after MAX_TRIES so a store that is gone does not grow a backlog
      if (p.tries + 1 < MAX_TRIES) {
        const again = pending.get(store)
        pending.set(store, { tallies: merge(tallies, again?.tallies ?? {}), tries: p.tries + 1 })
      } else if (!writeFailureReported) {
        // once per process: a store that cannot take the record means the health check cannot see refusals
        writeFailureReported = true
        captureError(e, { source: 'health', where: 'model-credential:record' })
      }
    }
  }
  if (pending.size && !timer) { timer = setTimeout(() => { void flushModelOutcomes() }, FLUSH_MS); timer.unref?.() }
}
// for tests: forget what this process has not written and what it remembers writing
export function resetModelOutcomeMemory(): void { if (timer) { clearTimeout(timer); timer = null } pending.clear(); writeFailureReported = false }
