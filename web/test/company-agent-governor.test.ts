// The gate every model call of the company agents goes through (lib/search/company-agent/governor.ts), and the client that
// carries a turn to the completion service (model.ts). No network: the provider is a function, the service is a fake fetch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createGovernor, RateLimited } from '../lib/search/company-agent/governor.ts'
import { companyAgentConfig } from '../lib/search/company-agent/config.ts'
import { gatewayModel, ResearchModelUnavailable, TURN_KIND } from '../lib/search/company-agent/model.ts'
import { ModelReplyInvalid } from '../lib/search/company-agent/agent.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const settings = (over: Partial<Parameters<typeof createGovernor>[0]> = {}) => ({ maxInFlight: 3, startGapMs: 0, backoffMs: 20, backoffMaxMs: 400, recoverMs: 10_000, ...over })

test('never more calls with the provider at once than the limit, and every call is answered', async () => {
  const g = createGovernor(settings({ maxInFlight: 3 }))
  let inside = 0, peak = 0
  const out = await Promise.all(Array.from({ length: 11 }, (_, i) => g.run(async () => { inside++; peak = Math.max(peak, inside); await sleep(8); inside--; return i })))
  assert.deepEqual(out, Array.from({ length: 11 }, (_, i) => i))
  assert.equal(peak, 3)
  assert.equal(g.stats().peak_in_flight, 3)
  assert.equal(g.stats().calls, 11)
})

test('calls start spaced apart, in the order they were asked', async () => {
  const g = createGovernor(settings({ maxInFlight: 8, startGapMs: 25 }))
  const starts: Array<[number, number]> = []
  await Promise.all(Array.from({ length: 5 }, (_, i) => g.run(async () => { starts.push([i, Date.now()]) })))
  assert.deepEqual(starts.map(s => s[0]), [0, 1, 2, 3, 4])
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i][1] - starts[i - 1][1] >= 23, `call ${i} started ${starts[i][1] - starts[i - 1][1]} ms after the one before`)
})

test('a rate limit is waited out and asked again: the call still succeeds, later, and the limit is halved meanwhile', async () => {
  const g = createGovernor(settings({ maxInFlight: 8, backoffMs: 40 }), { random: () => 1 })
  let attempts = 0
  const began = Date.now()
  const answer = await g.run(async () => { if (++attempts <= 2) throw new RateLimited(429); return 'answered' })
  assert.equal(answer, 'answered')
  assert.equal(attempts, 3)
  // two pauses: 40 ms, then 80 ms (doubling)
  assert.ok(Date.now() - began >= 115, `waited ${Date.now() - began} ms`)
  const s = g.stats()
  assert.equal(s.rate_limited, 2)
  assert.equal(s.rate_limit_waits, 2)
  assert.equal(s.limit, 2, 'eight, halved twice')
  assert.ok(s.waited_ms >= 115)
})

test('the pause is never shorter than the wait the provider named, and jitter only ever shortens the gate\'s own pause by half', async () => {
  const named = createGovernor(settings({ backoffMs: 5 }), { random: () => 0 })
  let attempts = 0
  const began = Date.now()
  await named.run(async () => { if (++attempts === 1) throw new RateLimited(429, 90) })
  assert.ok(Date.now() - began >= 85, `waited ${Date.now() - began} ms for a named 90 ms`)
  const own = createGovernor(settings({ backoffMs: 100 }), { random: () => 0 })
  attempts = 0
  const start = Date.now()
  await own.run(async () => { if (++attempts === 1) throw new RateLimited(529) })
  const waited = Date.now() - start
  assert.ok(waited >= 48 && waited < 95, `with the least jitter the 100 ms pause is 50 ms, got ${waited}`)
})

test('several calls refused in one breath are one slowdown, and every one of them is answered in the end', async () => {
  const g = createGovernor(settings({ maxInFlight: 4, backoffMs: 30 }), { random: () => 1 })
  const refused = new Set<number>()
  const out = await Promise.all(Array.from({ length: 4 }, (_, i) => g.run(async () => { await sleep(10); if (!refused.has(i)) { refused.add(i); throw new RateLimited(429) } return i })))
  assert.deepEqual(out, [0, 1, 2, 3])
  const s = g.stats()
  assert.equal(s.rate_limited, 4)
  assert.equal(s.rate_limit_waits, 1, 'four refusals of calls that were already out are one event')
  assert.equal(s.limit, 2, 'halved once, not four times')
})

