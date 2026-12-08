// What the model provider answered the app's most recent real calls, kept where the deep health check can read it
// (GetFoolish/dazl-qa#31, #32). On 2026-12-08 the model account ran out of credit, no search could run, and deep
// health stayed green because it only checked that a key was PRESENT.
//
// Provider-neutral: nothing here imports a vendor's SDK or names a vendor's address. A call site hands over the HTTP
// answer it got (noteModelAnswer); the status, and for a 4xx the provider's error type and message, are reduced to one
// of two classes or to nothing:
//   key_rejected    the provider refused the key (401, 403)
//   out_of_credit   the provider refused because the account cannot pay (402, a billing error type, or a 4xx whose
//                   message says the credit balance or quota is used up)
//   (nothing)       anything else: a rate limit, a server fault, a timeout, a malformed request. Neither a refusal of
//                   the credential nor proof that it works, so nothing is recorded and the run of refusals stands.
// A 2xx answer is a success and ends that owner's run of refusals.
//
// Whose key it was comes from the caller's scope (withModelKeyOwner), never from the key:
//   trial      the operator's key funding a free scan (DAZL_TRIAL_ANTHROPIC_KEY, lib/scan/trial.ts)
//   platform   the same operator key used outside a scan (lib/outreach/draft-llm.ts 'polish_platform')
//   customer   a workspace's own saved key. Its refusal is the customer's matter: counted, never a red check.
// A call made outside any scope records nothing.
//
// Where: the existing global key/value table work_queue_meta (k TEXT PRIMARY KEY, v integer; SQLite and Postgres, no
// tenant data, lib/tenant/scope.ts), four whole numbers per owner under 'model:<owner>:...'. No new table. What is
// stored is counts, a class number and a time. Never the key or any part of it, the provider's message, a request id,
// a tenant or a job.
// Writing: a refusal is one transaction of four upserts (writes only, so it begins as a write transaction on SQLite).
// A success is one statement per app key owner that changes a row only when a run of refusals is standing, and a
// process sends it at most once every OK_EVERY_MS per owner unless it has itself recorded a refusal since: a healthy
// scan's calls do not each touch the store. (So a refusal recorded by ANOTHER process is cleared by this one's next
// success up to OK_EVERY_MS late.) trial and platform are the same operator key, so a success with either clears both.
// A store that cannot be written, or does not answer within STORE_WAIT_MS, never changes or holds the model call.
// A token count (a path ending /count_tokens) costs nothing and may be answered for an account that cannot pay: its
// refusal is recorded, its success is not.
import { AsyncLocalStorage } from 'node:async_hooks'
import { asDb, getDb, type Db, type DbLike } from '../db/client.ts'
import { captureError } from './errors.ts'

export type KeyOwner = 'trial' | 'platform' | 'customer'
export type RefusalClass = 'key_rejected' | 'out_of_credit'
export const KEY_OWNERS: readonly KeyOwner[] = ['trial', 'platform', 'customer']
// the owners whose refusal is the app's own problem (a red check)
export const APP_KEY_OWNERS: readonly KeyOwner[] = ['trial', 'platform']
const CLASS_CODE: Record<RefusalClass, number> = { key_rejected: 1, out_of_credit: 2 }
const CLASS_OF: Record<number, RefusalClass> = { 1: 'key_rejected', 2: 'out_of_credit' }
// The only words about a refusal that ever leave the server. Fixed here; nothing from the provider is quoted.
export const REFUSAL_WORDS: Record<RefusalClass, string> = { key_rejected: 'key rejected', out_of_credit: 'credit balance too low' }

const OUT_OF_CREDIT_TYPE = /^(billing_error|insufficient_quota|payment_required|billing_not_active|insufficient_funds)$/
const OUT_OF_CREDIT_WORDS = /credit balance|insufficient (credits?|quota|funds|balance)|exceeded your current quota|billing (details|hard limit)|payment required/i

