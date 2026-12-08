// GetFoolish/dazl-qa#48: the ONE rule for "the model provider refused this request before it ran anything".
//
// Why it exists: on 2026-12-08 the provider account was out of credit and answered every request with an immediate
// HTTP 400. The discovery step treated every failed answer as "maybe billed", so a call that certainly did nothing was
// held at its full reserve against the customer's free allowance, for good.
//
// What proves a request did not run. All of these, together:
//   1. an HTTP status, i.e. the provider answered INSTEAD of opening a response. A failure with no status (a timeout
//      after the request left, a dropped connection, an abort, an `error` event after the stream opened) proves nothing;
//   2. the provider's own error envelope: { type: 'error', error: { type, message }, request_id }, with no `usage` and
//      no `content`, and its request id present in the `request-id` header and equal to the one in the body. A bare
//      status from a proxy or a load balancer is not the provider's answer;
//   3. a status and error type that the provider documents as a refusal of the request, as a pair:
//        400 invalid_request_error   the request was not accepted (this is also how "credit balance is too low" arrives)
//        400 billing_error, 402 billing_error   a billing refusal
//        401 authentication_error, 403 permission_error   the key was refused
//        404 not_found_error         the model or path does not exist
//        413 request_too_large       the body was over the size limit
//        422 invalid_request_error   the request could not be processed as written
//        429 rate_limit_error        only under the stricter rule that already decides whether a request is sent again
//                                    (lib/llm/provider-retry.ts isProvenRateLimitRefusal)
//      Sources: https://docs.anthropic.com/en/api/errors ("HTTP errors", "Error shapes") and the vendor SDK in
//      node_modules (@anthropic-ai/sdk resources/shared.d.ts ErrorType; core/error.js; core/streaming.js throws an
//      in-stream `error` event with status undefined).
// Anything else is 'unknown' and keeps the cautious rule: 408, 409, every 5xx (500 api_error, 504 timeout_error,
// 529 overloaded_error), a status whose type does not match, an unreadable body.
//
// What it returns: whether the request ran ('no' or 'unknown'), the HTTP status, and the error type as one of a fixed
// list of words. Never the provider's message, a header, a key or anything the customer wrote: the result is safe to log.
import { isProvenRateLimitRefusal } from './provider-retry.ts'

export interface ProviderAnswer { ran: 'no' | 'unknown'; status: number | null; errorType: string | null }

const REFUSAL_TYPES: Readonly<Record<number, readonly string[]>> = {
  400: ['invalid_request_error', 'billing_error'],
  401: ['authentication_error'],
  402: ['billing_error'],
  403: ['permission_error'],
  404: ['not_found_error'],
  413: ['request_too_large'],
  422: ['invalid_request_error'],
}
// Every type word the provider documents. One outside the list is reported as 'other', so no free text is ever echoed.
const KNOWN_TYPES: ReadonlySet<string> = new Set(['invalid_request_error', 'authentication_error', 'billing_error', 'permission_error', 'not_found_error',
  'request_too_large', 'rate_limit_error', 'timeout_error', 'api_error', 'overloaded_error', 'conflict_error'])
const REQUEST_ID = /^req_[a-zA-Z0-9]+$/
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})

// `status`: the HTTP status of the answer (null when there was none). `body`: the parsed error body. `requestIdHeader`:
// the answer's `request-id` header.
export function classifyProviderAnswer(status: number | null | undefined, body: unknown, requestIdHeader: string | null | undefined): ProviderAnswer {
  const code = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
  const root = record(body), err = record(root.error)
  const rawType = typeof err.type === 'string' ? err.type : null
  const errorType = rawType === null ? null : KNOWN_TYPES.has(rawType) ? rawType : 'other'
  const unknown: ProviderAnswer = { ran: 'unknown', status: code, errorType }
  if (code === null) return unknown
  const header = typeof requestIdHeader === 'string' ? requestIdHeader : null
  if (code === 429) return isProvenRateLimitRefusal(body, header) ? { ran: 'no', status: code, errorType } : unknown
  const types = Object.prototype.hasOwnProperty.call(REFUSAL_TYPES, code) ? REFUSAL_TYPES[code] : null
  if (!types || rawType === null || !types.includes(rawType)) return unknown
  if (root.type !== 'error' || typeof err.message !== 'string' || !err.message || 'usage' in root || 'content' in root) return unknown
  if (!header || !REQUEST_ID.test(header) || root.request_id !== header) return unknown
  return { ran: 'no', status: code, errorType }
}

// The same rule for an error a provider call threw. The vendor SDK's error carries the HTTP status, the parsed body
// (`error`) and the answer's headers; an error without them (dazl's own ProviderError, a network failure) is 'unknown'.
export function classifyProviderFailure(e: unknown): ProviderAnswer {
  const o = record(e)
  // dazl's own ProviderError (lib/llm/provider.ts post) already holds the answer it classified from the response
  const own = record(o.providerAnswer)
  if ((own.ran === 'no' || own.ran === 'unknown') && (own.status === null || typeof own.status === 'number') && (own.errorType === null || typeof own.errorType === 'string')) {
    return { ran: own.ran, status: own.status as number | null, errorType: own.errorType === null ? null : KNOWN_TYPES.has(own.errorType as string) ? own.errorType as string : 'other' }
  }
  const status = typeof o.status === 'number' ? o.status : null
  let header: string | null = null
  try { const h = o.headers as { get?: (name: string) => string | null } | undefined; header = typeof h?.get === 'function' ? h.get('request-id') : null } catch { header = null }
  return classifyProviderAnswer(status, o.error, header)
}

// How a scan ended by a proven refusal is named (the codes the scan pages already know).
export const refusalScanCode = (status: number): 'key_rejected' | 'provider_rate_limited' | 'provider_rejected' =>
  status === 401 || status === 403 ? 'key_rejected' : status === 429 ? 'provider_rate_limited' : 'provider_rejected'
