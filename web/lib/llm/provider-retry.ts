// GetFoolish/dazl-qa#36: one rate-limit or overloaded answer from the model provider ended the customer's whole scan.
//
// This wraps ONE provider request. It sends the same request again only after an answer that proves the provider did not
// process it, and so did not bill it: HTTP 429 with the provider's own `rate_limit_error` body
// (https://docs.anthropic.com/en/api/errors), carrying the provider's request id in the header and the body. A bare 429 from
// something in between, a body that cannot be read, or one that reports usage or content proves nothing and is handed back as
// it came. Nothing else is ever sent again: not a 529 "overloaded" (this codebase has never treated it as unbilled, and that
// is unproven), not a 500, not a timeout, not a dropped connection. Those may have been processed and billed, and the callers
// keep treating them as "accounting uncertain".
//
// An abort during a wait hands back the 429 already received, so the caller reports what it reported for that 429 before.
//
// Time: a scan's claim on its job is renewed when its spending reservation is made and when it is settled, not while a request
// or a wait is open (lib/scan/store.ts: a running job with no renewal for the longest paid call plus 45 s, 195 s by default, is
// taken for dead). The search call's waits sit inside its own 150 s limit. The discovery run has no such limit of its own, so no
// waiting allowance can promise it stays inside the window; the allowance is kept to 30 s, and lib/discover/run.ts shares ONE
// 30 s allowance across every request of a run, so retries add at most 30 s to a run however many requests are refused.
//
// Money: this makes no reservation and settles nothing. The caller reserves once before the first send and settles once after
// the last answer, exactly as before; a refused attempt costs nothing, so the one reservation covers whichever attempt is
// answered. A request the spending ceiling would refuse is refused before this is reached.
import { noteModelOutcome } from '../ops/model-credential.ts'
import { readProviderOutcome } from './provider-outcome.ts'
export interface ProviderRetryOptions {
  /** Waits `ms`, ending early (without throwing) when the signal aborts. Tests pass their own so nothing sleeps. */
  wait?: (ms: number, signal?: AbortSignal | null) => Promise<void>
  /** A number in [0, 1), for the backoff's jitter. */
  random?: () => number
  now?: () => number
  /** How many times the request may be sent again after the first send. */
  maxRetries?: number
  /** All waits of one request together never pass this. */
  maxTotalWaitMs?: number
  /** A waiting allowance shared by several requests (one discovery run): every wait is taken from it, and none starts that it cannot cover. */
  waitBudget?: { leftMs: number }
  /** Asked before every further send: false when the caller's paid work must stop (its accounting became uncertain meanwhile). */
  mayRetry?: () => boolean
  /** Called around each wait, for a caller that runs its own inactivity timer. */
  onWait?: (phase: 'start' | 'end') => void
}

export const PROVIDER_RETRY_MAX = 3
export const PROVIDER_RETRY_TOTAL_WAIT_MS = 30_000
const BACKOFF_BASE_MS = 2_000
// No wait is shorter than this: a `Retry-After: 0`, a date already past or a random draw near zero must not send again at once.
const MIN_WAIT_MS = 500
// A wait the provider stated gets a random addition of up to this share, so requests told the same wait do not all return together.
const RETRY_AFTER_JITTER = 0.25
const MAX_ERROR_BODY_CHARS = 16_384

const defaultWait = (ms: number, signal?: AbortSignal | null): Promise<void> => new Promise(resolve => {
  if (signal?.aborted) { resolve(); return }
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
  const timer = setTimeout(done, ms)
  signal?.addEventListener('abort', done, { once: true })
})

/** `Retry-After` as milliseconds from `now`: a whole or decimal number of seconds, or an HTTP date. Anything else is null. */
export function retryAfterMs(value: string | null | undefined, now: number): number | null {
  const v = value?.trim()
  if (!v) return null
  if (/^\d+(\.\d+)?$/.test(v)) { const ms = Math.ceil(Number(v) * 1000); return Number.isFinite(ms) ? ms : null }
  if (!/[a-z]/i.test(v)) return null   // "-3" and the like are not dates
  const at = Date.parse(v)
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})

/**
 * The ONE rule for "the provider refused this request for its rate limit, and did not process or bill it", used both to decide
 * whether to send again (here) and whether a reservation may be given back (lib/llm/claude-web-search.ts). `body` is the parsed
 * error body. It must be the provider's own error envelope: `rate_limit_error` with a message, no usage or content, either no
 * stated reason (`error.details.error_code`) or `ramp_limit_exceeded`, and the provider's request id in both header and body.
 */
export function isProvenRateLimitRefusal(body: unknown, requestIdHeader: string | null): boolean {
  const root = record(body), err = record(root.error), reason = record(err.details).error_code
  return root.type === 'error' && err.type === 'rate_limit_error' &&
    typeof err.message === 'string' && !!err.message && !('usage' in root) && !('content' in root) &&
    (reason === undefined || reason === 'ramp_limit_exceeded') &&
    !!requestIdHeader && /^req_[a-zA-Z0-9]+$/.test(requestIdHeader) && root.request_id === requestIdHeader
}

