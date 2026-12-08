// lib/llm/provider-outcome.ts: ONE reading of a model provider's HTTP answer, used by every caller (GetFoolish/dazl-qa#31,
// #32 for deep health; #48 for "the refused call ran nothing"). The body of a refused answer is read once, here; callers pass
// the plain result on (the thrown error carries it), so nobody reads the body twice.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyProviderAnswer, readProviderOutcome, UNCERTAIN_OUTCOME, type OutcomeClass } from '../lib/llm/provider-outcome.ts'
import { anthropicProvider, ProviderError } from '../lib/llm/provider.ts'
import { runClaudeWebSearch } from '../lib/llm/claude-web-search.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'

const SECRET = 'sk-ant-api03-FIXTUREsecretFIXTUREsecretFIXTURE'
const err = (status: number, type: string, message: string) => new Response(JSON.stringify({ type: 'error', error: { type, message }, request_id: 'req_abc' }), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_abc' } })

// The reviewer's table (PR #2193), each row with the class it must have.
const TABLE: [string, number, string, string, OutcomeClass][] = [
  ['the 2026-12-08 answer', 400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.', 'out_of_credit'],
  ['spend limit reached', 400, 'invalid_request_error', 'You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.', 'out_of_credit'],
  ['billing error type', 402, 'billing_error', 'x', 'out_of_credit'],
  ['quota used up, said with a 429', 429, 'insufficient_quota', 'You exceeded your current quota, please check your plan and billing details.', 'out_of_credit'],
  ['malformed request', 400, 'invalid_request_error', 'messages.0.content: Input should be a valid list', 'request_rejected'],
  ['malformed request whose text echoes the words', 400, 'invalid_request_error', 'prompt mentions credit balance of the buyer', 'request_rejected'],
  ['model not found', 404, 'not_found_error', 'model: x', 'request_rejected'],
  ['too large', 413, 'request_too_large', 'x', 'request_rejected'],
  ['unprocessable', 422, 'invalid_request_error', 'x', 'request_rejected'],
  ['rate limit', 429, 'rate_limit_error', 'This request would exceed your organization rate limit', 'rate_limited'],
  ['invalid key', 401, 'authentication_error', 'invalid x-api-key', 'key_rejected'],
  ['permission', 403, 'permission_error', 'Your API key does not have permission to use the specified resource.', 'key_rejected'],
  ['overloaded', 529, 'overloaded_error', 'Overloaded', 'overloaded'],
  ['unavailable', 503, 'api_error', 'x', 'overloaded'],
  ['server fault', 500, 'api_error', 'Internal server error', 'uncertain'],
  ['request timeout', 408, 'timeout_error', 'x', 'uncertain'],
  ['conflict', 409, 'invalid_request_error', 'x', 'uncertain'],
]
test('one table: every status and error type has one class', async () => {
  for (const [name, status, type, message, cls] of TABLE) {
    assert.equal(classifyProviderAnswer(status, type, message), cls, name)
    assert.deepEqual(await readProviderOutcome(err(status, type, message)), { status, errorType: type, class: cls }, name)
  }
  assert.deepEqual(await readProviderOutcome(new Response('{"content":[]}', { status: 200 })), { status: 200, errorType: null, class: 'ok' })
})

test('an answer that is not the provider\'s own error (a proxy page, an empty body) is uncertain, whatever its status', async () => {
  for (const res of [new Response('', { status: 403 }), new Response('<html>Forbidden</html>', { status: 403 }), new Response('{}', { status: 401 }), new Response('{"error":"nope"}', { status: 400 }),
    new Response('gateway rate limiting', { status: 429 }), new Response(JSON.stringify({ message: 'Your credit balance is too low' }), { status: 400 })]) {
    const status = res.status
    assert.deepEqual(await readProviderOutcome(res), { status, errorType: null, class: 'uncertain' })
  }
  // an overloaded or unavailable status needs no body to be what it is
  assert.equal((await readProviderOutcome(new Response('upstream connect error', { status: 503 }))).class, 'overloaded')
  assert.deepEqual(UNCERTAIN_OUTCOME, { status: 0, errorType: null, class: 'uncertain' })
})

test('the body is read once, here: a 2xx body is left for the caller, a refused body is used up, a long or stalled one gives uncertain', async () => {
  const ok = new Response('{"a":1}', { status: 200 })
  await readProviderOutcome(ok)
  assert.equal(ok.bodyUsed, false)
  const refused = err(400, 'invalid_request_error', 'x')
  await readProviderOutcome(refused)
  assert.equal(refused.bodyUsed, true)
  const long = new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'x'.repeat(200_000) } }), { status: 401 })
  assert.equal((await readProviderOutcome(long)).class, 'uncertain')
  const t0 = Date.now()
  const stalled = new Response(new ReadableStream({ start() { /* never closes */ } }), { status: 401 })
  assert.equal((await readProviderOutcome(stalled, { waitMs: 50 })).class, 'uncertain')
  assert.ok(Date.now() - t0 < 1500)
})

