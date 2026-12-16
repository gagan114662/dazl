// GetFoolish/dazl-qa#36: one rate-limit (429) answer from the model provider ended the whole scan. The provider documents it as a
// request it did not process; such an answer is now waited out and sent again, a few times. A 529 "overloaded" answer is NOT sent
// again: nothing here has ever treated it as unbilled, so it keeps the handling it had (may have been billed).
// Everything here runs on a stubbed fetch: no network, no model call, no sleeping (the wait and the random source are passed in).
import test from 'node:test'
import assert from 'node:assert/strict'
import { retryingProviderFetch, retryAfterMs, type ProviderRetryOptions } from '../lib/llm/provider-retry.ts'
import { CLAUDE_SEARCH_MODEL, runClaudeWebSearch } from '../lib/llm/claude-web-search.ts'
import { discoverLeads } from '../lib/discover/agent.ts'
import { ENRICH_MODEL, enrichLeads } from '../lib/discover/enrich.ts'
import { asStreaming, sseEvents, sseResponse } from './helpers/claude-sse.ts'

// The provider's documented error body (https://docs.anthropic.com/en/api/errors), with the request id it also sends as a header.
const refusal = (status: 429 | 529, headers: Record<string, string> = {}, details?: Record<string, unknown>) => Response.json(
  { type: 'error', error: status === 429 ? { type: 'rate_limit_error', message: 'This request would exceed your organization\'s rate limit', ...(details ? { details } : {}) } : { type: 'overloaded_error', message: 'Overloaded' }, request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy' },
  { status, headers: { 'request-id': 'req_011CSHoEeqs5C35K2UUqR7Fy', ...headers } })
const ok = () => Response.json({ ok: true })

function harness(answers: (() => Response | Promise<Response>)[], extra: Partial<ProviderRetryOptions> = {}) {
  const waits: number[] = []
  let calls = 0
  const inner: typeof fetch = async () => { const next = answers[Math.min(calls, answers.length - 1)]; calls++; return next() }
  const retry: ProviderRetryOptions = { wait: async ms => { waits.push(ms) }, random: () => 0, now: () => Date.parse('2026-12-07T12:00:00Z'), ...extra }
  return { waits, calls: () => calls, retry, fetch: retryingProviderFetch(inner, retry) }
}
const post = (f: typeof fetch, signal?: AbortSignal) => f('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}', ...(signal ? { signal } : {}) })

test('a 429 then a 200 succeeds with one more send, after waiting what Retry-After said', async () => {
  const h = harness([() => refusal(429, { 'retry-after': '7' }), ok])
  const r = await post(h.fetch)
  assert.equal(r.status, 200)
  assert.equal(h.calls(), 2)
  assert.deepEqual(h.waits, [7000])
})

test('Retry-After may be a number of seconds or an HTTP date', () => {
  const now = Date.parse('2026-12-07T12:00:00Z')
  assert.equal(retryAfterMs('7', now), 7000)
  assert.equal(retryAfterMs('0', now), 0)
  assert.equal(retryAfterMs('Mon, 07 Dec 2026 12:00:12 GMT', now), 12_000)
  assert.equal(retryAfterMs('Mon, 07 Dec 2026 11:59:00 GMT', now), 0, 'a date already past means now')
  for (const bad of [null, '', 'soon', '-3', 'NaN']) assert.equal(retryAfterMs(bad, now), null, String(bad))
})

test('a 429 with an HTTP-date Retry-After waits until that time', async () => {
  const h = harness([() => refusal(429, { 'retry-after': 'Mon, 07 Dec 2026 12:00:12 GMT' }), ok])
  assert.equal((await post(h.fetch)).status, 200)
  assert.deepEqual(h.waits, [12_000])
})

test('a 429 without Retry-After backs off, each wait a random part of a doubling ceiling', async () => {
  // never less than half a second: a draw near zero must not send again at once
  for (const [random, expected] of [[0, [500, 500, 500]], [0.1, [500, 500, 800]], [0.5, [1000, 2000, 4000]], [0.999999, [1999, 3999, 7999]]] as const) {
    const h = harness([() => refusal(429), () => refusal(429), () => refusal(429), ok], { random: () => random })
    assert.equal((await post(h.fetch)).status, 200)
    assert.deepEqual(h.waits, expected)
    h.waits.forEach((ms, i) => assert.ok(ms >= 500 && ms <= 2000 * 2 ** i, `wait ${i} within its floor and ceiling`))
  }
})