test('the allowance comes back one call at a time while nothing is refused', async () => {
  const g = createGovernor(settings({ maxInFlight: 4, backoffMs: 5, recoverMs: 40 }), { random: () => 1 })
  let attempts = 0
  await g.run(async () => { if (++attempts <= 2) throw new RateLimited(429) })
  assert.equal(g.stats().limit, 1)
  await sleep(50)
  assert.equal(g.stats().limit, 2)
  await sleep(90)
  assert.equal(g.stats().limit, 4, 'never above what was configured')
  // ...and while it is down, no more calls than the reduced number are out at once
  const low = createGovernor(settings({ maxInFlight: 4, backoffMs: 5, recoverMs: 60_000 }), { random: () => 1 })
  attempts = 0
  await low.run(async () => { if (++attempts <= 1) throw new RateLimited(429) })
  let inside = 0, peak = 0
  await Promise.all(Array.from({ length: 6 }, () => low.run(async () => { inside++; peak = Math.max(peak, inside); await sleep(5); inside-- })))
  assert.equal(peak, 2)
})

test('only its own signal ends a call that keeps being refused; any other failure is the caller\'s at once', async () => {
  const g = createGovernor(settings({ backoffMs: 10, backoffMaxMs: 20 }))
  const time = new AbortController()
  let attempts = 0
  setTimeout(() => time.abort(new Error('time is up')), 120)
  await assert.rejects(g.run(async () => { attempts++; throw new RateLimited(429) }, time.signal), /time is up/)
  assert.ok(attempts >= 3, `asked again and again until then: ${attempts}`)
  // a waiting call that never got a place ends the same way, and leaves the line
  const busy = createGovernor(settings({ maxInFlight: 1 }))
  const hold = busy.run(() => sleep(80))
  const second = new AbortController()
  setTimeout(() => second.abort(new Error('gave up waiting')), 15)
  await assert.rejects(busy.run(async () => 'never', second.signal), /gave up waiting/)
  assert.equal(await busy.run(async () => 'next in line'), 'next in line')
  await hold
  let calls = 0
  await assert.rejects(g.run(async () => { calls++; throw new Error('broken prompt') }), /broken prompt/)
  assert.equal(calls, 1, 'not asked again')
})

// --- the client ---
const cfg = companyAgentConfig({ DAZL_MODEL_BACKOFF_MS: '10', DAZL_MODEL_BACKOFF_MAX_MS: '40', DAZL_MODEL_START_GAP_MS: '0', DAZL_MODEL_RETRIES: '2' })
const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, subscription_auth: true, prompt_cache: true, models: ['claude-sonnet-4-6', 'claude-fable-5-2'], research: { model: 'claude-fable-5-2', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], max_tokens: 32000, prompt_max_bytes: 200000 } }
const usage = () => ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 0, requests: 0, usd: 0 })
type Sent = { url: string; body: Record<string, unknown> | null; auth: string | null }
function service(answer: (body: Record<string, unknown>, n: number) => Response | Promise<Response>, health: unknown = contract) {
  const sent: Sent[] = []
  let n = 0
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), auth = new Headers(init?.headers).get('authorization')
    if (new URL(url).pathname === '/health') { sent.push({ url, body: null, auth }); return Response.json(health) }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    sent.push({ url, body, auth })
    return answer(body, n++)
  }) as typeof fetch
  return { fake, sent, posts: () => sent.filter(s => s.body) }
}
const reply = (value: unknown, tokens = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 }) => Response.json({ response: JSON.stringify(value), model: 'claude-fable-5-2', usage: tokens, stop_reason: 'end_turn' })
const ask = (s: ReturnType<typeof service>, over: Partial<Parameters<typeof gatewayModel>[1]> = {}, u = usage()) => ({ u, model: gatewayModel(cfg, { url: 'http://completion.fixture.test:8900', token: 'fixture-token-only', governor: createGovernor(cfg.governor), usage: u, maxUsd: Infinity, fetch: s.fake, ...over }) })
const turn = { prefixChars: 40, breakpoints: [60, 80, 120, 150], signal: new AbortController().signal }
const prompt = 'x'.repeat(200)

