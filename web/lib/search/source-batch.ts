import { setTimeout as pause } from 'node:timers/promises'

// Public reads only. A personal search executes a whole turn and must never
// be resubmitted when the caller loses the response.
type BatchAnswer = {data: Record<string, unknown>} | number | 'timeout' | 'unreachable' | 'cooldown' | 'invalid'
type Options = {
  size: number
  singleTurn: boolean
  followup: boolean
  answered: () => boolean
  signal?: AbortSignal
  progress?: () => Promise<void>
  window: { deadline: number; cooldown: { until: number } }
}

const WINDOW_MS = 180_000
const FOLLOWUP_MS = 60_000

export function sourceWindow(followup: boolean, cooldown: {until: number}) {
  return { deadline: Date.now() + (followup ? FOLLOWUP_MS : WINDOW_MS), cooldown }
}

function retryAt(response: Response, now: number): number {
  const raw = response.headers.get('Retry-After')?.trim()
  if (!raw) return 0
  if (/^\d+$/.test(raw)) return now + Number(raw) * 1000
  const until = Date.parse(raw)
  return Number.isFinite(until) ? until : 0
}

// All workers in a queue share a no-progress deadline. Successful batches
// can keep a broad search moving. A new group of unanswered queries cannot
// renew the wait. The endpoint's Retry-After applies across the whole run.
export async function sourceBatch(
  ask: (waitMs: number) => Promise<Response>,
  {size, singleTurn, followup, answered, signal, progress, window}: Options,
): Promise<BatchAnswer> {
  const retries = singleTurn ? 0 : followup ? 1 : 4
  const duration = followup && !singleTurn ? FOLLOWUP_MS : WINDOW_MS
  const hardStop = Date.now() + duration
  const deadline = () => Math.min(window.deadline, hardStop)
  let remaining = 100_000
  let reply: BatchAnswer = 'timeout'
  for (let attempt = 0; attempt <= retries; attempt++) {
    signal?.throwIfAborted()
    let next = Date.now()
    if (attempt > 0) {
      const resting = reply === 503 && !answered()
      next += resting ? Number(process.env.HERMES_SEARCH_RETRY_MS) || 20_000
        : (Number(process.env.HERMES_SEARCH_BACKOFF_MS) || 2000) * 3 ** (attempt - 1)
    }
    // A sibling may receive a longer cooldown while this worker is asleep.
    while (Math.max(next, window.cooldown.until) > Date.now()) {
      const when = Math.max(next, window.cooldown.until)
      if (when >= deadline()) return window.cooldown.until >= deadline() && attempt === 0 ? 'cooldown' : reply
      await pause(when - Date.now(), undefined, { signal })
      await progress?.()
      signal?.throwIfAborted()
    }
    // Discovery shares the source queue with two other groups and live
    // research. Allow a paced reply to arrive before resubmitting it.
    // Reserve ten seconds for each remaining cache check. A fast refusal
    // leaves the unused network time for the first real answer.
    const network = singleTurn ? WINDOW_MS : size === 1 ? 20_000
      : followup ? (attempt === 0 ? 36_000 : 16_000)
      : Math.min(60_000, remaining - (retries - attempt) * 10_000)
    const timeout = Math.min(network, deadline() - Date.now())
    if (timeout <= 0) break
    const started = Date.now()
    try {
      const response = await ask(timeout)
      if (response.ok) {
        // Fetch resolves at headers. A severed or stalled body still uses
        // this attempt's timeout and the same finite retry allowance.
        const data = await response.json()
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          window.deadline = Date.now() + duration
          return {data}
        }
        reply = 'invalid'
        continue
      }
      reply = response.status
      if (reply === 503 || reply === 429) {
        window.cooldown.until = Math.max(window.cooldown.until, retryAt(response, Date.now()))
      }
      await response.body?.cancel().catch(() => {})
      if (reply !== 503 && reply !== 429) return reply
    } catch (error) {
      if (signal?.aborted) throw error
      reply = error instanceof SyntaxError ? 'invalid'
        : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable'
    } finally {
      remaining -= Math.max(reply === 'timeout' ? timeout : 0, Date.now() - started)
    }
  }
  return reply
}