test('three 429s then a 200 succeeds on the fourth send', async () => {
  const h = harness([() => refusal(429), () => refusal(429), () => refusal(429), ok])
  assert.equal((await post(h.fetch)).status, 200)
  assert.equal(h.calls(), 4)
  assert.equal(h.waits.length, 3)
})

test('four 429s hand back the 429 itself, unread, after three more sends and no fifth', async () => {
  const h = harness([() => refusal(429)])
  const r = await post(h.fetch)
  assert.equal(r.status, 429)
  assert.equal(h.calls(), 4)
  assert.equal(h.waits.length, 3)
  assert.equal(r.headers.get('request-id'), 'req_011CSHoEeqs5C35K2UUqR7Fy')
  assert.equal((await r.json()).error.type, 'rate_limit_error', 'the caller can still read the answer as before')
})

test('a 529 overloaded answer is NOT sent again, whatever it says', async () => {
  const h = harness([() => refusal(529, { 'retry-after': '1' }), ok])
  const r = await post(h.fetch)
  assert.equal(r.status, 529)
  assert.equal(h.calls(), 1)
  assert.deepEqual(h.waits, [])
  assert.equal((await r.json()).error.type, 'overloaded_error', 'handed back unread')
})

test('a 500, a 429 that is not the provider\'s own refusal, and a network error are sent once only', async () => {
  const apiError = () => Response.json({ type: 'error', error: { type: 'api_error', message: 'Internal server error' }, request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy' }, { status: 500, headers: { 'request-id': 'req_011CSHoEeqs5C35K2UUqR7Fy', 'retry-after': '1' } })
  const cases: [string, () => Response][] = [
    ['500', apiError],
    ['a bare 429 from something in between', () => new Response('gateway rate limiting', { status: 429, headers: { 'retry-after': '1' } })],
    ['a 429 with no request id', () => Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'x' } }, { status: 429 })],
    ['a 429 that carries usage', () => Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'x' }, usage: { input_tokens: 1 }, request_id: 'req_a1' }, { status: 429, headers: { 'request-id': 'req_a1' } })],
    ['a 429 with another error type', () => Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'x' }, request_id: 'req_a1' }, { status: 429, headers: { 'request-id': 'req_a1' } })],
    ['a 503', () => new Response('unavailable', { status: 503, headers: { 'retry-after': '1' } })],
  ]
  for (const [name, answer] of cases) {
    const h = harness([answer, ok])
    const r = await post(h.fetch)
    assert.equal(r.status, answer().status, name)
    assert.equal(h.calls(), 1, name)
    assert.deepEqual(h.waits, [], name)
  }
  let calls = 0
  const f = retryingProviderFetch((async () => { calls++; throw new TypeError('fetch failed') }) as typeof fetch, { wait: async () => {}, random: () => 0 })
  await assert.rejects(post(f), /fetch failed/)
  assert.equal(calls, 1, 'a request that may have reached the provider is never sent twice')
})

test('an aborted signal ends the wait at once and nothing more is sent', async () => {
  // the real waiting function, a 30 s Retry-After: the test would time out if the abort did not end the wait
  let calls = 0
  const f = retryingProviderFetch((async () => { calls++; return refusal(429, { 'retry-after': '30' }) }) as typeof fetch)
  const stop = new AbortController()
  const started = Date.now()
  const pending = post(f, stop.signal)
  setTimeout(() => stop.abort(), 20)
  const r = await pending
  assert.ok(Date.now() - started < 5_000)
  assert.equal(r.status, 429, 'the last answer is handed back: it is known, and nothing is outstanding')
  assert.equal(calls, 1)
  // already aborted before the answer came: no wait is started at all
  const h = harness([() => refusal(429, { 'retry-after': '1' }), ok])
  assert.equal((await post(h.fetch, AbortSignal.abort())).status, 429)
  assert.equal(h.calls(), 1)
  assert.deepEqual(h.waits, [])
})

