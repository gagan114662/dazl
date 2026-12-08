// GetFoolish/dazl-qa#48: a provider answer that proves nothing ran must not be held as billed.
// The one rule (lib/llm/provider-refusal.ts): an HTTP answer the provider gave BEFORE any generation, in its own error
// envelope with its request id, with the documented status + error type pair. Everything else stays uncertain.
// Shapes: the vendor SDK in node_modules (@anthropic-ai/sdk core/error.js APIError: status, error (the body), headers; a
// mid-stream `error` event is thrown with status undefined, core/streaming.js) and resources/shared.d.ts ErrorType.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Anthropic from '@anthropic-ai/sdk'
import { classifyProviderAnswer, classifyProviderFailure, refusalScanCode } from '../lib/llm/provider-refusal.ts'
import { ProviderError } from '../lib/llm/provider.ts'

const REQ = 'req_011CSHoEeqs5C35K2UUqR7Fy'
const envelope = (type: string, message = 'x') => ({ type: 'error', error: { type, message }, request_id: REQ })
// The provider's wording for an account out of credit, as it answered production on 2026-12-08 (HTTP 400).
const CREDIT = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'

test('#48 the documented pre-generation refusals prove the request did not run', () => {
  for (const [status, type] of [
    [400, 'invalid_request_error'], [400, 'billing_error'], [402, 'billing_error'], [404, 'not_found_error'], [413, 'request_too_large'],
    [422, 'invalid_request_error'], [401, 'authentication_error'], [403, 'permission_error'],
  ] as const) {
    assert.deepEqual(classifyProviderAnswer(status, envelope(type, CREDIT), REQ), { ran: 'no', status, errorType: type }, `${status} ${type}`)
  }
})

test('#48 a 429 is proven only by the existing rate-limit rule', () => {
  assert.equal(classifyProviderAnswer(429, envelope('rate_limit_error'), REQ).ran, 'no')
  assert.equal(classifyProviderAnswer(429, { ...envelope('rate_limit_error'), usage: {} }, REQ).ran, 'unknown')
})

test('#48 everything else stays uncertain', () => {
  const unknown = (status: number | null, body: unknown, header: string | null, why: string) => assert.equal(classifyProviderAnswer(status, body, header).ran, 'unknown', why)
  unknown(500, envelope('api_error'), REQ, '5xx')
  unknown(529, envelope('overloaded_error'), REQ, 'overloaded')
  unknown(504, envelope('timeout_error'), REQ, 'gateway timeout')
  unknown(408, envelope('invalid_request_error'), REQ, 'an undocumented status')
  unknown(409, envelope('conflict_error'), REQ, 'conflict is not in the list')
  unknown(400, envelope('api_error'), REQ, 'the type does not match the status')
  unknown(402, envelope('invalid_request_error'), REQ, 'the type does not match the status')
  unknown(400, '<html>Bad Request</html>', REQ, 'a proxy page, not the provider envelope')
  unknown(400, { error: { type: 'invalid_request_error', message: 'x' } }, REQ, 'no envelope type')
  unknown(400, envelope('invalid_request_error'), null, 'no request id header')
  unknown(400, envelope('invalid_request_error'), 'req_other', 'request id mismatch')
  unknown(400, { ...envelope('invalid_request_error'), content: [] }, REQ, 'an answer carrying content')
  unknown(400, { ...envelope('invalid_request_error'), usage: { input_tokens: 1 } }, REQ, 'an answer carrying usage')
  unknown(null, envelope('invalid_request_error'), REQ, 'no HTTP status: an in-stream error')
  unknown(200, envelope('invalid_request_error'), REQ, 'a 2xx is never a refusal')
})

test('#48 the SDK error for a 400 credit refusal classifies as not run; its message is never returned', () => {
  const headers = new Headers({ 'request-id': REQ })
  const e = Anthropic.APIError.generate(400, envelope('invalid_request_error', CREDIT), CREDIT, headers)
  const c = classifyProviderFailure(e)
  assert.deepEqual(c, { ran: 'no', status: 400, errorType: 'invalid_request_error' })
  assert.ok(!JSON.stringify(c).includes('credit'), 'only the status and the fixed error type')
})

test('#48 SDK errors that prove nothing: timeout, dropped connection, abort, 5xx, an error event mid-stream', () => {
  const headers = new Headers({ 'request-id': REQ })
  for (const e of [
    new Anthropic.APIConnectionTimeoutError(), new Anthropic.APIConnectionError({ message: 'socket hang up' }), new Anthropic.APIUserAbortError(),
    Anthropic.APIError.generate(500, envelope('api_error'), 'x', headers), Anthropic.APIError.generate(529, envelope('overloaded_error'), 'x', headers),
    // core/streaming.js: an `error` event after the stream opened carries no status
    new Anthropic.APIError(undefined, envelope('invalid_request_error'), undefined, headers),
    new Error('boom'), null, 'text',
  ]) assert.equal(classifyProviderFailure(e).ran, 'unknown', String(e))
  assert.deepEqual(classifyProviderFailure(Anthropic.APIError.generate(529, envelope('overloaded_error'), 'x', headers)), { ran: 'unknown', status: 529, errorType: 'overloaded_error' })
})

test('#48 an error type outside the documented list is never echoed', () => {
  assert.deepEqual(classifyProviderAnswer(400, envelope('customer text here'), REQ), { ran: 'unknown', status: 400, errorType: 'other' })
  assert.deepEqual(classifyProviderAnswer(700, null, null), { ran: 'unknown', status: null, errorType: null })
})

test('#48 a bare ProviderError carries a status and no envelope: it proves nothing here', () => {
  assert.deepEqual(classifyProviderFailure(new ProviderError('retry', 'provider_400', 'rejected', 400)), { ran: 'unknown', status: 400, errorType: null })
})

test('#48 the scan code for a proven refusal', () => {
  assert.equal(refusalScanCode(401), 'key_rejected'); assert.equal(refusalScanCode(403), 'key_rejected')
  assert.equal(refusalScanCode(429), 'provider_rate_limited')
  for (const s of [400, 402, 404, 413, 422]) assert.equal(refusalScanCode(s), 'provider_rejected')
})
