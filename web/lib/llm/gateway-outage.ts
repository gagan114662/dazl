// The buyer gateway (ops/hermes_buyer_gateway.py) is a service on the operator's machine. A restart (a deploy, a maintenance session,
// a crash) refuses connections for a few seconds to a minute; on 2026-12-20 two force-kills of it cut a paying person's search
// mid-run (#2124) because the first refused connection ended the step, and with it the search. A refused or dropped connection is
// now waited out: the step is asked again once /health answers. The wait is bounded, shared by every question of one search, and
// short enough to stay inside the job's claim window (lib/scan/store.ts: 195 s without a renewal).
const DEFAULT_WAIT_MS = 90_000
const POLL_MS = 3_000
const PROBE_MS = 4_000
// An outage that outlasts the allowance ends the search's waiting: the next failure is not waited for again.
const MAX_EPISODES = 3

interface Episode { until: number; waiting: Promise<boolean> }
const state = new WeakMap<object, { episodes: number; current: Episode | null }>()

const totalWaitMs = (): number => {
  const raw = process.env.DAZL_GATEWAY_OUTAGE_WAIT_MS
  const n = raw === undefined || raw.trim() === '' ? DEFAULT_WAIT_MS : Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 150_000) : DEFAULT_WAIT_MS
}
const pollMs = (): number => {
  const n = Number(process.env.DAZL_GATEWAY_OUTAGE_POLL_MS)
  return Number.isFinite(n) && n > 0 ? n : POLL_MS
}

/** A fetch that never got an answer: refused, reset, unreachable or timed out. An abort by the caller is not one. */
export function connectionLost(error: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false
  if (!(error instanceof Error)) return false
  if (error.name === 'TimeoutError') return true
  if (error.name === 'AbortError') return false
  return error instanceof TypeError || typeof (error.cause as { code?: unknown } | undefined)?.code === 'string'
}

/**
 * Waits for the gateway to answer /health, up to the search's outage allowance. `scope` is the search's own object, so that questions
 * asked in parallel share one wait and one allowance. True when the gateway answers again; false when the allowance is spent, the
 * search was cancelled, or the outage allowance is switched off (DAZL_GATEWAY_OUTAGE_WAIT_MS=0).
 */
export async function waitForGateway(scope: object, healthUrl: URL, headers: Record<string, string>, signal?: AbortSignal): Promise<boolean> {
  const total = totalWaitMs()
  const s = state.get(scope) ?? { episodes: 0, current: null }
  state.set(scope, s)
  if (total === 0 || signal?.aborted) return false
  if (!s.current) {
    if (s.episodes >= MAX_EPISODES) return false
    s.episodes++
    const until = Date.now() + total
    const episode: Episode = { until, waiting: (async () => {
      while (Date.now() < until) {
        await new Promise<void>(resolve => { setTimeout(resolve, Math.min(pollMs(), Math.max(0, until - Date.now()))) })
        try {
          const r = await fetch(healthUrl, { headers, signal: AbortSignal.timeout(PROBE_MS) })
          await r.body?.cancel().catch(() => {})
          if (r.ok) return true
        } catch { /* still down */ }
      }
      return false
    })().then(up => { if (!up) s.episodes = MAX_EPISODES; return up }).finally(() => { if (s.current === episode) s.current = null }) }
    s.current = episode
  }
  const waiting = s.current.waiting
  if (!signal) return waiting
  return await Promise.race([waiting, new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }))])
}
