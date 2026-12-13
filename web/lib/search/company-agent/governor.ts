// One gate for every model call the company agents of a search make. The provider limits how fast one account may call it
// and publishes no number, so the gate finds the pace by listening:
//   - at most `maxInFlight` calls are with the provider at once, and two calls never start closer together than `startGapMs`;
//   - a call the provider refuses for now (RateLimited: a rate limit, an overloaded provider) is never a failure. Every call
//     waits out a pause that doubles with each further refusal (with jitter, and never shorter than the wait the provider
//     named), the number of calls allowed at once is halved, and the refused call is asked again;
//   - the allowance comes back one call at a time, each `recoverMs` without a refusal.
// The only thing that ends a waiting call is its own signal: the time its search or its company was given has run out.
import type { GovernorSettings } from './config.ts'

/** The provider refused this call for now. retryAfterMs is the wait it named, when it named one. */
export class RateLimited extends Error {
  readonly status: number
  readonly retryAfterMs: number | null
  constructor(status: number, retryAfterMs: number | null = null) {
    super('model_rate_limited')
    this.name = 'RateLimited'
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

export interface GovernorStats {
  /** calls that reached the provider, refused ones included */
  calls: number
  /** how many of them the provider refused for now */
  rate_limited: number
  /** times the gate slowed down because of it (several refusals of one burst are one) */
  rate_limit_waits: number
  /** the pauses that followed, added up */
  waited_ms: number
  /** calls allowed at once right now, and the most that were ever with the provider at once */
  limit: number
  peak_in_flight: number
}
export interface Governor {
  run<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T>
  stats(): GovernorStats
}

// A provider that names a wait is believed, up to this many times the gate's own longest pause.
const NAMED_WAIT_CEILING = 5

export function createGovernor(settings: GovernorSettings, deps: { now?: () => number; random?: () => number } = {}): Governor {
  const now = deps.now ?? Date.now, random = deps.random ?? Math.random
  const most = Math.max(1, Math.floor(settings.maxInFlight))
  let limit = most, inFlight = 0, peak = 0, lastStart = -Infinity, pausedUntil = 0, strikes = 0, limitedAt = -Infinity, changedAt = now()
  const stats = { calls: 0, rate_limited: 0, rate_limit_waits: 0, waited_ms: 0 }
  const line: object[] = []
  let wakers: Array<() => void> = []
  const wakeAll = () => { const all = wakers; wakers = []; for (const wake of all) wake() }

  // The allowance taken away after a refusal comes back one call at a time.
  const recover = () => {
    if (limit >= most) return
    const steps = Math.floor((now() - changedAt) / settings.recoverMs)
    if (steps <= 0) return
    limit = Math.min(most, limit + steps)
    changedAt += steps * settings.recoverMs
  }
  // How long until the next call may start (0: now), given that a place is free.
  const startsIn = (): number => Math.max(0, pausedUntil - now(), lastStart + settings.startGapMs - now())

  // Resolves after `ms`, or sooner when something changed (a call ended, a pause was set); rejects when the signal ends the wait.
  const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = () => { if (timer) clearTimeout(timer); signal?.removeEventListener('abort', stop); resolve() }
    const stop = () => { if (timer) clearTimeout(timer); wakers = wakers.filter(w => w !== done); reject(signal!.reason ?? new Error('aborted')) }
    if (signal?.aborted) { stop(); return }
    signal?.addEventListener('abort', stop, { once: true })
    wakers.push(done)
    if (Number.isFinite(ms)) timer = setTimeout(() => { wakers = wakers.filter(w => w !== done); done() }, Math.max(1, Math.ceil(ms)))
  })

  // Calls start in the order they asked.
  const enter = async (signal?: AbortSignal): Promise<void> => {
    const ticket = {}
    line.push(ticket)
    try {
      for (;;) {
        signal?.throwIfAborted()
        recover()
        if (line[0] === ticket && inFlight < limit && startsIn() === 0) {
          inFlight++
          peak = Math.max(peak, inFlight)
          lastStart = now()
          return
        }
        // Behind another call, or every place taken: wait for a change (or for the allowance to come back). First in line with a
        // place free: wait out the pause or the gap.
        const blocked = line[0] !== ticket || inFlight >= limit
        await pause(blocked ? (limit < most ? settings.recoverMs : Infinity) : startsIn(), signal)
      }
    } finally {
      line.splice(line.indexOf(ticket), 1)
      wakeAll()
    }
  }

  const refused = (error: RateLimited, startedAt: number) => {
    stats.rate_limited++
    // Calls already with the provider when it refused the first of them are refused in the same breath: one slowdown, not one each.
    if (startedAt <= limitedAt) return
    limitedAt = now()
    stats.rate_limit_waits++
    limit = Math.max(1, Math.floor(limit / 2))
    changedAt = now()
    const own = Math.min(settings.backoffMaxMs, settings.backoffMs * 2 ** strikes) * (0.5 + random() * 0.5)
    const named = Math.min(error.retryAfterMs ?? 0, settings.backoffMaxMs * NAMED_WAIT_CEILING)
    const wait = Math.max(own, named)
    strikes++
    stats.waited_ms += Math.round(wait)
    pausedUntil = Math.max(pausedUntil, now() + wait)
  }

  return {
    async run<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      for (;;) {
        await enter(signal)
        const startedAt = now()
        stats.calls++
        try {
          const out = await call()
          strikes = 0
          return out
        } catch (error) {
          if (!(error instanceof RateLimited)) throw error
          refused(error, startedAt)
          // Asked again after the pause, however many times it takes: only the signal ends it.
        } finally {
          inFlight--
          wakeAll()
        }
      }
    },
    stats: () => { recover(); return { ...stats, limit, peak_in_flight: peak } },
  }
}
