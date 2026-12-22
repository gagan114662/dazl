import { asDb, type DbLike } from '../db/client.ts'
import { randomInt } from 'node:crypto'
import { PooledGuard, reserveAllUsd, settleAll, SpendAccountingFailed, SpendRefused, type SpendGuard } from '../llm/spend-guard.ts'
import { reserveScanSpend, spendAttemptUncertain } from './spend-cap.ts'

export const NATIVE_SEARCH_ESTIMATED_CEILING_USD = 3.50

// Native search is deliberately a separate soft-estimate lane. All existing reservation caps are kept, including
// the stricter statutory/configured job cap and the owner's day/month windows; no estimate is a provider billing limit.
export async function reserveNativeSearch(guards: SpendGuard[], usd: number, checkOwned: () => void | Promise<void>,
  loop?: { db: DbLike; tenant: string; job: string; attempt: number; direct?: boolean }) {
  if (!Number.isFinite(usd) || usd <= 0 || !guards.length) throw new SpendRefused('cost_invalid')
  if (usd > NATIVE_SEARCH_ESTIMATED_CEILING_USD) throw new SpendRefused('over_limit')
  await checkOwned()
  const g = guards.map(x => {
    if (!(x instanceof PooledGuard) || x.trackPending) return x
    const tracked = new PooledGuard(x.pool, { trackPending: true })
    tracked.label = x.label
    return tracked
  })
  // Future tracked native holds share a typed identity within the existing 12-character period schema with the durable call row.
  // An interrupted reservation before the call row exists stays blocking, never inferred by amount or time.
  const nativePendingId = g.some(x => x instanceof PooledGuard && x.trackPending) ? 'n' + randomInt(36 ** 9).toString(36).padStart(9, '0') : undefined
  const held = await reserveAllUsd(g, usd, nativePendingId)
  const loopGuard = loop && nativePendingId ? g.some(x => !(x instanceof PooledGuard)) ? 'job' : 'cap' : undefined
  let transport
  try {
    await checkOwned()
    let ownerBooking: { id: string; bookedAt: number; loopGuard?: 'job' | 'cap' } | undefined
    if (nativePendingId) {
      const pool = [...held.pending.keys()][0]
      const bookedAt = pool && held.at.get(pool)
      if (held.pending.size !== 1 || typeof bookedAt !== 'number') throw new SpendRefused('reservation_invalid')
      ownerBooking = { id: nativePendingId, bookedAt, loopGuard: loop?.direct ? undefined : loopGuard }
    }
    transport = await reserveScanSpend('llm.anthropic.web_search', () => usd, ownerBooking)
    if (!transport) throw new SpendRefused('no_spend_context')
  } catch (e) {
    try { await settleAll(g, -usd, 0, held) } catch {
      try { await settleAll(g, -usd, 0, held) } catch (failure) { throw new SpendAccountingFailed(failure) }
    }
    throw e
  }
  const ownsLoop = async () => !loop || !!await asDb(loop.db).get(
    "SELECT 1 FROM scan_jobs WHERE id=? AND user_id=? AND attempts=? AND status='running' AND claimed_at IS NOT NULL",
    [loop.job, loop.tenant, loop.attempt])
  const stop = async () => {
    transport.uncertain()
    for (const x of guards) x.refused = true
    if (await ownsLoop()) for (const [x, pending] of held.pending) await x.pool.markFailed(pending)
  }
  // #2124: the request may have been billed and its cost is unknown. The scan's own row stays reserved and this attempt
  // pays for nothing more. On the owner's day and month the full estimate stands as spent and only its marker goes,
  // exactly as rejected() and a model call with no usage already do (lib/llm/spend-guard.ts settleCompletion). The
  // marker used to be marked failed here, which refused every later request of the owner until someone cleared it by
  // hand: one unrecorded search locked an account out of searching. A write that fails still ends in stop() below.
  const keep = async () => {
    transport.uncertain()
    for (const x of guards) x.refused = true
    await settleAll(g, 0, null, held)
  }
  let finished = false
  const once = async (fn: () => Promise<void>) => {
    if (finished) return
    finished = true
    // A late callback must not consume a terminal marker, even via keep() which
    // normally removes it without needing to update the transport row first.
    if (!await ownsLoop()) {
      transport.uncertain()
      for (const x of guards) x.refused = true
      return
    }
    try { await fn() } catch (e) { await stop().catch(() => {}); throw new SpendAccountingFailed(e) }
  }
  // The built-in loop can make several requests against one soft estimate. Record every
  // potential dispatch before handing control to fetch. A stopped worker must never resume
  // its loop under a different job's permission, even after the old hold becomes nonblocking.
  let sends = 0
  return {
    async beforeDispatch() {
      if (finished) throw new SpendRefused('ownership_lost')
      await checkOwned()
      if (!loop || !loopGuard || !nativePendingId) return
      const prefix = 'native_loop:' + loopGuard + ':'
      // Direct search already has a typed single-request receipt. A retry is possible
      // only after a proven refusal. Stamp it before the second and each subsequent
      // attempt so the original single-request proof cannot cover a repeated send.
      const stamp = (count: number) => loop.direct && count < 2 ? null : prefix + count
      const changed = await asDb(loop.db).run(`UPDATE scan_spend_calls SET reason = ?
        WHERE id = ? AND scan_job_id = ? AND user_id = ? AND attempt = ? AND status = 'reserved'
          AND kind = 'llm.anthropic.web_search' AND reason IS NOT DISTINCT FROM (?) AND actual_usd IS NULL AND settled_at IS NULL
          AND EXISTS (SELECT 1 FROM tenant_spend_pools WHERE tenant_id = ? AND period = ?
            AND reserved_usd = ? AND updated_at = scan_spend_calls.created_at AND reported_usd = 0 AND calls = 0)
          AND EXISTS (SELECT 1 FROM scan_jobs WHERE id = ? AND user_id = ? AND status = 'running'
            AND attempts = ? AND claimed_at IS NOT NULL)`,
        [stamp(sends + 1), nativePendingId, loop.job, loop.tenant, loop.attempt, stamp(sends),
          loop.tenant, 'p:' + nativePendingId, usd, loop.job, loop.tenant, loop.attempt])
      if (changed.changes !== 1) throw new SpendRefused('ownership_lost')
      sends++
    },
    async settle(actualUsd: number | null) {
      return once(async () => {
        if (actualUsd === null || !Number.isFinite(actualUsd) || actualUsd < 0) { await keep(); return }
        await transport.settle(actualUsd)
        if (spendAttemptUncertain()) throw new SpendAccountingFailed(new Error('native search settlement unavailable'))
        await settleAll(g, actualUsd - usd, actualUsd, held)
      })
    },
    // ranNothing (GetFoolish/dazl-qa#48): the caller holds the proof that the provider refused the request before running anything
    // (lib/llm/provider-refusal.ts classifyProviderAnswer said 'no', and no other request of the search was accepted or unanswered).
    async rejected(status: number, ranNothing = false) {
      return once(async () => {
        // Only an answer proven to have run nothing takes the zero-usage path: the provider's authenticated, pre-generation
        // rate-limit envelope, or a refusal the caller proved. Other refusals keep the estimate without blocking a later independent attempt.
        const actual = status === 429 || ranNothing ? 0 : null
        await transport.settle(actual)
        if (spendAttemptUncertain()) throw new SpendAccountingFailed(new Error('native search rejection settlement unavailable'))
        transport.rejected(status)
        await settleAll(g, actual === 0 ? -usd : 0, actual, held)
      })
    },
    async uncertain() { return once(keep) },
  }
}
