// GetFoolish/dazl-qa#31, #32: what the model provider answered the app's real calls is recorded where the deep health
// check can read it (lib/ops/model-credential.ts). A refusal of the key or an out-of-credit answer is counted per key
// owner; a success clears the run. Only a class is kept: never the key, any part of it, or the provider's words.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { anthropicProvider, ProviderError } from '../lib/llm/provider.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'
import { runClaudeWebSearch } from '../lib/llm/claude-web-search.ts'
import { retryingProviderFetch } from '../lib/llm/provider-retry.ts'
import { anthropicCountTokens } from '../lib/llm/spend-guard.ts'
import type { Db } from '../lib/db/client.ts'
import { classifyRefusal, noteModelAnswer, readModelCredential, recordModelOutcome, refusalSentence, resetModelOutcomeMemory, withModelKeyOwner, type ModelKeyScope } from '../lib/ops/model-credential.ts'

// what this process remembers about earlier calls (the success throttle) is per test
beforeEach(() => resetModelOutcomeMemory())

const SECRET = 'sk-ant-api03-FIXTUREsecretFIXTUREsecretFIXTURE'
const CREDIT_BODY = { type: 'error', error: { type: 'invalid_request_error', message: `Your credit balance is too low to access the Anthropic API. Key ${SECRET} org acme-private-org` }, request_id: 'req_private_011' }
const store = () => { const raw = new Database(':memory:'); migrateAllSqlite(raw); return { raw, db: sqliteDb(raw) } }
const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
const OK_BODY = { content: [{ type: 'text', text: 'yes' }], model: 'claude-sonnet-4-5', usage: { input_tokens: 3, output_tokens: 1 } }
// the transport itself is under test, outside any scan or account (lib/scan/spend-cap.ts)
const scoped = <T>(s: ModelKeyScope, f: () => Promise<T>) => withModelKeyOwner(s, () => runWithoutAccountSpend('test', f))
const dump = (raw: Database.Database) => JSON.stringify(raw.prepare("SELECT k, v FROM work_queue_meta WHERE k LIKE 'model:%' ORDER BY k").all())