test('all waits together stay within 30 seconds', async () => {
  const long = harness([() => refusal(429, { 'retry-after': '31' }), ok])
  assert.equal((await post(long.fetch)).status, 429, 'a wait longer than the limit is not started')
  assert.equal(long.calls(), 1)
  assert.deepEqual(long.waits, [])
  const sum = harness([() => refusal(429, { 'retry-after': '12' })])
  assert.equal((await post(sum.fetch)).status, 429)
  assert.deepEqual(sum.waits, [12_000, 12_000], 'a third 12 s wait would pass 30 s')
  assert.equal(sum.calls(), 3)
  // the random addition never pushes a wait that fits past the limit
  const edge = harness([() => refusal(429, { 'retry-after': '29' }), ok], { random: () => 0.999999 })
  assert.equal((await post(edge.fetch)).status, 200)
  assert.deepEqual(edge.waits, [30_000])
})

test('a Retry-After of 0 or a date already past still waits half a second', async () => {
  for (const value of ['0', 'Mon, 07 Dec 2026 11:59:00 GMT']) {
    const h = harness([() => refusal(429, { 'retry-after': value }), () => refusal(429, { 'retry-after': value }), ok])
    assert.equal((await post(h.fetch)).status, 200)
    assert.deepEqual(h.waits, [500, 500], value)
  }
})

test('a Retry-After wait gets a random addition of up to a quarter, never less than the provider said', async () => {
  for (const [random, expected] of [[0, 8000], [0.5, 9000], [0.999999, 9999]] as const) {
    const h = harness([() => refusal(429, { 'retry-after': '8' }), ok], { random: () => random })
    assert.equal((await post(h.fetch)).status, 200)
    assert.deepEqual(h.waits, [expected])
    assert.ok(h.waits[0] >= 8000 && h.waits[0] <= 10_000)
  }
  // four lookups told the same wait do not all send again at the same moment
  const draws = [0.1, 0.4, 0.7, 0.95], waits: number[] = []
  await Promise.all(draws.map(async d => { const h = harness([() => refusal(429, { 'retry-after': '8' }), ok], { random: () => d }); await post(h.fetch); waits.push(...h.waits) }))
  assert.equal(new Set(waits).size, 4)
})

test('one waiting allowance shared by several requests is spent once, not once each', async () => {
  const waitBudget = { leftMs: 5000 }
  const a = harness([() => refusal(429, { 'retry-after': '3' }), ok], { waitBudget })
  assert.equal((await post(a.fetch)).status, 200)
  assert.deepEqual(a.waits, [3000])
  const b = harness([() => refusal(429, { 'retry-after': '3' }), ok], { waitBudget })
  assert.equal((await post(b.fetch)).status, 429, 'only 2 s of the shared allowance is left')
  assert.equal(b.calls(), 1)
  assert.deepEqual(b.waits, [])
})

// The provider's rate-limit answer may name a reason (error.details.error_code). The search call has only ever treated the answer as
// "not billed" when no reason is given or the reason is `ramp_limit_exceeded`; any other reason keeps the hold as "may have been billed".
test('a 429 rate_limit_error naming another reason is sent once; with no reason or ramp_limit_exceeded it is sent again', async () => {
  const other = harness([() => refusal(429, { 'retry-after': '1' }, { error_code: 'some_other_reason' }), ok])
  assert.equal((await post(other.fetch)).status, 429)
  assert.equal(other.calls(), 1)
  assert.deepEqual(other.waits, [])
  for (const details of [undefined, { error_code: 'ramp_limit_exceeded' }]) {
    const h = harness([() => refusal(429, { 'retry-after': '1' }, details), ok])
    assert.equal((await post(h.fetch)).status, 200)
    assert.equal(h.calls(), 2)
  }
})

test('nothing is sent again once the caller says paid work must stop', async () => {
  let allowed = true
  const h = harness([() => refusal(429), () => { allowed = false; return refusal(429) }, ok], { mayRetry: () => allowed })
  assert.equal((await post(h.fetch)).status, 429)
  assert.equal(h.calls(), 2)
})

