import { createHash } from 'node:crypto'
import type { Db, Tx, TxBody } from '../db/client.ts'

// GetFoolish/dazl-qa#43: a start request (POST /api/scan) may name itself, in the Idempotency-Key header or as
// operation_key in the JSON body. The key is stored on the job it started (scan_jobs.operation_key, with a hash of the
// brief in operation_hash), so the key and the job are written in one transaction (the admission
// transaction) and can never disagree. A repeat with the same key from the same workspace within OPERATION_KEY_TTL_S is answered
// with that job; nothing is started, reserved or counted for it. A key is only ever read together with its workspace
// (user_id), so one workspace's key says nothing about another's job. No key: none of this runs.
export const OPERATION_KEY_HEADER = 'idempotency-key'
export const OPERATION_KEY_TTL_S = 24 * 60 * 60
// 8 to 128 of letters, digits and . _ : - (a UUID, a hex string or a prefixed id all fit; nothing that needs escaping).
const OPERATION_KEY = /^[A-Za-z0-9._:-]{8,128}$/

// The key a request carries: null when it carries none, false when what it carries is not a usable key (wrong type,
// length or characters, or a header and a body that name different keys).
export function requestOperationKey(header: string | null, body: unknown): string | null | false {
  const inBody = body !== null && typeof body === 'object' && 'operation_key' in body ? (body as { operation_key: unknown }).operation_key : undefined
  if (header === null && inBody === undefined) return null
  for (const k of [header, inBody]) if (k !== null && k !== undefined && !(typeof k === 'string' && OPERATION_KEY.test(k))) return false
  if (header !== null && inBody !== undefined && header !== inBody) return false
  return (header ?? inBody) as string
}

// Object keys sorted at every depth, so the same brief hashes the same whatever order its fields were written in.
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])]))
  return v
}
// What the request asks for, as sent: every body field except the key itself and estimate_ack (the price confirmation,
// which names an estimate, not a search). Same key + a different hash = a different brief under a used key.
export function briefHash(body: unknown): string {
  const brief = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'operation_key' && k !== 'estimate_ack')) : body
  return createHash('sha256').update(JSON.stringify(canonical(brief)) ?? 'null').digest('hex')
}

export interface StartedOperation { job_id: string; status: string; same: boolean }
// The job this workspace started under this key inside the window. Always read with the workspace, never by key alone.
const STARTED_SQL = 'SELECT id, status, operation_hash FROM scan_jobs WHERE user_id = ? AND operation_key = ? AND created_at > ?'
type StartedRow = { id: string; status: string; operation_hash: string | null }
const windowStart = (nowS: number) => nowS - OPERATION_KEY_TTL_S
const nowSeconds = () => Math.floor(Date.now() / 1000)
// same: the brief is the one the key was first used for
const started = (row: StartedRow | undefined, hash: string): StartedOperation | null => row ? { job_id: row.id, status: row.status, same: row.operation_hash === hash } : null

export async function startedOperation(db: Db, tenantId: string, key: string, hash: string, nowS = nowSeconds()): Promise<StartedOperation | null> {
  return started(await db.get<StartedRow>(STARTED_SQL, [tenantId, key, windowStart(nowS)]), hash)
}
// The same read inside the admission transaction (lib/db/admit-scan.ts), where a start that committed first is visible.
export function* startedOperationTx(t: Tx, tenantId: string, key: string, hash: string, nowS = nowSeconds()): TxBody<StartedOperation | null> {
  return started(yield* t.get<StartedRow>(STARTED_SQL, [tenantId, key, windowStart(nowS)]), hash)
}

// Names the job just created, inside the transaction that created it. A key this workspace used more than a day ago is
// forgotten first, so the key names one job at a time (the unique index scan_jobs_operation_key holds that).
export function* bindOperationKey(t: Tx, tenantId: string, jobId: string, key: string, hash: string, nowS = nowSeconds()): TxBody<void> {
  yield* t.run('UPDATE scan_jobs SET operation_key = NULL, operation_hash = NULL WHERE user_id = ? AND operation_key = ? AND created_at <= ?', [tenantId, key, windowStart(nowS)])
  yield* t.run('UPDATE scan_jobs SET operation_key = ?, operation_hash = ? WHERE id = ? AND user_id = ?', [key, hash, jobId, tenantId])
}
