// Limits shared by every process, on the app's own store (#1396). Two shapes, both built on the named leases of
// lib/shared/lease.ts (the app_leases table; no table of their own):
//
//   takeTurn  - at most one call at a time per key, and at least a gap between the end of one call and the start of
//               the next. A turn is the key's lease; finishing it keeps the row for the gap instead of deleting it.
//   holdSlot  - at most `limit` holders per key at once: one lease per slot number, the first free one wins.
//
// What holds, and how far:
//   - Across processes and restarts: the state is the row, not anyone's memory.
//   - A holder that dies: its lease runs out (holdMs / ttlMs after its last renewal) and the turn or slot is free again.
//     A live holder renews in the background (the lease heartbeat), so a long call does not lose its place.
//   - Bounded waits: a caller waits at most maxWaitMs in total (counted in time slept, so a clock that jumps cannot
//     stretch it), then gets null and must not make the call. maxWaitMs 0 never waits.
//   - Clocks: a row's expiry is only ever compared with the reader's own clock, and no decision compares two rows'
//     times with each other. On SQLite every process is on one host and one clock. Between hosts, a clock that is S
//     behind the holder's waits up to S longer and one that is S ahead takes over up to S early; the error is never
//     more than the skew, and a holder only moves its own expiry forward while it holds.
//   - Names: `kind:scope` plus, when the key has a subject, a hash of it. The scope is a fixed label from code. A
//     subject may be anything (a host, a tenant) and is never stored in clear.
import { createHash } from 'node:crypto'
import { getDb, sqliteDb } from '../db/client.ts'
import type { Db, DbLike } from '../db/client.ts'
import { migratePlatform } from '../db/platform-tables.ts'
import { tryLease } from './lease.ts'

export interface LimitKey { scope: string; subject?: string }
const SCOPE = /^[a-z][a-z0-9-]{0,39}$/
export function limitName(kind: 'gap' | 'slot', key: LimitKey, slot?: number): string {
  if (!SCOPE.test(key.scope)) throw new Error('a limit scope is a short fixed label (a-z, 0-9, -)')
  const subject = key.subject === undefined ? '' : `:${createHash('sha256').update(key.subject).digest('hex').slice(0, 32)}`
  return `${kind}:${key.scope}${subject}${slot === undefined ? '' : `:${slot}`}`
}

export interface WaitOptions {
  maxWaitMs: number
  clock?: () => number
  sleep?: (ms: number) => Promise<void>
  heartbeat?: boolean
  // How often a waiter looks again while the key is held by a call in flight (its end is not known in advance).
  pollMs?: number
}
const POLL_MS = 1_000
const realSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
// A lease must leave its holder a third of its life to notice it is gone; these holders make one call and never ask.
const leaseOptions = (ttlMs: number, o: Pick<WaitOptions, 'clock' | 'heartbeat'>) =>
  ({ ttlMs, stepBudgetMs: Math.max(1, Math.floor(ttlMs / 3)), heartbeat: o.heartbeat, clock: o.clock })

// Sleeps towards `until` (a row's expiry, when known) without passing what is left of the bound. Returns the time slept.
async function pause(left: number, until: number | undefined, o: WaitOptions): Promise<number> {
  const now = (o.clock ?? Date.now)()
  const poll = Math.max(1, o.pollMs ?? POLL_MS)
  const ms = Math.max(1, Math.min(left, poll, until !== undefined && until > now ? until - now : poll))
  await (o.sleep ?? realSleep)(ms)
  return ms
}

export interface Turn {
  // Call when the call has ended, with the gap the next caller must leave. Never throws for a turn already lost.
  finish(gapMs: number): Promise<void>
}
// holdMs: how long a turn stays taken if its holder never finishes and never renews (it died).
export async function takeTurn(db: Db, key: LimitKey, o: WaitOptions & { holdMs: number }): Promise<Turn | null> {
  const name = limitName('gap', key)
  let waited = 0
  for (;;) {
    const lease = await tryLease(db, name, leaseOptions(o.holdMs, o))
    if (lease) return { finish: gapMs => lease.release(gapMs) }
    if (waited >= o.maxWaitMs) return null
    const row = await db.get<{ expires_at: number }>('SELECT expires_at FROM app_leases WHERE name = ?', [name])
    waited += await pause(o.maxWaitMs - waited, row ? Number(row.expires_at) : undefined, o)
  }
}

export interface Held { readonly slot: number; release(): Promise<void> }
// ttlMs: how long a slot stays taken if its holder stops renewing (it died). maxWaitMs defaults to 0: no waiting.
export async function holdSlot(db: Db, key: LimitKey, limit: number, o: Partial<WaitOptions> & { ttlMs: number }): Promise<Held | null> {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1_000) throw new Error('a slot limit is a whole number from 0 to 1000')
  const wait: WaitOptions = { ...o, maxWaitMs: o.maxWaitMs ?? 0 }
  let waited = 0
  for (;;) {
    for (let slot = 0; slot < limit; slot++) {
      const lease = await tryLease(db, limitName('slot', key, slot), leaseOptions(o.ttlMs, o))
      if (lease) return { slot, release: () => lease.release() }
    }
    if (waited >= wait.maxWaitMs) return null
    waited += await pause(wait.maxWaitMs - waited, undefined, wait)
  }
}

// The store the limits of a caller that holds the app's SQLite handle live in: Postgres once DATABASE_URL is set (as
// the shared scan queue chooses, lib/scan/runner.ts), otherwise that same handle, with the lease table made if this
// handle has not got it yet.
const prepared = new WeakSet<object>()
export async function limitStore(d: DbLike): Promise<Db> {
  if (process.env.DATABASE_URL) return getDb()
  if ('tx' in d && 'kind' in d) return d
  if (!prepared.has(d)) { migratePlatform(d); prepared.add(d) }
  return sqliteDb(d)
}
