// GetFoolish/dazl-qa#48: the ONE rule for "the model provider refused this request before it ran anything", used by every
// place that settles a model call's reservation and by the failure log.
//
// Why it exists: on 2026-12-08 the provider account was out of credit and answered every request with an immediate
// HTTP 400. The discovery step treated every failed answer as "maybe billed", so a call that certainly did nothing was
// held at its full reserve against the customer's free allowance, for good.
//
// The reading of a provider's answer is NOT here: it is lib/llm/provider-outcome.ts (one body read, one table of
// classes, shared with deep health). This file only says what those classes mean for a reservation:
//   key_rejected, out_of_credit, request_rejected   the provider's own error envelope refused the request, AND the status and
//       error type are one of the exact pairs in RELEASING below: nothing ran, so the reservation settles at $0 and the free
//       search is given back. The same class with any other status or type stays held;
//   rate_limited   as a 429 was already handled: released only when the stricter proof that decides whether a request
//       is sent again holds (lib/llm/provider-retry.ts isProvenRateLimitRefusal), else uncertain;
//   overloaded, uncertain   a 5xx, 408, a timeout or dropped connection, a status with no provider envelope (a proxy's
//       page), an error after the stream opened: it may have run. The cautious rule stands.
//
// Where the outcome comes from:
//   - dazl's own transports read the body once and attach it to the error they throw (`outcome` on ProviderError,
//     lib/llm/provider.ts, and on ClaudeSearchError, lib/llm/claude-web-search.ts);
//   - the vendor client (lib/discover: the discovery search, its people lookups and evidence judge) reads its own error
//     body, so its errors carry no `outcome`. They carry the HTTP status, the parsed body (`error`) and the answer's
//     headers (@anthropic-ai/sdk core/error.js); an `error` event after the stream opened has status undefined
//     (core/streaming.js). The same table is applied to those fields here. No body is read in this file.
// What it returns is safe to log: the status and the error type word. Never the provider's message.
import { classifyProviderAnswer, UNCERTAIN_OUTCOME, type OutcomeClass, type ProviderOutcome } from './provider-outcome.ts'
import { isProvenRateLimitRefusal } from './provider-retry.ts'

export interface ProviderAnswer { ran: 'no' | 'unknown'; status: number | null; errorType: string | null }

// The answers that prove nothing ran: an ALLOW-LIST of exact HTTP status and provider error type pairs, on top of the shared class.
// The class alone follows the status (any 400 with any named error type is 'request_rejected'), so it is not the proof: a 4xx that
// carries a server-fault type (api_error, overloaded_error), a type that is not one of the provider's words, a pair the provider does
// not document, or a quota sentence on a 429 is NOT in the list and stays held.
//   request_rejected   400 invalid_request_error, 404 not_found_error, 413 request_too_large, 422 invalid_request_error
//   key_rejected       401 authentication_error, 403 permission_error
//   out_of_credit      as the shared classifier defines it (402, a billing error type, or the provider's "credit balance is too low"
//                      sentence), and only as 400 invalid_request_error, 400 billing_error or 402 billing_error
const RELEASING: Readonly<Record<string, readonly string[]>> = {
  request_rejected: ['400 invalid_request_error', '404 not_found_error', '413 request_too_large', '422 invalid_request_error'],
  key_rejected: ['401 authentication_error', '403 permission_error'],
  out_of_credit: ['400 invalid_request_error', '400 billing_error', '402 billing_error'],
}
// The same list for a status and error type stated by an operator (lib/ops/refused-call-correction.ts), where no class was derived.
export const isReleasingPair = (status: number, errorType: string): boolean => Object.values(RELEASING).some(list => list.includes(`${status} ${errorType}`))
export const ranNothing = (o: ProviderOutcome | null | undefined): boolean =>
  !!o && Object.prototype.hasOwnProperty.call(RELEASING, o.class) && typeof o.errorType === 'string' && RELEASING[o.class].includes(`${o.status} ${o.errorType}`)

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
const word = (v: unknown): string | null => (typeof v === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(v) ? v : null)
const isOutcome = (v: unknown): v is ProviderOutcome => { const o = record(v); return typeof o.status === 'number' && typeof o.class === 'string' && (o.errorType === null || typeof o.errorType === 'string') }

// The outcome of a failed provider call, from the error it threw (see "Where the outcome comes from").
export function outcomeOfFailure(e: unknown): ProviderOutcome {
  const o = record(e)
  if (isOutcome(o.outcome)) return o.outcome
  const status = typeof o.status === 'number' && Number.isInteger(o.status) && o.status >= 100 && o.status <= 599 ? o.status : null
  if (status === null) return UNCERTAIN_OUTCOME
  // The vendor client's error: `error` is the parsed body. Only the provider's own envelope (an `error` object that names its type)
  // counts; anything else is a bare status, which is uncertain for a 4xx exactly as in readProviderOutcome.
  const env = record(record(o.error).error)
  const type = word(env.type)
  if (typeof env.type !== 'string') return { status, errorType: null, class: status === 529 || status === 503 ? 'overloaded' : 'uncertain' }
  return { status, errorType: type, class: classifyProviderAnswer(status, type, typeof env.message === 'string' ? env.message : null) }
}

// Did the failed call run? 'no' only on the proof above; the status and type word are returned either way, for the log.
export function classifyProviderFailure(e: unknown): ProviderAnswer {
  const outcome = outcomeOfFailure(e)
  const answer = { status: outcome.status >= 100 ? outcome.status : null, errorType: outcome.errorType }
  if (ranNothing(outcome)) return { ran: 'no', ...answer }
  if (outcome.class === 'rate_limited') {
    const o = record(e)
    let header: string | null = null
    try { const h = o.headers as { get?: (name: string) => string | null } | undefined; header = typeof h?.get === 'function' ? h.get('request-id') : null } catch { header = null }
    if (isProvenRateLimitRefusal(o.error, header)) return { ran: 'no', ...answer }
  }
  return { ran: 'unknown', ...answer }
}

// What the person can do about a proven refusal, which decides the words they read (lib/scan/scan-outcome.ts) and is saved in the
// run report's stop block. `ourKey`: the search ran on dazl's key (a free search), not on the workspace's saved key.
//   service          our key refused or our account out of credit: the same search will work later, nothing for them to change
//   own_key          their saved key was refused: they change it in Settings
//   own_key_credit   the account behind their saved key is out of credit
//   request          the provider will never accept this request (too large, not found, malformed): the description must change
export type RefusalKind = 'service' | 'own_key' | 'own_key_credit' | 'request'
export const REFUSAL_KINDS: readonly RefusalKind[] = ['service', 'own_key', 'own_key_credit', 'request']
export const refusalKind = (c: OutcomeClass, ourKey: boolean): RefusalKind | null =>
  c === 'request_rejected' ? 'request' : c === 'key_rejected' ? (ourKey ? 'service' : 'own_key') : c === 'out_of_credit' ? (ourKey ? 'service' : 'own_key_credit') : null

// How a scan ended by a proven refusal is named (the codes the scan pages already know).
export const refusalScanCode = (status: number): 'key_rejected' | 'provider_rate_limited' | 'provider_rejected' =>
  status === 401 || status === 403 ? 'key_rejected' : status === 429 ? 'provider_rate_limited' : 'provider_rejected'
