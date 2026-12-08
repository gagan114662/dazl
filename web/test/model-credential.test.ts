// GetFoolish/dazl-qa#31, #32: what the model provider answered the app's real calls is recorded where the deep health
// check can read it (lib/ops/model-credential.ts). A refusal of the key or an out-of-credit answer is counted per key
// owner; a success clears the run. Only a class is kept: never the key, any part of it, or the provider's words.
// The record is never on the model call's path: it is tallied in memory and written by a timer (flushModelOutcomes).
// Includes the reviewer's hostile cases on PR #2193.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb, type Db } from '../lib/db/client.ts'
import { anthropicProvider, ProviderError } from '../lib/llm/provider.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'
import { runClaudeWebSearch } from '../lib/llm/claude-web-search.ts'
import { retryingProviderFetch } from '../lib/llm/provider-retry.ts'
import { anthropicCountTokens } from '../lib/llm/spend-guard.ts'
import { listenForProviderOutcomes } from '../lib/llm/provider-outcome.ts'
import { makeDeepHealth } from '../lib/ops/health-deep.ts'
import { setErrorSinks } from '../lib/ops/errors.ts'
import { credentialOutcome, flushModelOutcomes, noteModelOutcome, readModelCredential, recordModelOutcome, refusalSentence, resetModelOutcomeMemory, withModelKeyOwner, type ModelKeyScope } from '../lib/ops/model-credential.ts'

// what this process has tallied and not yet written is per test
beforeEach(() => resetModelOutcomeMemory())

const NOW = 1_900_000_000
const SECRET = 'sk-ant-api03-FIXTUREsecretFIXTUREsecretFIXTURE'
const err = (status: number, type: string, message: string) => new Response(JSON.stringify({ type: 'error', error: { type, message }, request_id: 'req_private_011' }), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_private_011' } })
const CREDIT = () => err(400, 'invalid_request_error', `Your credit balance is too low to access the Anthropic API. Key ${SECRET} org acme-private-org`)
const REJECTED = () => err(401, 'authentication_error', `invalid x-api-key ${SECRET}`)
const OK_BODY = { content: [{ type: 'text', text: 'yes' }], model: 'claude-sonnet-4-5', usage: { input_tokens: 3, output_tokens: 1 } }
const OK = () => new Response(JSON.stringify(OK_BODY), { status: 200 })
const store = () => { const raw = new Database(':memory:'); migrateAllSqlite(raw); return { raw, db: sqliteDb(raw) } }
const fetchOf = (res: () => Response) => (async () => res()) as unknown as typeof fetch
// the transport itself is under test, outside any scan or account (lib/scan/spend-cap.ts)
const scoped = <T>(s: ModelKeyScope, f: () => Promise<T>) => withModelKeyOwner(s, () => runWithoutAccountSpend('test', f))
const dump = (raw: Database.Database) => JSON.stringify(raw.prepare("SELECT k, v FROM work_queue_meta WHERE k LIKE 'model:%' ORDER BY k").all())
const LEAKS = /sk-ant|FIXTURE|Your credit balance|to access|acme|req_private|authentication_error|invalid_request/i
// what is written once the timer has run
const written = async (db: Db) => { await flushModelOutcomes(); return readModelCredential(db) }
const health = (raw: Database.Database) => makeDeepHealth({ db: async () => sqliteDb(raw), env: () => ({ DAZL_TRIAL_ANTHROPIC_KEY: SECRET }), now: () => NOW, fetchImpl: (async () => { throw new Error('no network') }) as unknown as typeof fetch })()

test('what an outcome means for the credential: an invalid key, a refused permission and an empty account are refusals; the rest say nothing', () => {
  const o = (status: number, c: Parameters<typeof credentialOutcome>[0]['class']) => credentialOutcome({ status, errorType: null, class: c })
  assert.deepEqual([o(200, 'ok'), o(401, 'key_rejected'), o(403, 'key_rejected'), o(400, 'out_of_credit'), o(429, 'out_of_credit')], ['ok', 'key_rejected', 'permission_denied', 'out_of_credit', 'out_of_credit'])
  assert.deepEqual([o(400, 'request_rejected'), o(429, 'rate_limited'), o(529, 'overloaded'), o(500, 'uncertain'), o(403, 'uncertain'), o(0, 'uncertain')], [null, null, null, null, null, null])
})

test('recorded: refusals count up per owner, a success clears, and only numbers are stored', async () => {
  const { raw, db } = store()
  assert.deepEqual(await readModelCredential(db), { trial: null, platform: null, customer: null })
  await recordModelOutcome(db, 'trial', 'out_of_credit', 1000)
  await recordModelOutcome(db, 'trial', 'out_of_credit', 1001)
  await recordModelOutcome(db, 'trial', 'key_rejected', 1002)
  await recordModelOutcome(db, 'customer', 'key_rejected', 1003)
  let s = await readModelCredential(db)
  assert.deepEqual(s.trial, { refused_in_a_row: 3, refused_total: 3, class: 'key_rejected', refused_at: 1002, ok_at: null })
  assert.deepEqual(s.customer, { refused_in_a_row: 1, refused_total: 1, class: 'key_rejected', refused_at: 1003, ok_at: null })
  assert.equal(s.platform, null)
  await recordModelOutcome(db, 'trial', 'ok', 1010)
  s = await readModelCredential(db)
  assert.deepEqual(s.trial, { refused_in_a_row: 0, refused_total: 3, class: null, refused_at: 1002, ok_at: 1010 })
  assert.equal(s.customer?.refused_in_a_row, 1)
  for (const row of raw.prepare("SELECT k, v FROM work_queue_meta WHERE k LIKE 'model:%'").all() as { k: string; v: unknown }[]) {
    assert.match(row.k, /^model:(trial|platform|customer):(streak|class|refused_at|refused_total|ok_at)$/)
    assert.equal(typeof row.v, 'number')
  }
})

test("trial and platform are the same operator key: a success with either ends the other's run of refusals; the customer's stands", async () => {
  const { db } = store()
  await recordModelOutcome(db, 'platform', 'key_rejected', 1000)
  await recordModelOutcome(db, 'customer', 'key_rejected', 1000)
  await recordModelOutcome(db, 'trial', 'ok', 1001)
  const s = await readModelCredential(db)
  assert.deepEqual([s.platform?.refused_in_a_row, s.trial?.refused_in_a_row, s.customer?.refused_in_a_row], [0, 0, 1])
})

test('sentence: the owner, the count and fixed words for the class', () => {
  assert.equal(refusalSentence('trial', 3, 'out_of_credit'), 'the model provider refused the last 3 calls with the trial key: credit balance too low')
  assert.equal(refusalSentence('platform', 1, 'key_rejected'), 'the model provider refused the last call with the platform key: key rejected')
})

test('a real completion: an out-of-credit answer is recorded for the key owner in scope; the error the caller gets is unchanged', async () => {
  const { raw, db } = store()
  await scoped({ owner: 'trial', db }, async () => {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(CREDIT), 5), (e: unknown) => e instanceof ProviderError && e.message === 'provider_400' && e.charge === 'rejected' && e.status === 400)
  })
  // not written by the call itself: the tally is in memory until the timer runs
  assert.equal(dump(raw), '[]')
  const s = await written(db)
  assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class], [1, 'out_of_credit'])
  // nothing of the key, the provider's message, its request id or the account is stored
  assert.doesNotMatch(dump(raw), LEAKS)
})

