// #2323 and #2328. The scan store may be on a different engine from the queue.
// Select a bounded window in the store that actually owns run_on. Never pass a
// truncated list of jobs to exclude: anything outside this window is ineligible.
import type { Db, Param } from '../db/client.ts'
import { DEFAULT_MAX_ATTEMPTS } from './types.ts'

type Role = { live: boolean; build: string | null }
type Scan = { id: string; user_id: string; insert_seq: number | string }
type Item = { id: string; tenant_id: string; kind: string; status: string }

export const SCAN_PAGE = 64
const marks = (items: unknown[]) => items.map(() => '?').join(', ')
const owned = '(run_on = ? OR (? = 1 AND run_on IS NULL))'
const roleArgs = (role: Role): Param[] => [role.build, role.live ? 1 : 0]

async function windowOf(domain: Db, queue: Db, role?: Role) {
  const scope = role ? JSON.stringify([role.live, role.build]) : 'all'
  const cursor = 'scan:after:' + scope, end = 'scan:end:' + scope
  const progress = await queue.all<{ k: string; v: number | string }>('SELECT k, v FROM work_queue_meta WHERE k IN (?, ?)', [cursor, end])
  const after = Number(progress.find(r => r.k === cursor)?.v ?? 0)
  const through = Number(progress.find(r => r.k === end)?.v ?? 0)
  const where = `status = 'pending' AND (funded_by = 'trial' OR user_id IN (SELECT tenant_id FROM tenant_llm_keys))
    ${role ? `AND ${owned}
       AND NOT EXISTS (SELECT 1 FROM scan_spend_calls c WHERE c.scan_job_id = scan_jobs.id AND c.user_id = scan_jobs.user_id AND c.status = 'reserved')` : ''}`
  const params = role ? roleArgs(role) : []
  const page = await domain.all<Scan>(
    `SELECT id, user_id, insert_seq FROM scan_jobs WHERE ${where}
       AND insert_seq > ? AND insert_seq <= ? ORDER BY insert_seq LIMIT ?`,
    [...params, after || -1, through || Number.MAX_SAFE_INTEGER, SCAN_PAGE + 1])
  const more = page.length > SCAN_PAGE
  if (more) page.pop()
  // A moving tail cannot prevent wraparound. The next lap also finds retries
  // and scans that only became funded after the cursor passed them.
  const high = more ? through || Number((await domain.get<{ n: number | string }>('SELECT MAX(insert_seq) AS n FROM scan_jobs'))!.n) : 0
  const next = more ? Number(page.at(-1)!.insert_seq) : 0
  if (more || after) {
    // Reserve space for other tenants even when this entire page belongs to one.
    // Only identifiers cross the store boundary. The queue's round-robin token
    // and in-flight counts still decide which of these tenants gets a slot.
    const heads = await domain.all<Scan>(
      `SELECT id, user_id, insert_seq FROM scan_jobs WHERE ${where} AND insert_seq IN (
         SELECT MIN(insert_seq) FROM scan_jobs WHERE ${where} GROUP BY user_id ORDER BY MIN(insert_seq) LIMIT ?
       ) ORDER BY insert_seq, id LIMIT ?`, [...params, ...params, SCAN_PAGE, SCAN_PAGE])
    const ids = new Set(page.map(r => r.id))
    for (const head of heads) if (!ids.has(head.id)) page.push(head)
  }
  return { page, cursor, end, after, next, high }
}