test('a turn is one bounded request on the research model at the configured effort, counted at the model\'s listed price', async () => {
  const s = service(() => reply({ action: 'finish' }))
  const metered: number[][] = []
  const { model, u } = ask(s, { meter: (usd, i, o) => metered.push([usd, i, o]) })
  const answer = await runWithoutAccountSpend('test', () => model(prompt, turn))
  assert.deepEqual(answer.value, { action: 'finish' })
  const [post] = s.posts()
  assert.equal(new URL(post.url).pathname, '/api/hermes/analyze')
  assert.equal(post.auth, 'Bearer fixture-token-only')
  assert.deepEqual({ model: post.body!.model, effort: post.body!.effort, max_tokens: post.body!.max_tokens, kind: post.body!.response_kind, prompt: post.body!.prompt }, { model: 'claude-fable-5-2', effort: 'high', max_tokens: cfg.maxTokens, kind: TURN_KIND, prompt })
  // USD 8 in / 40 out per million; cache writes at twice the input price, cache reads at a tenth
  const usd = (1000 * 8 + 100 * 40 + 500 * 8 * 2 + 4000 * 8 * 0.1) / 1e6
  assert.ok(Math.abs(answer.usage!.usd - usd) < 1e-9)
  assert.deepEqual([u.requests, u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens], [1, 1000, 100, 4000, 500])
  assert.ok(Math.abs(u.usd - usd) < 1e-9)
  assert.deepEqual(metered.map(m => [m[1], m[2]]), [[1000, 100]])
})

test('the places where the prompt repeats itself go with it: the shared opening always, the turn ends only to a service that takes them, never more than four places', async () => {
  const plain = service(() => reply({}))
  await runWithoutAccountSpend('test', () => ask(plain).model(prompt, turn))
  assert.equal(plain.posts()[0].body!.cache_prefix_chars, 40)
  assert.equal('cache_breakpoints' in plain.posts()[0].body!, false, 'a service that does not say it takes them is not sent them')
  const taking = service(() => reply({}), { ...contract, cache_breakpoints: 4 })
  await runWithoutAccountSpend('test', () => ask(taking).model(prompt, turn))
  assert.equal(taking.posts()[0].body!.cache_prefix_chars, 40)
  assert.deepEqual(taking.posts()[0].body!.cache_breakpoints, [80, 120, 150], 'the three newest, ascending: four places with the opening')
  await runWithoutAccountSpend('test', () => ask(taking).model(prompt, { ...turn, breakpoints: [30, 40, 90] }))
  assert.deepEqual(taking.posts()[1].body!.cache_breakpoints, [90], 'a place inside the opening is not a second place')
  const uncached = service(() => reply({}), { ...contract, prompt_cache: false, cache_breakpoints: true })
  await runWithoutAccountSpend('test', () => ask(uncached).model(prompt, turn))
  assert.equal('cache_prefix_chars' in uncached.posts()[0].body!, false)
  assert.equal('cache_breakpoints' in uncached.posts()[0].body!, false)
})

test('a 429 or 529 from the provider is waited out and the same turn asked again; it is never an error and never counted as spent', async () => {
  for (const refusal of [() => Response.json({ error: 'completion_unavailable', provider_status: 429, retry_after_s: 0.03 }, { status: 429 }), () => Response.json({ error: 'completion_unavailable', provider_status: 529, retry_after_s: null }, { status: 529 })]) {
    const s = service((_, n) => (n < 2 ? refusal() : reply({ action: 'read' })))
    const governor = createGovernor(cfg.governor)
    const { model, u } = ask(s, { governor })
    const began = Date.now()
    const answer = await runWithoutAccountSpend('test', () => model(prompt, turn))
    assert.deepEqual(answer.value, { action: 'read' })
    assert.equal(s.posts().length, 3)
    assert.ok(Date.now() - began >= 10, 'it waited')
    assert.equal(governor.stats().rate_limited, 2)
    assert.equal(u.requests, 1, 'only the answered call is a request of the search')
    assert.deepEqual(s.posts().map(p => p.body!.prompt), [prompt, prompt, prompt])
  }
})