test('classify: a rejected key and an empty account are refusals; a rate limit, a server fault and a bad request are not', () => {
  assert.equal(classifyRefusal(401), 'key_rejected')
  assert.equal(classifyRefusal(403, 'permission_error', 'nope'), 'key_rejected')
  assert.equal(classifyRefusal(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'), 'out_of_credit')
  assert.equal(classifyRefusal(402), 'out_of_credit')
  assert.equal(classifyRefusal(400, 'billing_error', ''), 'out_of_credit')
  // another vendor's wording for the same thing (a 429 that is not a rate limit)
  assert.equal(classifyRefusal(429, 'insufficient_quota', 'You exceeded your current quota, please check your plan and billing details.'), 'out_of_credit')
  assert.equal(classifyRefusal(429, 'rate_limit_error', 'slow down'), null)
  assert.equal(classifyRefusal(400, 'invalid_request_error', 'max_tokens: field required'), null)
  assert.equal(classifyRefusal(500), null)
  assert.equal(classifyRefusal(529, 'overloaded_error', 'Overloaded'), null)
})

test('recorded: refusals count up per owner, a success clears that owner only, and only numbers are stored', async () => {
  const { raw, db } = store()
  assert.deepEqual(await readModelCredential(db), { trial: null, platform: null, customer: null })
  await recordModelOutcome(db, 'trial', 'out_of_credit', 1000)
  await recordModelOutcome(db, 'trial', 'out_of_credit', 1001)
  await recordModelOutcome(db, 'trial', 'key_rejected', 1002)
  await recordModelOutcome(db, 'customer', 'key_rejected', 1003)
  let s = await readModelCredential(db)
  assert.deepEqual(s.trial, { refused_in_a_row: 3, refused_total: 3, class: 'key_rejected', refused_at: 1002 })
  assert.deepEqual(s.customer, { refused_in_a_row: 1, refused_total: 1, class: 'key_rejected', refused_at: 1003 })
  assert.equal(s.platform, null)
  await recordModelOutcome(db, 'trial', 'ok', 1010)
  s = await readModelCredential(db)
  assert.deepEqual(s.trial, { refused_in_a_row: 0, refused_total: 3, class: null, refused_at: 1002 })
  assert.equal(s.customer?.refused_in_a_row, 1)
  // a first success with nothing recorded before leaves a row saying so (a call was seen to work)
  await recordModelOutcome(db, 'platform', 'ok', 1011)
  assert.deepEqual((await readModelCredential(db)).platform, { refused_in_a_row: 0, refused_total: 0, class: null, refused_at: null })
  for (const row of raw.prepare("SELECT k, v FROM work_queue_meta WHERE k LIKE 'model:%'").all() as { k: string; v: unknown }[]) {
    assert.match(row.k, /^model:(trial|platform|customer):(streak|class|refused_at|refused_total)$/)
    assert.equal(typeof row.v, 'number')
  }
})

test('sentence: the owner, the count and fixed words for the class', () => {
  assert.equal(refusalSentence('trial', 3, 'out_of_credit'), 'the model provider refused the last 3 calls with the trial key: credit balance too low')
  assert.equal(refusalSentence('platform', 1, 'key_rejected'), 'the model provider refused the last call with the platform key: key rejected')
})

test('a real completion: an out-of-credit answer is recorded for the key owner in scope; the error the caller gets is unchanged', async () => {
  const { raw, db } = store()
  await scoped({ owner: 'trial', db }, async () => {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(400, CREDIT_BODY), 5), (e: unknown) => e instanceof ProviderError && e.message === 'provider_400' && e.charge === 'rejected' && e.status === 400)
  })
  const s = await readModelCredential(db)
  assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class], [1, 'out_of_credit'])
  // nothing of the key, the provider's message, its request id or the account is stored
  assert.ok(!/sk-ant|FIXTURE|credit balance|acme|req_private/i.test(dump(raw)), dump(raw))
})

test('a real completion: a rejected key (401) is recorded; a later success clears it', async () => {
  const { db } = store()
  await scoped({ owner: 'trial', db }, async () => {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), 5), (e: unknown) => e instanceof ProviderError && e.kind === 'auth')
    assert.deepEqual([(await readModelCredential(db)).trial?.refused_in_a_row, (await readModelCredential(db)).trial?.class], [1, 'key_rejected'])
    await anthropicProvider.completeDetailed!(SECRET, 'hello', answer(200, OK_BODY), 5)
  })
  assert.equal((await readModelCredential(db)).trial?.refused_in_a_row, 0)
})

test("a customer's own key refused is counted under 'customer', never under the app's keys", async () => {
  const { db } = store()
  await scoped({ owner: 'customer', db }, async () => {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(401, {}), 5))
  })
  const s = await readModelCredential(db)
  assert.equal(s.customer?.refused_in_a_row, 1)
  assert.equal(s.trial, null)
})

test('neither a refusal nor a success: a rate limit, a server fault and a dropped connection record nothing', async () => {
  const { raw, db } = store()
  await scoped({ owner: 'trial', db }, async () => {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(429, { type: 'error', error: { type: 'rate_limit_error', message: 'x' } }), 5))
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(500, {}), 5))
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', (async () => { throw new Error('socket hang up') }) as unknown as typeof fetch, 5))
  })
  assert.equal(dump(raw), '[]')
})

test('no owner in scope: nothing is recorded and the call is untouched', async () => {
  const { raw } = store()
  await runWithoutAccountSpend('test', () => assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(401, {}), 5), (e: unknown) => e instanceof ProviderError && e.kind === 'auth'))
  assert.equal(dump(raw), '[]')
})