// status: the HTTP status. type, message: the provider's own error type (or code) and message, when its body had them.
export function classifyRefusal(status: number, type?: string | null, message?: string | null): RefusalClass | null {
  if (status < 400 || status >= 500) return null
  if (status === 402) return 'out_of_credit'
  if ((type && OUT_OF_CREDIT_TYPE.test(type)) || (message && OUT_OF_CREDIT_WORDS.test(message))) return 'out_of_credit'
  if (status === 401 || status === 403) return 'key_rejected'
  return null
}

export function refusalSentence(owner: KeyOwner, inARow: number, cls: RefusalClass): string {
  return `the model provider refused the last ${inARow === 1 ? 'call' : `${inARow} calls`} with the ${owner} key: ${REFUSAL_WORDS[cls]}`
}

export interface OwnerRecord { refused_in_a_row: number; refused_total: number; class: RefusalClass | null; refused_at: number | null }
export type ModelCredentialRecord = Record<KeyOwner, OwnerRecord | null>

const FIELDS = ['streak', 'class', 'refused_at', 'refused_total'] as const
const key = (owner: KeyOwner, field: (typeof FIELDS)[number]) => `model:${owner}:${field}`
const BUMP = 'INSERT INTO work_queue_meta (k, v) VALUES (?, 1) ON CONFLICT (k) DO UPDATE SET v = work_queue_meta.v + 1'
const SET = 'INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v'
// changes a row only while a run of refusals is standing (or when no call was ever recorded for this owner)
const CLEAR = 'INSERT INTO work_queue_meta (k, v) VALUES (?, 0) ON CONFLICT (k) DO UPDATE SET v = 0 WHERE work_queue_meta.v <> 0'

export async function recordModelOutcome(db: Db, owner: KeyOwner, outcome: 'ok' | RefusalClass, nowS: number = Math.floor(Date.now() / 1000)): Promise<void> {
  if (outcome === 'ok') {
    // the operator's key under either name: one success proves it for both (the second row is made only if it exists)
    await db.run(CLEAR, [key(owner, 'streak')])
    for (const other of APP_KEY_OWNERS) if (APP_KEY_OWNERS.includes(owner) && other !== owner) await db.run('UPDATE work_queue_meta SET v = 0 WHERE k = ? AND v <> 0', [key(other, 'streak')])
    return
  }
  await db.tx(function* (t) {
    yield* t.run(BUMP, [key(owner, 'streak')])
    yield* t.run(BUMP, [key(owner, 'refused_total')])
    yield* t.run(SET, [key(owner, 'class'), CLASS_CODE[outcome]])
    yield* t.run(SET, [key(owner, 'refused_at'), nowS])
  })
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
    out[o] = { refused_in_a_row: streak, refused_total: whole(v.get(key(o, 'refused_total'))) ?? 0, class: streak > 0 ? CLASS_OF[v.get(key(o, 'class')) ?? 0] ?? null : null, refused_at: whole(v.get(key(o, 'refused_at'))) }
  }
  return out
}

// db: the store the outcome is written to (the same one the health check reads). bodyWaitMs: how long a refused
// answer's error body may take to arrive before the status alone is used.
// storeWaitMs: how long the store may take to accept the record before it is given up.
export interface ModelKeyScope { owner: KeyOwner; db: Db | (() => Promise<Db>); bodyWaitMs?: number; storeWaitMs?: number; now?: () => number }
// The store a call site's outcomes go to: the one the health check reads (getDb(): Postgres when DATABASE_URL is set), else the
// caller's own SQLite handle, which in the app is the same file.
export const credentialStore = (handle: DbLike): Db | (() => Promise<Db>) => (process.env.DATABASE_URL ? getDb : asDb(handle))
const scope = new AsyncLocalStorage<ModelKeyScope>()
export function withModelKeyOwner<T>(s: ModelKeyScope, f: () => T): T { return scope.run(s, f) }
export const modelKeyOwner = (): KeyOwner | null => scope.getStore()?.owner ?? null
// For a call path that learns whose key it uses only after it has started (lib/outreach/draft-llm.ts). No scope: nothing.
export function setModelKeyOwner(owner: KeyOwner): void { const s = scope.getStore(); if (s) s.owner = owner }