test('a real completion: a rejected key (401) is recorded; a later success clears it', async () => {
  const { db } = store()
  await scoped({ owner: 'trial', db }, async () => {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(REJECTED), 5), (e: unknown) => e instanceof ProviderError && e.kind === 'auth')
    const s = await written(db)
    assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class], [1, 'key_rejected'])
    await anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(OK), 5)
  })
  assert.equal((await written(db)).trial?.refused_in_a_row, 0)
})

test('one tally per flush: a refusal then a success in the same moment leaves no run of refusals; a success then a refusal leaves one', async () => {
  const { db } = store()
  await recordModelOutcome(db, 'trial', 'key_rejected', 900)
  await scoped({ owner: 'trial', db, now: () => 1000 }, async () => {
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(REJECTED), 5))
    await anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(OK), 5)
  })
  let s = await written(db)
  assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.refused_total, s.trial?.ok_at], [0, 2, 1000])
  await scoped({ owner: 'trial', db, now: () => 1001 }, async () => {
    await anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(OK), 5)
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(CREDIT), 5))
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(CREDIT), 5))
  })
  s = await written(db)
  assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.refused_total, s.trial?.class, s.trial?.refused_at], [2, 4, 'out_of_credit', 1001])
})

test("a customer's own key refused is counted under 'customer', never under the app's keys", async () => {
  const { db } = store()
  await scoped({ owner: 'customer', db }, async () => { await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(REJECTED), 5)) })
  const s = await written(db)
  assert.equal(s.customer?.refused_in_a_row, 1)
  assert.equal(s.trial, null)
})