test('a store that cannot be written never changes what the model call returns', async () => {
  const { raw, db } = store()
  raw.close()
  await scoped({ owner: 'trial', db }, async () => {
    const out = await anthropicProvider.completeDetailed!(SECRET, 'hello', answer(200, OK_BODY), 5)
    assert.equal(out.text, 'yes')
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(401, {}), 5), (e: unknown) => e instanceof ProviderError && e.kind === 'auth')
  })
})

test('an error body that never finishes does not hold the call: the status alone is used after a short wait', async () => {
  const { db } = store()
  const never = (async () => new Response(new ReadableStream({ start() { /* never closes */ } }), { status: 400 })) as unknown as typeof fetch
  const t0 = Date.now()
  await scoped({ owner: 'trial', db, bodyWaitMs: 50 }, async () => {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', never, 5))
  })
  assert.ok(Date.now() - t0 < 2000)
  assert.equal((await readModelCredential(db)).trial, null)   // a bare 400 says nothing about the key
})

test('noteModelAnswer reads at most a bounded part of an error body', async () => {
  const { db } = store()
  const big = JSON.stringify({ error: { type: 'invalid_request_error', message: 'x'.repeat(200_000) + ' credit balance is too low' } })
  await withModelKeyOwner({ owner: 'trial', db }, () => noteModelAnswer(new Response(big, { status: 400 })))
  assert.equal((await readModelCredential(db)).trial, null)
})

// The search call (lib/llm/claude-web-search.ts) is the other place the app sends a model request.
test('a real search call: a rejected key and an out-of-credit answer are recorded; what the caller gets is unchanged', async () => {
  const hold = (log: string[]) => ({ settle: async () => { log.push('settle') }, uncertain: () => { log.push('uncertain') }, rejected: async (status: number) => { log.push(`rejected:${status}`) } })
  for (const [res, code, mark, cls] of [
    [() => new Response(null, { status: 401 }), 'key_rejected', 'rejected:401', 'key_rejected'],
    [() => new Response(JSON.stringify(CREDIT_BODY), { status: 400 }), 'request_uncertain', 'uncertain', 'out_of_credit'],
  ] as const) {
    const { raw, db } = store()
    const log: string[] = []
    let n = 0
    const f = (async () => (++n === 1 ? Response.json({ input_tokens: 1500 }) : res())) as unknown as typeof fetch
    await withModelKeyOwner({ owner: 'trial', db }, () => assert.rejects(runClaudeWebSearch(SECRET, 'Fixture request about roofing services in an arbitrary place', () => hold(log), f), (e: unknown) => (e as { code?: string }).code === code))
    assert.deepEqual(log, [mark])
    const s = await readModelCredential(db)
    assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class], [1, cls])
    assert.ok(!/sk-ant|FIXTURE|credit balance|acme|req_private/i.test(dump(raw)), dump(raw))
  }
})

// The discovery lane (lib/discover) sends through a vendor client whose transport is retryingProviderFetch: the place its answers are seen.
test("the discovery lane's transport: a refusal is recorded and the client still gets the whole answer; a success clears it", async () => {
  const { raw, db } = store()
  const MESSAGES = 'https://provider.example/v1/messages'
  await withModelKeyOwner({ owner: 'trial', db }, async () => {
    const res = await retryingProviderFetch(answer(400, CREDIT_BODY))(MESSAGES, { method: 'POST', body: '{}' })
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), CREDIT_BODY)   // the body is still the caller's to read
    assert.deepEqual([(await readModelCredential(db)).trial?.refused_in_a_row, (await readModelCredential(db)).trial?.class], [1, 'out_of_credit'])
    assert.ok(!/sk-ant|FIXTURE|credit balance|acme|req_private/i.test(dump(raw)), dump(raw))
    // a token count costs nothing and may be answered for an account that cannot pay: its success proves nothing...
    const counted = await retryingProviderFetch(answer(200, { input_tokens: 5 }))(`${MESSAGES}/count_tokens`, { method: 'POST', body: '{}' })
    assert.deepEqual(await counted.json(), { input_tokens: 5 })
    assert.equal((await readModelCredential(db)).trial?.refused_in_a_row, 1)
    // ...but its refusal of the key is a refusal
    await retryingProviderFetch(answer(401, {}))(`${MESSAGES}/count_tokens`, { method: 'POST', body: '{}' })
    assert.deepEqual([(await readModelCredential(db)).trial?.refused_in_a_row, (await readModelCredential(db)).trial?.class], [2, 'key_rejected'])
    const ok = await retryingProviderFetch(answer(200, OK_BODY))(MESSAGES, { method: 'POST', body: '{}' })
    assert.deepEqual(await ok.json(), OK_BODY)
    assert.equal((await readModelCredential(db)).trial?.refused_in_a_row, 0)
  })
})