const MAX_ERROR_BODY_BYTES = 16_384
const BODY_WAIT_MS = 1500
// The provider's error type and message from a refused answer's body: at most MAX_ERROR_BODY_BYTES, within waitMs.
// Anything else (too long, too slow, not JSON) is no detail at all. The text is used to pick a class and then dropped.
async function errorDetail(res: Response, waitMs: number): Promise<{ type?: string; message?: string }> {
  const reader = res.body?.getReader()
  if (!reader) return {}
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    const late = new Promise<'late'>(r => { timer = setTimeout(() => r('late'), waitMs) })
    for (;;) {
      const step = await Promise.race([reader.read(), late])
      if (step === 'late') return {}
      if (step.done) break
      size += step.value.byteLength
      if (size > MAX_ERROR_BODY_BYTES) return {}
      chunks.push(step.value)
    }
    const j = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: unknown; type?: unknown; code?: unknown; message?: unknown } | null
    const e = j && typeof j === 'object' ? (j.error && typeof j.error === 'object' ? j.error as { type?: unknown; code?: unknown; message?: unknown } : j) : {}
    const str = (x: unknown) => (typeof x === 'string' ? x : undefined)
    const code = str(e.code), type = str(e.type)
    return { type: code && OUT_OF_CREDIT_TYPE.test(code) ? code : type, message: str(e.message) ?? (j && typeof j === 'object' ? str(j.error) : undefined) }
  } catch { return {} } finally { clearTimeout(timer); reader.cancel().catch(() => {}) }
}

// What one HTTP answer from a model provider says about the key: 'ok' (2xx), a refusal class, or null (says nothing).
// A 2xx body is not read; a 4xx body is consumed (bounded, within waitMs) and then dropped.
export async function answerClass(res: Response, waitMs: number = BODY_WAIT_MS): Promise<'ok' | RefusalClass | null> {
  if (res.ok) return 'ok'
  if (res.status < 400 || res.status >= 500 || res.status === 408) return null
  if (res.status === 401 || res.status === 402) return classifyRefusal(res.status)
  const d = await errorDetail(res, waitMs)
  return classifyRefusal(res.status, d.type, d.message)
}

const STORE_WAIT_MS = 1000
export const OK_EVERY_MS = 30_000
// when this process last recorded a success per owner (0 = not since its last recorded refusal). Per process on purpose: see the top.
const lastOk: Record<KeyOwner, number> = { trial: 0, platform: 0, customer: 0 }
class StoreLate extends Error { constructor() { super('the model outcome store did not answer in time'); this.name = 'TimeoutError' } }
let writeFailureReported = false
// Called by a model call site with the HTTP answer it received. A 2xx is left untouched (the body is not read here);
// the body of a 4xx is consumed, so hand over a clone where the caller reads a refused answer's body afterwards.
// refusalsOnly: for a request that costs nothing (a token count): its success is not proof the key can pay.
// Never throws, and never waits longer than the scope's bodyWaitMs plus storeWaitMs.
export async function noteModelAnswer(res: Response, o: { refusalsOnly?: boolean } = {}): Promise<void> {
  const s = scope.getStore()
  if (!s) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await answerClass(res, s.bodyWaitMs)
    if (!outcome || (outcome === 'ok' && o.refusalsOnly)) return
    const owner = s.owner, t = Date.now()
    if (outcome === 'ok' && lastOk[owner] && t - lastOk[owner] < OK_EVERY_MS) return
    const write = (async () => { const db = typeof s.db === 'function' ? await s.db() : s.db; await recordModelOutcome(db, owner, outcome, s.now ? s.now() : undefined) })()
    write.catch(() => {})
    await Promise.race([write, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new StoreLate()), s.storeWaitMs ?? STORE_WAIT_MS) })])
    if (outcome === 'ok') lastOk[owner] = t
    else for (const k of KEY_OWNERS) lastOk[k] = 0
  } catch (e) {
    // once per process: a store that cannot take the record means the health check cannot see refusals
    if (!writeFailureReported) { writeFailureReported = true; captureError(e, { source: 'health', where: 'model-credential:record' }) }
  } finally { clearTimeout(timer) }
}
// for tests: forget what this process has recorded
export function resetModelOutcomeMemory(): void { for (const k of KEY_OWNERS) lastOk[k] = 0; writeFailureReported = false }