// The reviewer's table: which answers on the trial key turn the real deep health check red.
test('through the real transport and the real health check: only an invalid key and an account that cannot pay are red', async () => {
  const restore = setErrorSinks([])
  try {
    for (const [name, res, red] of [
      ['400 credit', CREDIT, true],
      ['400 spend limit', () => err(400, 'invalid_request_error', 'You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.'), true],
      ['401 invalid key', REJECTED, true],
      ['400 malformed', () => err(400, 'invalid_request_error', 'max_tokens: must be positive'), false],
      ['400 malformed, echoing the words', () => err(400, 'invalid_request_error', 'prompt mentions credit balance of the buyer'), false],
      ['404 model', () => err(404, 'not_found_error', 'model: x'), false],
      ['429', () => err(429, 'rate_limit_error', 'rate limit'), false],
      ['529', () => err(529, 'overloaded_error', 'Overloaded'), false],
      ['500', () => err(500, 'api_error', 'x'), false],
      ['403 permission, once', () => err(403, 'permission_error', 'not permitted to use this model'), false],
      ['403 from a proxy, no provider error', () => new Response('<html>Forbidden</html>', { status: 403 }), false],
      ['401 with no body', () => new Response('', { status: 401 }), false],
      ['a dropped connection', () => { throw new TypeError('socket hang up') }, false],
    ] as [string, () => Response, boolean][]) {
      resetModelOutcomeMemory()
      const { raw, db } = store()
      await scoped({ owner: 'trial', db, now: () => NOW }, () => assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(res), 5)))
      await flushModelOutcomes()
      const h = await health(raw)
      assert.equal(h.ok, !red, `${name}: ${JSON.stringify(h.checks.provider_credential)}`)
      assert.doesNotMatch(JSON.stringify(h) + dump(raw), LEAKS, name)
    }
  } finally { restore() }
})

test('no owner in scope: nothing is recorded and the call is untouched', async () => {
  const { raw } = store()
  await runWithoutAccountSpend('test', () => assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(REJECTED), 5), (e: unknown) => e instanceof ProviderError && e.kind === 'auth'))
  noteModelOutcome({ status: 400, errorType: 'invalid_request_error', class: 'out_of_credit' })
  await flushModelOutcomes()
  assert.equal(dump(raw), '[]')
})

test('a store that cannot be written, or never answers, changes nothing about the model call and never throws', async () => {
  const restore = setErrorSinks([])
  try {
    const { raw, db } = store()
    raw.close()
    const stuck: Db = { ...db, tx: () => new Promise(() => { /* never */ }) }
    for (const s of [db, stuck, raw]) {
      const t0 = Date.now()
      await scoped({ owner: 'trial', db: s }, async () => {
        assert.equal((await anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(OK), 5)).text, 'yes')
        await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(REJECTED), 5), (e: unknown) => e instanceof ProviderError && e.kind === 'auth')
      })
      assert.ok(Date.now() - t0 < 500, `the calls took ${Date.now() - t0} ms`)
    }
    await flushModelOutcomes()   // gives up on each: no throw
  } finally { restore() }
})

// The reviewer's case: a locked SQLite file held a model call (and the whole event loop) for 5.2 s.
test('a locked SQLite file: neither the model call nor the write waits for the lock; the record is kept and written once the lock is gone', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dazl-model-credential-'))
  const a = new Database(path.join(dir, 'app.db')); migrateAllSqlite(a)
  const b = new Database(path.join(dir, 'app.db'))
  t.after(() => { for (const h of [a, b]) { try { h.close() } catch { /* closed */ } } rmSync(dir, { recursive: true, force: true }) })
  const waitBefore = a.pragma('busy_timeout', { simple: true })
  b.exec('BEGIN IMMEDIATE')
  const t0 = Date.now()
  await scoped({ owner: 'trial', db: a, now: () => NOW }, () => assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(REJECTED), 5), (e: unknown) => e instanceof ProviderError && e.kind === 'auth'))
  const callMs = Date.now() - t0
  const t1 = Date.now()
  await flushModelOutcomes()
  const flushMs = Date.now() - t1
  b.exec('ROLLBACK')
  assert.ok(callMs < 300 && flushMs < 300, `the call took ${callMs} ms and the write ${flushMs} ms while the file was locked`)
  // the handle's own lock wait is as it was for everyone else
  assert.equal(a.pragma('busy_timeout', { simple: true }), waitBefore)
  assert.equal((await readModelCredential(sqliteDb(a))).trial, null)
  await flushModelOutcomes()
  assert.deepEqual([(await readModelCredential(sqliteDb(a))).trial?.refused_in_a_row, (await readModelCredential(sqliteDb(a))).trial?.class], [1, 'key_rejected'])
})