/** True only for an HTTP 429 whose body passes `isProvenRateLimitRefusal`; see the note at the top of this file. */
export function provesNotProcessed(status: number, bodyText: string, requestIdHeader: string | null): boolean {
  if (status !== 429 || bodyText.length > MAX_ERROR_BODY_CHARS) return false
  let body: unknown
  try { body = JSON.parse(bodyText) } catch { return false }
  return isProvenRateLimitRefusal(body, requestIdHeader)
}

// Reads a copy of the error body, so the answer handed back to the caller is still unread. A body that does not finish before
// the signal aborts is unproven.
async function refusalProven(res: Response, signal: AbortSignal | null | undefined): Promise<boolean> {
  if (res.status !== 429) return false
  if (typeof res.clone !== 'function' || res.bodyUsed) return false
  let text: string
  try {
    const copy = res.clone()
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      if (!signal) return
      onAbort = () => reject(new Error('aborted'))
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true })
    })
    try { text = await Promise.race([copy.text(), aborted]) }
    finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      aborted.catch(() => {})
    }
  } catch { return false }
  return provesNotProcessed(res.status, text, res.headers.get('request-id'))
}

/**
 * Sends one provider request through `send`, and sends it again (at most `maxRetries` times) after a proven 429.
 * It waits what `Retry-After` says plus a random addition of up to a quarter, else a random part of a doubling ceiling
 * (2 s, 4 s, 8 s); never less than half a second. When the retries or the waiting allowance are used up, when the signal aborts, or when `mayRetry` says stop, the last answer is returned as it came, so the
 * caller handles it exactly as it handled a single 429 before. An error thrown by `send` is never caught here.
 */
export async function sendWithProviderRetry(send: () => Promise<Response>, signal?: AbortSignal | null, options: ProviderRetryOptions = {}): Promise<Response> {
  const wait = options.wait ?? defaultWait, random = options.random ?? Math.random, now = options.now ?? Date.now
  const maxRetries = options.maxRetries ?? PROVIDER_RETRY_MAX, maxTotal = options.maxTotalWaitMs ?? PROVIDER_RETRY_TOTAL_WAIT_MS
  let waited = 0
  for (let attempt = 0; ; attempt++) {
    const res = await send()
    if (attempt >= maxRetries || !(await refusalProven(res, signal))) return res
    const asked = retryAfterMs(res.headers.get('retry-after'), now()), draw = Math.min(1, Math.max(0, random()))
    // the least this wait may be: what the provider said, or the floor
    const least = Math.max(MIN_WAIT_MS, asked ?? Math.floor(draw * BACKOFF_BASE_MS * 2 ** attempt))
    const left = Math.min(maxTotal - waited, options.waitBudget?.leftMs ?? Infinity)
    if (least > left || signal?.aborted) return res
    const delay = asked === null ? least : Math.min(left, least + Math.floor(draw * RETRY_AFTER_JITTER * least))
    waited += delay
    if (options.waitBudget) options.waitBudget.leftMs -= delay
    options.onWait?.('start')
    try { await wait(delay, signal) } finally { options.onWait?.('end') }
    if (signal?.aborted || (options.mayRetry && !options.mayRetry())) return res
  }
}

/**
 * A `fetch` that applies `sendWithProviderRetry` to each call. Only a request whose body can be sent again unchanged (a string
 * or none, not a `Request` object or a stream) is retried. Without `inner`, the global `fetch` is used, looked up at call time.
 */
export function retryingProviderFetch(inner: typeof fetch | undefined, options: ProviderRetryOptions = {}): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const f = inner ?? globalThis.fetch
    const repeatable = !(typeof Request !== 'undefined' && input instanceof Request) && (init?.body == null || typeof init.body === 'string')
    const res = await (repeatable ? sendWithProviderRetry(() => f(input, init), init?.signal, options) : f(input, init))
    // What the provider said about the key, for the deep health check (lib/ops/model-credential.ts). The vendor client reads a refused
    // answer's body itself, so the one classifier (lib/llm/provider-outcome.ts) is given a copy; a 2xx is not read. A 429 says nothing
    // about the key and its copy was already read above. Never throws; the record is kept in memory, never waiting on the store.
    if (res.status !== 429) {
      let path = ''
      try { path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname } catch { /* not an address: treated as a paid request */ }
      let seen: Response | null = res
      if (!res.ok) { try { seen = res.clone() } catch { seen = null } }
      if (seen) noteModelOutcome(await readProviderOutcome(seen), { refusalsOnly: path.endsWith('/count_tokens') })
    }
    return res
  }) as typeof fetch
}