// ---- the search call (lib/llm/claude-web-search.ts): one reservation, made before the first send, covers every send ----
const searchMessage = { model: CLAUDE_SEARCH_MODEL, type: 'message', role: 'assistant', stop_reason: 'end_turn',
  content: [{ type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://news.example/proof' }] }],
  usage: { input_tokens: 1000, output_tokens: 100, server_tool_use: { web_search_requests: 1 } } }
async function search(answers: (() => Response)[]) {
  const log: string[] = [], waits: number[] = []
  let sends = 0, reserves = 0
  const fetchImpl = asStreaming((async (url: unknown) => {
    if (String(url).endsWith('/count_tokens')) return Response.json({ input_tokens: 1500 })
    return answers[Math.min(sends++, answers.length - 1)]()
  }) as typeof fetch)
  const reserve = () => { reserves++; return { settle: (usd: number) => { log.push('settle:' + usd.toFixed(4)) }, uncertain: () => { log.push('uncertain') }, rejected: (status: number) => { log.push('rejected:' + status) } } }
  let result: Awaited<ReturnType<typeof runClaudeWebSearch>> | null = null, code: string | undefined
  try { result = await runClaudeWebSearch('not-an-api-key', 'Fixture request', reserve, fetchImpl, undefined, { wait: async ms => { waits.push(ms) }, random: () => 0 }) }
  catch (e) { code = (e as { code?: string }).code }
  return { log, waits, sends: () => sends, reserves, result, code }
}

test('search call: a 429 then an answer is one reservation, settled once at the answer\'s own cost', async () => {
  const x = await search([() => refusal(429, { 'retry-after': '3' }), () => Response.json(searchMessage)])
  assert.equal(x.code, undefined)
  assert.equal(x.sends(), 2)
  assert.equal(x.reserves, 1, 'the second send is covered by the reservation made before the first')
  assert.deepEqual(x.waits, [3000])
  assert.deepEqual(x.log, ['settle:0.0145'], 'only the request that was answered is counted: 1000 in, 100 out, 1 search')
  assert.deepEqual(x.result?.citedUrls, ['https://news.example/proof'])
})

test('search call: a 529 is sent once and stays "may have been billed", as before', async () => {
  const x = await search([() => refusal(529, { 'retry-after': '1' }), () => Response.json(searchMessage)])
  assert.equal(x.code, 'request_uncertain')
  assert.equal(x.sends(), 1)
  assert.deepEqual(x.log, ['uncertain'])
  assert.deepEqual(x.waits, [])
})

test('search call: four 429s end as rate limited exactly as one did before, the reservation given back once', async () => {
  const x = await search([() => refusal(429)])
  assert.equal(x.code, 'rate_limited')
  assert.equal(x.sends(), 4)
  assert.equal(x.reserves, 1)
  assert.deepEqual(x.log, ['rejected:429'])
})

test('search call: a 500, an unreadable 529 and a network error are sent once and stay "may have been billed"', async () => {
  for (const answer of [() => new Response('upstream', { status: 500 }), () => new Response('raw', { status: 529 }), () => { throw new Error('socket hang up') }]) {
    const x = await search([answer as () => Response, () => Response.json(searchMessage)])
    assert.equal(x.code, 'request_uncertain')
    assert.equal(x.sends(), 1)
    assert.deepEqual(x.log, ['uncertain'])
    assert.deepEqual(x.waits, [])
  }
})

test('search call: a 429 naming another reason is sent once and keeps its hold, as before; ramp_limit_exceeded is sent again', async () => {
  const other = await search([() => refusal(429, { 'retry-after': '1' }, { error_code: 'some_other_reason' }), () => Response.json(searchMessage)])
  assert.equal(other.code, 'request_uncertain')
  assert.equal(other.sends(), 1)
  assert.deepEqual(other.log, ['uncertain'])
  const ramp = await search([() => refusal(429, { 'retry-after': '1' }, { error_code: 'ramp_limit_exceeded' }), () => Response.json(searchMessage)])
  assert.equal(ramp.sends(), 2)
  assert.deepEqual(ramp.log, ['settle:0.0145'])
  const still = await search([() => refusal(429, { 'retry-after': '1' }, { error_code: 'ramp_limit_exceeded' })])
  assert.equal(still.code, 'rate_limited')
  assert.deepEqual(still.log, ['rejected:429'])
})

// ---- the discovery loop and its people pass (lib/discover): the real SDK transport over a stubbed fetch ----
const retry = (waits: number[]): ProviderRetryOptions => ({ wait: async ms => { waits.push(ms) }, random: () => 0 })
const discoveryAnswer = (model: string, text: string) => sseResponse(sseEvents({ id: 'msg_fixture36', type: 'message', role: 'assistant', model,
  content: [{ type: 'text', text }], stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } } }))