test('only fixed words leave: the error type is kept only when it is a plain provider word, and never the message', async () => {
  const o = await readProviderOutcome(err(400, `weird type ${SECRET}`, `key ${SECRET}`))
  assert.deepEqual(o, { status: 400, errorType: null, class: 'request_rejected' })
  assert.ok(!JSON.stringify(await readProviderOutcome(err(401, 'authentication_error', `invalid x-api-key ${SECRET}`))).includes('sk-ant'))
})

const fetchOf = (res: () => Response) => (async () => res()) as unknown as typeof fetch
test('a completion: the thrown error carries the outcome, and is otherwise what it was', () => runWithoutAccountSpend('test', async () => {
  for (const [res, kind, message, cls] of [
    [() => err(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'), 'retry', 'provider_400', 'out_of_credit'],
    [() => err(401, 'authentication_error', 'invalid x-api-key'), 'auth', 'key_rejected', 'key_rejected'],
    [() => new Response('', { status: 403 }), 'auth', 'key_rejected', 'uncertain'],
    [() => err(400, 'invalid_request_error', 'max_tokens: must be positive'), 'retry', 'provider_400', 'request_rejected'],
    [() => err(529, 'overloaded_error', 'Overloaded'), 'retry', 'provider_529', 'overloaded'],
  ] as const) {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(res), 5), (e: unknown) => {
      assert.ok(e instanceof ProviderError)
      assert.deepEqual([e.kind, e.message, e.outcome?.class, e.outcome?.status], [kind, message, cls, res().status])
      return true
    })
  }
  // nothing answered: uncertain
  await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', (async () => { throw new TypeError('socket hang up') }) as unknown as typeof fetch, 5),
    (e: unknown) => e instanceof ProviderError && e.message === 'network_or_timeout' && e.outcome?.class === 'uncertain')
}))

test('a search call: the thrown error carries the outcome', async () => {
  const hold = () => ({ settle: async () => {}, uncertain: () => {}, rejected: async () => {} })
  for (const [res, code, cls] of [
    [() => err(401, 'authentication_error', 'invalid x-api-key'), 'key_rejected', 'key_rejected'],
    [() => err(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'), 'provider_refused', 'out_of_credit'],   // GetFoolish/dazl-qa#48: a refusal, not "uncertain"
    [() => err(400, 'invalid_request_error', 'tools.0: unknown'), 'provider_refused', 'request_rejected'],
  ] as const) {
    let n = 0
    const f = (async () => (++n === 1 ? Response.json({ input_tokens: 1500 }) : res())) as unknown as typeof fetch
    await assert.rejects(runClaudeWebSearch(SECRET, 'Fixture request about roofing services in an arbitrary place', hold, f),
      (e: unknown) => { const x = e as { code?: string; outcome?: { class?: string } }; assert.deepEqual([x.code, x.outcome?.class], [code, cls]); return true })
  }
})