test('the token count before a completion: a rejected key is recorded, a count that works clears nothing', async () => {
  const { db } = store()
  await recordModelOutcome(db, 'trial', 'out_of_credit', 1000)
  await withModelKeyOwner({ owner: 'trial', db }, async () => {
    assert.equal(await anthropicCountTokens(SECRET, 'claude-sonnet-4-5', 'hello', answer(200, { input_tokens: 7 })), 7)
    assert.equal((await readModelCredential(db)).trial?.refused_in_a_row, 1)
    await assert.rejects(anthropicCountTokens(SECRET, 'claude-sonnet-4-5', 'hello', answer(401, {})), /count_failed/)
    assert.deepEqual([(await readModelCredential(db)).trial?.refused_in_a_row, (await readModelCredential(db)).trial?.class], [2, 'key_rejected'])
  })
})

test("trial and platform are the same operator key: a success with either ends the other's run of refusals; the customer's stands", async () => {
  const { db } = store()
  await recordModelOutcome(db, 'platform', 'key_rejected', 1000)
  await recordModelOutcome(db, 'customer', 'key_rejected', 1000)
  await recordModelOutcome(db, 'trial', 'ok', 1001)
  const s = await readModelCredential(db)
  assert.deepEqual([s.platform?.refused_in_a_row, s.trial?.refused_in_a_row, s.customer?.refused_in_a_row], [0, 0, 1])
})

test('a healthy run of calls does not write to the store on every call; a refusal in between is still cleared by the next success', async () => {
  const { db } = store()
  let writes = 0
  const counting: Db = { ...db, run: (sql, params) => { writes++; return db.run(sql, params) }, tx: body => { writes++; return db.tx(body) } }
  await scoped({ owner: 'trial', db: counting }, async () => {
    for (let i = 0; i < 5; i++) await anthropicProvider.completeDetailed!(SECRET, 'hello', answer(200, OK_BODY), 5)
    assert.equal(writes, 2)   // the first success only: one statement per name of the operator's key
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(401, {}), 5))
    assert.equal((await readModelCredential(db)).trial?.refused_in_a_row, 1)
    await anthropicProvider.completeDetailed!(SECRET, 'hello', answer(200, OK_BODY), 5)
    assert.equal((await readModelCredential(db)).trial?.refused_in_a_row, 0)
  })
})

test('a store that does not answer never holds a model call: the record is given up after a short wait', async () => {
  const { db } = store()
  const stuck: Db = { ...db, run: () => new Promise(() => { /* never */ }), tx: () => new Promise(() => { /* never */ }) }
  const t0 = Date.now()
  await scoped({ owner: 'platform', db: stuck, storeWaitMs: 60 }, async () => {
    assert.equal((await anthropicProvider.completeDetailed!(SECRET, 'hello', answer(200, OK_BODY), 5)).text, 'yes')
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', answer(401, {}), 5), (e: unknown) => e instanceof ProviderError && e.kind === 'auth')
  })
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`)
})