test('a call the service could not complete for a passing reason is asked again a few times, then given up; a refused request is not asked again', async () => {
  const passing = service((_, n) => (n < 2 ? Response.json({ error: 'completion_unavailable', provider_status: 500, retry_after_s: null }, { status: 502 }) : reply({ ok: 1 })))
  assert.deepEqual((await runWithoutAccountSpend('test', () => ask(passing).model(prompt, turn))).value, { ok: 1 })
  assert.equal(passing.posts().length, 3)
  const down = service(() => Response.json({ error: 'completion_unavailable', provider_status: null, retry_after_s: null }, { status: 502 }))
  await assert.rejects(runWithoutAccountSpend('test', () => ask(down).model(prompt, turn)), /model_request_failed/)
  assert.equal(down.posts().length, 1 + cfg.transientRetries)
  const invalid = service(() => Response.json({ error: 'invalid_completion' }, { status: 400 }))
  await assert.rejects(runWithoutAccountSpend('test', () => ask(invalid).model(prompt, turn)), /model_request_refused/)
  assert.equal(invalid.posts().length, 1)
  const dropped = service(() => { throw new TypeError('connection reset') })
  await assert.rejects(runWithoutAccountSpend('test', () => ask(dropped).model(prompt, turn)), /model_request_failed/)
  assert.equal(dropped.posts().length, 1 + cfg.transientRetries)
})

test('nothing is sent to a service that does not state the bounded contract, the research model, the effort or room for the turn', async () => {
  const cases: Array<[string, unknown]> = [
    ['gateway_unbounded', { ...contract, tool_calls: true }], ['gateway_unbounded', { ...contract, completion_contract: 'other' }], ['gateway_unbounded', { ...contract, retries: 2 }],
    ['subscription_auth_required', { ...contract, subscription_auth: false }],
    ['research_model_not_offered', { ...contract, research: undefined }], ['research_model_not_offered', { ...contract, models: ['claude-sonnet-4-6'] }], ['research_model_not_offered', { ...contract, research: { ...contract.research, model: 'claude-sonnet-4-6' } }],
    ['research_effort_not_offered', { ...contract, research: { ...contract.research, efforts: ['low'] } }],
    ['research_limits_too_small', { ...contract, research: { ...contract.research, max_tokens: 4096 } }], ['research_limits_too_small', { ...contract, research: { ...contract.research, prompt_max_bytes: 32000 } }],
  ]
  for (const [why, health] of cases) {
    const s = service(() => reply({}), health)
    await assert.rejects(runWithoutAccountSpend('test', () => ask(s).model(prompt, turn)), (error: unknown) => error instanceof ResearchModelUnavailable && error.message === why && error.fatal === true, why)
    assert.equal(s.posts().length, 0, why)
  }
  // the provider turning the account or the model away is the same kind of end: no company can be researched
  const denied = service(() => Response.json({ error: 'completion_unavailable', provider_status: 403, retry_after_s: null }, { status: 403 }))
  await assert.rejects(runWithoutAccountSpend('test', () => ask(denied).model(prompt, turn)), (error: unknown) => error instanceof ResearchModelUnavailable)
  assert.equal(denied.posts().length, 1)
})

test('the search\'s spending limit holds: a turn whose worst case does not fit is refused before anything is sent', async () => {
  const s = service(() => reply({}))
  const u = { ...usage(), usd: 0.99 }
  await assert.rejects(runWithoutAccountSpend('test', () => ask(s, { maxUsd: 1 }, u).model(prompt, turn)), (error: unknown) => error instanceof SpendRefused && error.reason === 'scan_spend_cap')
  assert.equal(s.sent.length, 0)
  assert.equal(u.usd, 0.99)
  // with room it is sent, and what it cost is added
  const roomy = { ...usage(), usd: 0 }
  await runWithoutAccountSpend('test', () => ask(s, { maxUsd: 5 }, roomy).model(prompt, turn))
  assert.ok(roomy.usd > 0 && roomy.usd < 0.1)
})

test('an answer that is not the object asked for is its own kind of failure, and what it cost is still counted', async () => {
  const s = service(() => Response.json({ response: '{"action":"sea', model: 'claude-fable-5-2', usage: { input_tokens: 10, output_tokens: 12000 }, stop_reason: 'max_tokens' }))
  const { model, u } = ask(s)
  await assert.rejects(runWithoutAccountSpend('test', () => model(prompt, turn)), (error: unknown) => error instanceof ModelReplyInvalid)
  assert.equal(u.output_tokens, 12000)
  assert.equal(s.posts().length, 1, 'the caller decides whether to ask again')
})
