// GetFoolish/dazl-qa#48: a provider answer that proves nothing ran must not be held as billed.
// The reading of an answer is lib/llm/provider-outcome.ts (shared with deep health, tested in provider-outcome.test.ts).
// This tests what lib/llm/provider-refusal.ts adds: which classes release a reservation, and the same table applied to
// the vendor client's errors, which read their own body and so carry no `outcome`.
// Shapes: the vendor SDK in node_modules (@anthropic-ai/sdk core/error.js APIError: status, error (the parsed body),
// headers; a mid-stream `error` event is thrown with status undefined, core/streaming.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Anthropic from '@anthropic-ai/sdk'
import { classifyProviderFailure, outcomeOfFailure, ranNothing, refusalScanCode } from '../lib/llm/provider-refusal.ts'
import { ProviderError } from '../lib/llm/provider.ts'
import { UNCERTAIN_OUTCOME, type OutcomeClass } from '../lib/llm/provider-outcome.ts'

const REQ = 'req_011CSHoEeqs5C35K2UUqR7Fy'
const headers = () => new Headers({ 'request-id': REQ })
const envelope = (type: string, message = 'x') => ({ type: 'error', error: { type, message }, request_id: REQ })
// The provider's wording for an account out of credit, as it answered production on 2026-12-08 (HTTP 400).
const CREDIT = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'
const sdk = (status: number, type: string, message = 'x') => Anthropic.APIError.generate(status, envelope(type, message), message, headers())

test('#48 the classes that prove nothing ran, and the ones that do not', () => {
  const is = (c: OutcomeClass) => ranNothing({ status: 400, errorType: 'invalid_request_error', class: c })
  assert.equal(ranNothing({ status: 401, errorType: 'authentication_error', class: 'key_rejected' }), true)
  assert.deepEqual((['out_of_credit', 'request_rejected'] as const).map(is), [true, true])
  assert.deepEqual((['ok', 'rate_limited', 'overloaded', 'uncertain'] as const).map(is), [false, false, false, false])
  assert.equal(ranNothing(null), false); assert.equal(ranNothing(undefined), false); assert.equal(ranNothing(UNCERTAIN_OUTCOME), false)
})

test('#48 the vendor client\'s error for a refusal classifies as not run; its message is never returned', () => {
  const credit = classifyProviderFailure(sdk(400, 'invalid_request_error', CREDIT))
  assert.deepEqual(credit, { ran: 'no', status: 400, errorType: 'invalid_request_error' })
  assert.equal(outcomeOfFailure(sdk(400, 'invalid_request_error', CREDIT)).class, 'out_of_credit', 'the provider\'s own sentence, with a 400')
  assert.ok(!JSON.stringify(credit).includes('credit'), 'only the status and the error type word')
  for (const [status, type, cls] of [
    [400, 'invalid_request_error', 'request_rejected'], [402, 'billing_error', 'out_of_credit'], [404, 'not_found_error', 'request_rejected'],
    [413, 'request_too_large', 'request_rejected'], [422, 'invalid_request_error', 'request_rejected'],
    [401, 'authentication_error', 'key_rejected'], [403, 'permission_error', 'key_rejected'],
  ] as const) {
    assert.equal(outcomeOfFailure(sdk(status, type)).class, cls, `${status} ${type}`)
    assert.deepEqual(classifyProviderFailure(sdk(status, type)), { ran: 'no', status, errorType: type }, `${status} ${type}`)
  }
})

test('#48 vendor client errors that prove nothing: timeout, dropped connection, abort, 5xx, an error event mid-stream, a bare status', () => {
  for (const e of [
    new Anthropic.APIConnectionTimeoutError(), new Anthropic.APIConnectionError({ message: 'socket hang up' }), new Anthropic.APIUserAbortError(),
    sdk(500, 'api_error'), sdk(529, 'overloaded_error'), sdk(504, 'timeout_error'), sdk(408, 'invalid_request_error'), sdk(409, 'conflict_error'),
    // core/streaming.js: an `error` event after the stream opened carries no status
    new Anthropic.APIError(undefined, envelope('invalid_request_error'), undefined, headers()),
    // a 4xx that is not the provider's envelope: a proxy's page, an empty body, an error object that names no type
    Anthropic.APIError.generate(400, '<html>Bad Request</html>' as never, 'x', headers()), Anthropic.APIError.generate(400, undefined, 'x', headers()),
    Anthropic.APIError.generate(400, { error: { message: 'x' } }, 'x', headers()),
    new Error('boom'), null, 'text',
  ]) assert.equal(classifyProviderFailure(e).ran, 'unknown', String(e))
  assert.deepEqual(classifyProviderFailure(sdk(529, 'overloaded_error')), { ran: 'unknown', status: 529, errorType: 'overloaded_error' })
  assert.deepEqual(classifyProviderFailure(new Anthropic.APIConnectionTimeoutError()), { ran: 'unknown', status: null, errorType: null })
})

