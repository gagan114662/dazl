// ONE reading of a model provider's HTTP answer, for every caller. Two things depend on it:
//   - deep health (lib/ops/model-credential.ts, GetFoolish/dazl-qa#31, #32): is the app's own key refused?
//   - spend accounting (GetFoolish/dazl-qa#48): did a refused call run nothing, so the customer's hold can be released?
// The body of a refused answer is read ONCE, here, and reduced to a plain object. Callers pass that object on (the
// thrown ProviderError / ClaudeSearchError carries it as `outcome`); nobody reads the body a second time. A caller that
// must hand the unread answer to someone else (the vendor client in lib/discover reads its own errors) gives this a
// clone (lib/llm/provider-retry.ts).
//
// Provider-neutral: no vendor SDK, no vendor address. What is read is the HTTP status and the provider's own error
// envelope, in either of the two shapes in use: { type: 'error', error: { type, message } } and
// { error: { type, code, message } }.
//
// class:
//   ok                2xx. The body is NOT read here: it is the caller's.
//   key_rejected      401 or 403 with the provider's own error envelope (authentication_error, permission_error)
//   out_of_credit     the account cannot pay: 402, a billing / quota error type, or the provider's own sentences
//                     "Your credit balance is too low ...", "You have reached your specified API usage limits ...",
//                     "You exceeded your current quota ..." (whatever the status: one vendor says it with a 400,
//                     another with a 429)
//   request_rejected  any other 400 / 404 / 413 / 422 with the envelope: the request ran nothing and the key is fine
//   rate_limited      429 with the envelope
//   overloaded        529 or 503 (the status alone: these come without a usable body as often as with one)
//   uncertain         everything else: a timeout or dropped connection (UNCERTAIN_OUTCOME), any other 5xx, 408, an
//                     unlisted 4xx, and ANY 4xx that does not carry the provider's envelope (a proxy's page, an empty
//                     body, a body too long or too slow to read): it may not have come from the provider at all.
// errorType: the provider's error type when it is a plain lowercase word, else null. The message is used to pick the
// class and then dropped: it is never returned, stored or logged.
export type OutcomeClass = 'ok' | 'key_rejected' | 'out_of_credit' | 'request_rejected' | 'rate_limited' | 'overloaded' | 'uncertain'
export interface ProviderOutcome { status: number; errorType: string | null; class: OutcomeClass }
// No answer at all: the request timed out, the connection dropped, or the answer could not be read.
// For a module that is also bundled for the browser (lib/llm/spend-guard.ts) and so must not import the server's
// record (lib/ops/model-credential.ts): it reports here, and the record, where it is loaded, listens. Whose key a call
// used is only ever named through that record, so wherever an outcome can count it is loaded. No listener: nothing.
export type OutcomeListener = (o: ProviderOutcome, opts?: { refusalsOnly?: boolean }) => void
const listener: { fn: OutcomeListener | null } = { fn: null }
export function listenForProviderOutcomes(fn: OutcomeListener | null): void { listener.fn = fn }
export function reportProviderOutcome(o: ProviderOutcome, opts?: { refusalsOnly?: boolean }): void { try { listener.fn?.(o, opts) } catch { /* best effort */ } }

export const UNCERTAIN_OUTCOME: ProviderOutcome = Object.freeze({ status: 0, errorType: null, class: 'uncertain' })

const CREDIT_TYPE = /^(billing_error|insufficient_quota|billing_not_active|payment_required|insufficient_funds)$/
// the providers' own sentences, not any text that mentions credit (a request's own words can be echoed in a 400)
const CREDIT_WORDS = /^your credit balance is too low|^you have reached your specified api usage limits|^you exceeded your current quota/i

// The class of an answer that carries the provider's error envelope (or a 2xx / 5xx, which need none).
export function classifyProviderAnswer(status: number, errorType?: string | null, message?: string | null): OutcomeClass {
  if (status >= 200 && status < 300) return 'ok'
  if (status === 529 || status === 503) return 'overloaded'
  if (status < 400 || status >= 500 || status === 408) return 'uncertain'
  if (status === 402 || (errorType && CREDIT_TYPE.test(errorType)) || (message && CREDIT_WORDS.test(message.trim()))) return 'out_of_credit'
  if (status === 401 || status === 403) return 'key_rejected'
  if (status === 429) return 'rate_limited'
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'request_rejected'
  return 'uncertain'
}

const MAX_ERROR_BODY_BYTES = 16_384
export const OUTCOME_BODY_WAIT_MS = 1500
// The provider's error envelope from a refused answer: at most MAX_ERROR_BODY_BYTES, within waitMs. null = no envelope.
async function envelope(res: Response, waitMs: number): Promise<{ type: string | null; message: string | null } | null> {
  const reader = res.body?.getReader()
  if (!reader) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    const late = new Promise<'late'>(r => { timer = setTimeout(() => r('late'), waitMs) })
    for (;;) {
      const step = await Promise.race([reader.read(), late])
      if (step === 'late') return null
      if (step.done) break
      size += step.value.byteLength
      if (size > MAX_ERROR_BODY_BYTES) return null
      chunks.push(step.value)
    }
    const root = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: unknown } | null
    const e = root && typeof root === 'object' && !Array.isArray(root) && root.error && typeof root.error === 'object' ? root.error as { type?: unknown; code?: unknown; message?: unknown } : null
    if (!e) return null
    const word = (x: unknown) => (typeof x === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(x) ? x : null)
    const type = word(e.type), code = word(e.code)
    // an envelope names its error: a type or a code. Without either it is not one.
    if (typeof e.type !== 'string' && typeof e.code !== 'string') return null
    return { type: code && CREDIT_TYPE.test(code) ? code : type ?? code, message: typeof e.message === 'string' ? e.message : null }
  } catch { return null } finally { clearTimeout(timer); reader.cancel().catch(() => {}) }
}

// Reads one answer. A 2xx body is left untouched; any other body is consumed. Never throws.
export async function readProviderOutcome(res: Response, o: { waitMs?: number } = {}): Promise<ProviderOutcome> {
  const status = res.status
  if (res.ok) return { status, errorType: null, class: 'ok' }
  let env: Awaited<ReturnType<typeof envelope>> = null
  try { env = await envelope(res, o.waitMs ?? OUTCOME_BODY_WAIT_MS) } catch { /* no envelope */ }
  if (!env) return { status, errorType: null, class: status === 529 || status === 503 ? 'overloaded' : 'uncertain' }
  return { status, errorType: env.type, class: classifyProviderAnswer(status, env.type, env.message) }
}