export async function mirrorWindow(domain: Db, queue: Db, now: number, role?: Role) {
  const { page, cursor, end, after, next, high } = await windowOf(domain, queue, role)
  const items = page.length ? await queue.all<Item>(
    `SELECT id, tenant_id, kind, status FROM work_queue WHERE id IN (${marks(page)})`, page.map(r => r.id)) : []
  const byId = new Map(items.map(r => [r.id, r]))
  const candidates: Scan[] = [], allowed: string[] = []
  for (const r of page) {
    const item = byId.get(r.id)
    if (item && item.kind !== 'scan') continue
    if (!item || item.status === 'done' || item.status === 'failed') candidates.push(r)
    else if (r.user_id !== item.tenant_id) continue
    allowed.push(r.id)
  }
  if (!candidates.length && !after && !next) return { added: 0, allowed }
  const added = await queue.tx(function* (t) {
    // Only a terminal row can start a fresh epoch. Never reset a pending job's
    // backoff, a racing claim, or the global token that fences expired workers.
    let count = 0
    if (candidates.length) {
      const values = candidates.map(() => "(?, ?, 'scan', 'pending', 0, ?, ?, ?)").join(', ')
      count = (yield* t.run(
        `INSERT INTO work_queue (id, tenant_id, kind, status, attempts, max_attempts, not_before, created_at)
         VALUES ${values}
         ON CONFLICT (id) DO UPDATE SET tenant_id = excluded.tenant_id, status = 'pending', attempts = 0,
           max_attempts = excluded.max_attempts, not_before = excluded.not_before, created_at = excluded.created_at,
           claimed_at = NULL, lease_expires_at = NULL, claim_token = NULL, claimed_by = NULL, claim_log = NULL,
           last_error = NULL, dedupe_key = NULL
         WHERE work_queue.kind = 'scan' AND work_queue.status IN ('done', 'failed')`,
        candidates.flatMap(r => [r.id, r.user_id, DEFAULT_MAX_ATTEMPTS, now, now]))).changes
    }
    if (after || next) {
      // Advance only if this is still the page we read. A racing worker can
      // mirror the same page, but cannot skip a page or roll progress back.
      const moved = yield* t.run(
        'INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE work_queue_meta.v = ?',
        [cursor, next, after])
      if (moved.changes) yield* t.run('INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [end, high])
    }
    return count
  })
  return { added, allowed }
}

// A cancelled scan or one that exhausted its attempts cannot enter a pending
// window. Retire its stale queue row without spending a claim. A missing row on
// a split store may belong to another instance. A live lease must expire first.
export async function finishClosedScans(domain: Db, queue: Db, now: number, role: Role) {
  // Queue ids are strings and work_queue_meta has integer values. Keep the
  // last id in the key, scoped to this role. Advance under a per-role lock to
  // avoid skipping pages across instances. No queue or tenant token is used.
  const tag = 'scan:sweep:' + Buffer.from(JSON.stringify([role.live, role.build])).toString('hex') + ':'
  const items = await queue.tx(function* (t) {
    if (t.kind === 'pg') {
      yield* t.run('INSERT INTO work_queue_meta (k, v) VALUES (?, 0) ON CONFLICT (k) DO NOTHING', [tag])
      yield* t.get('SELECT v FROM work_queue_meta WHERE k = ? FOR UPDATE', [tag])
    }
    const previous = yield* t.get<{ k: string }>(
      'SELECT k FROM work_queue_meta WHERE k >= ? AND k < ? LIMIT 1', [tag + '0', tag + '1'])
    const after = previous?.k.slice(tag.length + 1) ?? ''
    const batch = yield* t.all<Item>(
      `SELECT id, tenant_id, status, kind FROM work_queue WHERE kind = 'scan' AND id > ?
         AND (status = 'pending' OR (status = 'claimed' AND lease_expires_at <= ?))
         ORDER BY id LIMIT ?`, [after, now, SCAN_PAGE + 1])
    if (previous) yield* t.run('DELETE FROM work_queue_meta WHERE k = ?', [previous.k])
    if (batch.length > SCAN_PAGE) {
      batch.pop()
      yield* t.run('INSERT INTO work_queue_meta (k, v) VALUES (?, 0)', [tag + '0' + batch.at(-1)!.id])
    }
    return batch
  })
  if (!items.length) return
  const finish = `UPDATE work_queue SET status = 'done', claimed_at = NULL, lease_expires_at = NULL, claim_token = NULL, dedupe_key = NULL, last_error = NULL
     WHERE kind = 'scan' AND (status = 'pending' OR (status = 'claimed' AND lease_expires_at <= ?))`
  if (domain === queue) {
    // Test existence across ALL builds in the update itself. A scan outside
    // this release's scope is not missing, even if it has already finished.
    await queue.run(
      `${finish} AND id IN (${marks(items)}) AND (
         NOT EXISTS (SELECT 1 FROM scan_jobs j WHERE j.id = work_queue.id)
         OR EXISTS (SELECT 1 FROM scan_jobs j WHERE j.id = work_queue.id AND ${owned}
           AND (j.status NOT IN ('pending', 'running') OR j.user_id <> work_queue.tenant_id)))`,
      [now, ...items.map(row => row.id), ...roleArgs(role)])
    return
  }
  const rows = await domain.all<{ id: string; user_id: string; status: string }>(
    `SELECT id, user_id, status FROM scan_jobs WHERE ${owned} AND id IN (${marks(items)})`,
    [...roleArgs(role), ...items.map(row => row.id)])
  const byId = new Map(items.map(r => [r.id, r]))
  const closed = rows.filter(r => (r.status !== 'pending' && r.status !== 'running') || byId.get(r.id)!.tenant_id !== r.user_id)
  if (closed.length) await queue.run(`${finish} AND id IN (${marks(closed)})`, [now, ...closed.map(r => r.id)])
}