test('a healthy run of calls is one write, then none for a while; a refusal in between is written and the next success clears it', async () => {
  const { db } = store()
  let writes = 0
  const counting: Db = { ...db, run: (sql, params) => { writes++; return db.run(sql, params) }, tx: body => { writes++; return db.tx(body) } }
  await scoped({ owner: 'trial', db: counting }, async () => {
    for (let i = 0; i < 5; i++) await anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(OK), 5)
    await flushModelOutcomes()
    assert.equal(writes, 1)
    for (let i = 0; i < 5; i++) await anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(OK), 5)
    await flushModelOutcomes()
    assert.equal(writes, 1)
    await assert.rejects(anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(REJECTED), 5))
    await flushModelOutcomes()
    assert.deepEqual([writes, (await readModelCredential(db)).trial?.refused_in_a_row], [2, 1])
    await anthropicProvider.completeDetailed!(SECRET, 'hello', fetchOf(OK), 5)
    await flushModelOutcomes()
    assert.deepEqual([writes, (await readModelCredential(db)).trial?.refused_in_a_row], [3, 0])
  })
})

// The search call (lib/llm/claude-web-search.ts) is the other place the app sends a model request itself.
test('a real search call: a rejected key and an out-of-credit answer are recorded; what the caller gets is unchanged', async () => {
  const hold = (log: string[]) => ({ settle: async () => { log.push('settle') }, uncertain: () => { log.push('uncertain') }, rejected: async (status: number) => { log.push(`rejected:${status}`) } })
  for (const [res, code, mark, cls] of [
    [REJECTED, 'key_rejected', 'rejected:401', 'key_rejected'],
    // GetFoolish/dazl-qa#48: an out-of-credit answer ran nothing, so the search ends as a refusal and its reservation is given back
    [CREDIT, 'provider_refused', 'rejected:400', 'out_of_credit'],
  ] as const) {
    resetModelOutcomeMemory()
    const { raw, db } = store()
    const log: string[] = []
    let n = 0
    const f = (async () => (++n === 1 ? Response.json({ input_tokens: 1500 }) : res())) as unknown as typeof fetch
    await withModelKeyOwner({ owner: 'trial', db }, () => assert.rejects(runClaudeWebSearch(SECRET, 'Fixture request about roofing services in an arbitrary place', () => hold(log), f), (e: unknown) => (e as { code?: string }).code === code))
    assert.deepEqual(log, [mark])
    const s = await written(db)
    assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class], [1, cls])
    assert.doesNotMatch(dump(raw), LEAKS)
  }
})

// The discovery lane (lib/discover) sends through a vendor client whose transport is retryingProviderFetch: the place its answers are seen.
test("the discovery lane's transport: a refusal is recorded and the client still gets the whole answer; a success clears it", async () => {
  const { raw, db } = store()
  const MESSAGES = 'https://provider.example/v1/messages'
  await withModelKeyOwner({ owner: 'trial', db }, async () => {
    const res = await retryingProviderFetch(fetchOf(CREDIT))(MESSAGES, { method: 'POST', body: '{}' })
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: { type: string } }).error.type, 'invalid_request_error')   // the body is still the client's to read
    let s = await written(db)
    assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class], [1, 'out_of_credit'])
    assert.doesNotMatch(dump(raw), LEAKS)
    // a token count costs nothing and may be answered for an account that cannot pay: its success proves nothing...
    const counted = await retryingProviderFetch(fetchOf(() => Response.json({ input_tokens: 5 })))(`${MESSAGES}/count_tokens`, { method: 'POST', body: '{}' })
    assert.deepEqual(await counted.json(), { input_tokens: 5 })
    assert.equal((await written(db)).trial?.refused_in_a_row, 1)
    // ...but its refusal of the key is a refusal
    await retryingProviderFetch(fetchOf(REJECTED))(`${MESSAGES}/count_tokens`, { method: 'POST', body: '{}' })
    s = await written(db)
    assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class], [2, 'key_rejected'])
    const ok = await retryingProviderFetch(fetchOf(OK))(MESSAGES, { method: 'POST', body: '{}' })
    assert.deepEqual(await ok.json(), OK_BODY)
    assert.equal((await written(db)).trial?.refused_in_a_row, 0)
  })
})