const none = '<json>{"leads":[],"note":"Synthetic fixture; no live research"}</json>'

test('discovery: a 429 then an answer returns the answer; only the answered request is counted', async () => {
  const waits: number[] = []
  let sends = 0
  const fetchImpl = (async () => (++sends === 1 ? refusal(429, { 'retry-after': '2' }) : discoveryAnswer('claude-sonnet-5-5', none))) as typeof fetch
  const result = await discoverLeads({ query: 'Find companies with a dated public buying signal.' }, { apiKey: 'synthetic-fixture', fetch: fetchImpl, retry: retry(waits) })
  assert.equal(sends, 2)
  assert.deepEqual(waits, [2000])
  assert.deepEqual({ requests: result.usage.requests, input: result.usage.input_tokens, output: result.usage.output_tokens, searches: result.usage.searches }, { requests: 1, input: 10, output: 2, searches: 1 })
})

test('discovery: four 429s throw the same status-429 error one did, which the scan reports as provider_rate_limited', async () => {
  const waits: number[] = []
  let sends = 0
  const fetchImpl = (async () => { sends++; return refusal(429) }) as typeof fetch
  await assert.rejects(discoverLeads({ query: 'Find companies with a dated public buying signal.' }, { apiKey: 'synthetic-fixture', fetch: fetchImpl, retry: retry(waits) }),
    (e: unknown) => (e as { status?: number }).status === 429)
  assert.equal(sends, 4)
  assert.equal(waits.length, 3)
})

test('discovery: a 529, a 500 and a network error are sent once and thrown as before', async () => {
  for (const [answer, check] of [
    [() => refusal(529, { 'retry-after': '1' }), (e: unknown) => (e as { status?: number }).status === 529],
    [() => Response.json({ type: 'error', error: { type: 'api_error', message: 'Internal server error' } }, { status: 500 }), (e: unknown) => (e as { status?: number }).status === 500],
    [() => { throw new TypeError('fetch failed') }, (e: unknown) => (e as { status?: number }).status === undefined],
  ] as const) {
    const waits: number[] = []
    let sends = 0
    const fetchImpl = (async () => { sends++; return (answer as () => Response)() }) as typeof fetch
    await assert.rejects(discoverLeads({ query: 'Find companies with a dated public buying signal.' }, { apiKey: 'synthetic-fixture', fetch: fetchImpl, retry: retry(waits) }), check)
    assert.equal(sends, 1)
    assert.deepEqual(waits, [])
  }
})

const lead = { company: 'Fixture Company', signal: 'is hiring', evidence_url: 'https://fixture.example/jobs', domain: null, signal_date: null, evidence_quote: null,
  person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium' as const, why: '' }

test('people pass: a 429 then an answer counts one request and is not "accounting uncertain"', async () => {
  const waits: number[] = []
  let sends = 0
  const fetchImpl = (async () => (++sends === 1 ? refusal(429, { 'retry-after': '1' }) : discoveryAnswer(ENRICH_MODEL, '<json>{}</json>'))) as typeof fetch
  const out = await enrichLeads([lead], {}, { apiKey: 'synthetic-fixture', fetch: fetchImpl, retry: retry(waits) })
  assert.equal(sends, 2)
  assert.deepEqual(waits, [1000])
  assert.equal(out.accountingUncertain, false)
  assert.equal(out.usage.requests, 1)
  assert.equal(out.usage.input_tokens, 10)
})

test('people pass: a 500 or a 529 is sent once and still ends the pass as "accounting uncertain"', async () => {
  for (const answer of [() => Response.json({ type: 'error', error: { type: 'api_error', message: 'Internal server error' } }, { status: 500 }), () => refusal(529, { 'retry-after': '1' })]) {
    const waits: number[] = []
    let sends = 0
    const fetchImpl = (async () => { sends++; return answer() }) as typeof fetch
    const out = await enrichLeads([lead], {}, { apiKey: 'synthetic-fixture', fetch: fetchImpl, retry: retry(waits) })
    assert.equal(sends, 1)
    assert.deepEqual(waits, [])
    assert.equal(out.accountingUncertain, true)
    assert.equal(out.usage.requests, 0)
  }
})