test('#48 a 429 is released only under the existing rate-limit proof', () => {
  assert.equal(classifyProviderFailure(sdk(429, 'rate_limit_error')).ran, 'no', 'the envelope with its request id in header and body')
  assert.equal(classifyProviderFailure(Anthropic.APIError.generate(429, envelope('rate_limit_error'), 'x', new Headers())).ran, 'unknown', 'no request id header')
  assert.equal(classifyProviderFailure(Anthropic.APIError.generate(429, { ...envelope('rate_limit_error'), usage: {} }, 'x', headers())).ran, 'unknown', 'an answer carrying usage')
})

test('#48 an error type that is not a plain word is never echoed', () => {
  assert.deepEqual(classifyProviderFailure(sdk(400, 'Customer Text Here')), { ran: 'unknown', status: 400, errorType: null })
})

test('#48 dazl\'s own errors carry the outcome their transport read; one without it proves nothing', () => {
  const read = new ProviderError('retry', 'provider_402', 'rejected', 402, { status: 402, errorType: 'billing_error', class: 'out_of_credit' })
  assert.deepEqual(classifyProviderFailure(read), { ran: 'no', status: 402, errorType: 'billing_error' })
  assert.deepEqual(classifyProviderFailure(new ProviderError('retry', 'provider_400', 'rejected', 400)), { ran: 'unknown', status: 400, errorType: null })
  assert.deepEqual(classifyProviderFailure(new ProviderError('retry', 'network_or_timeout', 'uncertain', undefined, UNCERTAIN_OUTCOME)), { ran: 'unknown', status: null, errorType: null })
})

test('#48 the scan code for a proven refusal', () => {
  assert.equal(refusalScanCode(401), 'key_rejected'); assert.equal(refusalScanCode(403), 'key_rejected')
  assert.equal(refusalScanCode(429), 'provider_rate_limited')
  for (const s of [400, 402, 404, 413, 422]) assert.equal(refusalScanCode(s), 'provider_rejected')
})

// Review of PR #2194: the release is an allow-list of exact status and error type pairs. The shared class alone is not enough: it
// follows the status, so a 4xx carrying a server-fault type, a word that is not the provider's, or a quota sentence on a 429 had released.
test('#48 review: only the exact status and error type pairs release; everything else is held', () => {
  const sdkLike = (status: number | undefined, type: unknown, message = 'm') => ({ status, error: { type: 'error', error: { type, message } }, headers: { get: () => null } })
  for (const [why, e] of [
    ['400 api_error (a server-fault type on a 4xx)', sdkLike(400, 'api_error')],
    ['404 overloaded_error', sdkLike(404, 'overloaded_error')],
    ['400 with a type that is not a provider word', sdkLike(400, 'Bad Request')],
    ['429 with the quota sentence and no request-id proof', sdkLike(429, 'rate_limit_error', 'You exceeded your current quota, check plan')],
    ['429 plain, no request-id proof', sdkLike(429, 'rate_limit_error', 'slow down')],
    ['409', sdkLike(409, 'invalid_request_error')],
    ['500 with the credit sentence', sdkLike(500, 'api_error', 'Your credit balance is too low')],
    ['mid-stream (no status)', sdkLike(undefined, 'invalid_request_error')],
    ['400 with a foreign envelope', { status: 400, error: { error: { type: 'x' } } }],
    ['404 invalid_request_error (wrong pair)', sdkLike(404, 'invalid_request_error')],
    ['413 invalid_request_error (wrong pair)', sdkLike(413, 'invalid_request_error')],
    ['401 permission_error (wrong pair)', sdkLike(401, 'permission_error')],
    ['403 authentication_error (wrong pair)', sdkLike(403, 'authentication_error')],
    ['402 with a type that is not billing', sdkLike(402, 'api_error')],
    ['400 insufficient_quota (another vendor\'s word)', sdkLike(400, 'insufficient_quota')],
  ] as const) assert.equal(classifyProviderFailure(e).ran, 'unknown', why)
  // and an outcome object built by hand follows the same list
  assert.equal(ranNothing({ status: 400, errorType: 'api_error', class: 'request_rejected' }), false)
  assert.equal(ranNothing({ status: 429, errorType: 'rate_limit_error', class: 'out_of_credit' }), false)
  assert.equal(ranNothing({ status: 400, errorType: null, class: 'request_rejected' }), false)
  assert.equal(ranNothing({ status: 400, errorType: 'invalid_request_error', class: 'out_of_credit' }), true, 'the credit sentence arrives as 400 invalid_request_error')
  assert.equal(ranNothing({ status: 402, errorType: 'billing_error', class: 'out_of_credit' }), true)
  assert.equal(ranNothing({ status: 400, errorType: 'billing_error', class: 'out_of_credit' }), true)
})