test('the token count before a completion: a rejected key is recorded, a count that works clears nothing', async () => {
  const { db } = store()
  await recordModelOutcome(db, 'trial', 'out_of_credit', 1000)
  await withModelKeyOwner({ owner: 'trial', db }, async () => {
    assert.equal(await anthropicCountTokens(SECRET, 'claude-sonnet-4-5', 'hello', fetchOf(() => Response.json({ input_tokens: 7 }))), 7)
    assert.equal((await written(db)).trial?.refused_in_a_row, 1)
    await assert.rejects(anthropicCountTokens(SECRET, 'claude-sonnet-4-5', 'hello', fetchOf(REJECTED)), /count_failed/)
    const s = await written(db)
    assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class], [2, 'key_rejected'])
  })
})

// Second review of PR #2193: two app processes share one store. Each keeps its own memory of what it last wrote.
// A second copy of the module (its own tally, its own "last success written") stands for the second process.
const otherProcess = async (tag: string) => {
  const m = (await import(`../lib/ops/model-credential.ts?process=${tag}`)) as typeof import('../lib/ops/model-credential.ts')
  // loading the copy made it the listener for browser-safe reports (lib/llm/provider-outcome.ts): give that back to this process
  listenForProviderOutcomes(noteModelOutcome)
  return m
}
const fileStore = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'model-cred-2p-'))
  const open = () => { const h = new Database(path.join(dir, 'app.db')); h.pragma('journal_mode = WAL'); return h }
  const a = open(); migrateAllSqlite(a)
  return { dir, a, b: open() }
}

test('two processes: a success in one clears the refusal the other wrote, even moments after its own last success was written', async () => {
  const B = await otherProcess('b1')
  const { dir, a, b } = fileStore()
  try {
    let t = NOW
    const inA = async (o: Parameters<typeof noteModelOutcome>[0]) => { withModelKeyOwner({ owner: 'trial', db: a, now: () => t }, () => noteModelOutcome(o)); await flushModelOutcomes() }
    const inB = async (o: Parameters<typeof noteModelOutcome>[0]) => { B.withModelKeyOwner({ owner: 'trial', db: b, now: () => t }, () => B.noteModelOutcome(o)); await B.flushModelOutcomes() }
    await inB({ status: 200, errorType: null, class: 'ok' })
    t += 1
    await inA({ status: 401, errorType: 'authentication_error', class: 'key_rejected' })
    assert.equal((await health(a)).ok, false, 'red after the refusal')
    t += 1
    // B wrote a success two seconds ago; its next success must still be written, because the store now says "refused"
    await inB({ status: 200, errorType: null, class: 'ok' })
    const s = await readModelCredential(sqliteDb(a))
    assert.deepEqual([s.trial?.refused_in_a_row, s.platform?.refused_in_a_row], [0, 0])
    assert.equal((await health(a)).ok, true, 'the most recent call succeeded: not red')
    // and with nothing refused in the store, B's further successes are still not written every time
    const before = dump(a)
    t += 1
    await inB({ status: 200, errorType: null, class: 'ok' })
    assert.equal(dump(a), before)
  } finally { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('two processes: an older success written late does not clear a newer refusal', async () => {
  const B = await otherProcess('b2')
  const { dir, a, b } = fileStore()
  try {
    // A: a success at NOW, not yet written. B: an out-of-credit answer three seconds later, written first.
    withModelKeyOwner({ owner: 'trial', db: a, now: () => NOW }, () => noteModelOutcome({ status: 200, errorType: null, class: 'ok' }))
    B.withModelKeyOwner({ owner: 'trial', db: b, now: () => NOW + 3 }, () => B.noteModelOutcome({ status: 400, errorType: 'invalid_request_error', class: 'out_of_credit' }))
    await B.flushModelOutcomes()
    await flushModelOutcomes()
    const s = await readModelCredential(sqliteDb(a))
    assert.deepEqual([s.trial?.refused_in_a_row, s.trial?.class, s.trial?.ok_at], [1, 'out_of_credit', NOW])
    assert.equal((await health(a)).ok, false)
    // a success after the refusal does clear it
    withModelKeyOwner({ owner: 'trial', db: a, now: () => NOW + 4 }, () => noteModelOutcome({ status: 200, errorType: null, class: 'ok' }))
    await flushModelOutcomes()
    assert.equal((await readModelCredential(sqliteDb(a))).trial?.refused_in_a_row, 0)
  } finally { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }) }
})
