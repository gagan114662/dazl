import type { DbLike } from '../db/client.ts'
import { SpendGuard, SpendRefused } from '../llm/spend-guard.ts'
import { attemptFence, OWNED_ATTEMPT, type ScanAttempt } from './lifecycle-sql.ts'

const SAVE_JOB_RESERVATION = `UPDATE scan_jobs SET spend_reserved_usd = ? WHERE ${OWNED_ATTEMPT}`

export function scanJobSpendGuard(db: DbLike, job: ScanAttempt & { spend_reserved_usd?: number | null }, limit: number): SpendGuard {
  const reserved = Number(job.spend_reserved_usd ?? 0)
  const fence = attemptFence(job)
  const check = (changed: number) => { if (changed !== 1) throw new SpendRefused('ownership_lost') }
  if ('kind' in db) return new SpendGuard(limit, reserved, async usd => check((await db.run(SAVE_JOB_RESERVATION, [usd, ...fence])).changes))
  const guard = new SpendGuard(limit, reserved)
  guard.persist = usd => check(db.prepare(SAVE_JOB_RESERVATION).run(usd, ...fence).changes)
  return guard
}
