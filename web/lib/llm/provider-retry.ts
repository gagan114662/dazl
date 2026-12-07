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
// Money: this makes no reservation and settles nothing. The caller reserves once before the first send and settles once after
// the last answer, exactly as before; a refused attempt costs nothing, so the one reservation covers whichever attempt is
// answered. A request the spending ceiling would refuse is refused before this is reached.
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
  /** Asked before every further send: false when the caller's paid work must stop (its accounting became uncertain meanwhile). */
  mayRetry?: () => boolean
  /** Called around each wait, for a caller that runs its own inactivity timer. */
  onWait?: (phase: 'start' | 'end') => void
}

export const PROVIDER_RETRY_MAX = 3
export const PROVIDER_RETRY_TOTAL_WAIT_MS = 60_000
const BACKOFF_BASE_MS = 2_000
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

/** True only for the provider's own "not processed" answer; see the note at the top of this file. */
export function provesNotProcessed(status: number, bodyText: string, requestIdHeader: string | null): boolean {
  if (status !== 429 || !requestIdHeader || !/^req_[a-zA-Z0-9]+$/.test(requestIdHeader) || bodyText.length > MAX_ERROR_BODY_CHARS) return false
  let body: Record<string, unknown>
  try { body = record(JSON.parse(bodyText)) } catch { return false }
  const err = record(body.error)
  return body.type === 'error' && err.type === 'rate_limit_error' && typeof err.message === 'string' && !!err.message &&
    !('usage' in body) && !('content' in body) && body.request_id === requestIdHeader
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
 * It waits what `Retry-After` says, else a random part of a doubling ceiling (2 s, 4 s, 8 s). When the retries or the total
 * wait are used up, when the signal aborts, or when `mayRetry` says stop, the last answer is returned as it came, so the
 * caller handles it exactly as it handled a single 429 before. An error thrown by `send` is never caught here.
 */
export async function sendWithProviderRetry(send: () => Promise<Response>, signal?: AbortSignal | null, options: ProviderRetryOptions = {}): Promise<Response> {
  const wait = options.wait ?? defaultWait, random = options.random ?? Math.random, now = options.now ?? Date.now
  const maxRetries = options.maxRetries ?? PROVIDER_RETRY_MAX, maxTotal = options.maxTotalWaitMs ?? PROVIDER_RETRY_TOTAL_WAIT_MS
  let waited = 0
  for (let attempt = 0; ; attempt++) {
    const res = await send()
    if (attempt >= maxRetries || !(await refusalProven(res, signal))) return res
    const asked = retryAfterMs(res.headers.get('retry-after'), now())
    const delay = asked ?? Math.floor(Math.min(1, Math.max(0, random())) * BACKOFF_BASE_MS * 2 ** attempt)
    if (waited + delay > maxTotal || signal?.aborted) return res
    waited += delay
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
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const f = inner ?? globalThis.fetch
    const repeatable = !(typeof Request !== 'undefined' && input instanceof Request) && (init?.body == null || typeof init.body === 'string')
    if (!repeatable) return f(input, init)
    return sendWithProviderRetry(() => f(input, init), init?.signal, options)
  }) as typeof fetch
}
