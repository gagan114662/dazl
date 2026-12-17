// /api/health/deep (lib/ops/health-deep.ts): 200 only when the store can be written, no scan is stuck in 'running'
// past the reaper's limit, and a model-provider credential is present. 503 names the failing check, never why.
// /api/health itself must stay exactly as it was: the production deploy reads it (ops/prod/deploy-prod.sh).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb, type Db } from '../lib/db/client.ts'
import { setErrorSinks, type ErrorRecord } from '../lib/ops/errors.ts'
import { STALE_RUNNING_S } from '../lib/scan/store.ts'
import { DEEP_CACHE_MS, REFUSAL_FRESH_S, deepHealthResponse, makeDeepHealth, resetDeepHealthReport } from '../lib/ops/health-deep.ts'
import { recordModelOutcome } from '../lib/ops/model-credential.ts'
import { MODEL_PROBE_EVERY_S, type ModelProbeAdapter } from '../lib/ops/model-probe.ts'

const NOW = 1_900_000_000
const SECRET = 'sk-ant-api03-FIXTUREsecretFIXTUREsecretFIXTURE'
const store = () => { const db = new Database(':memory:'); migrateAllSqlite(db); return db }
const running = (db: Database.Database, id: string, claimedAt: number) => {
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, created_at) VALUES (?, 'tenant-private-name', 'Acme Roofing Private', 'industry', 'place', 'find roofers who email jane@customer.example', ?)").run(id, NOW - 9999)
  db.prepare("UPDATE scan_jobs SET status = 'running', claimed_at = ? WHERE id = ?").run(claimedAt, id)
}
// a probe with its own clock: `ms` moves the cache clock, `now` is the store's time in seconds
function probe(db: Database.Database, o: { env?: Record<string, string | undefined>; wrap?: (d: Db) => Db; fetchImpl?: typeof fetch; probeTimeoutMs?: number; adapters?: Record<string, ModelProbeAdapter> } = {}) {
  const t = { ms: 0 }
  const base = sqliteDb(db)
  const check = makeDeepHealth({ db: async () => (o.wrap ? o.wrap(base) : base), env: () => o.env ?? { DAZL_TRIAL_ANTHROPIC_KEY: SECRET }, now: () => NOW, cacheClock: () => t.ms,
    // no test reaches the network: a probe that is switched on without its own fetch fails the test
    fetchImpl: o.fetchImpl ?? (async () => { throw new Error('the provider must not be called') }) as unknown as typeof fetch, ...(o.probeTimeoutMs ? { probeTimeoutMs: o.probeTimeoutMs } : {}), ...(o.adapters ? { adapters: o.adapters } : {}) })
  return { check, t }
}
const quiet = () => { const seen: ErrorRecord[] = []; resetDeepHealthReport(); const restore = setErrorSinks([r => { seen.push(r) }]); return { seen, restore } }

test('healthy: the store is written and read back, nothing is stuck, a credential is present: ok', async () => {
  const q = quiet()
  try {
    const db = store()
    running(db, 'a'.repeat(24), NOW - 30)   // a live scan, renewed 30 s ago
    const h = await probe(db).check()
    assert.equal(h.ok, true, JSON.stringify(h))
    assert.deepEqual(h.failing, [])
    assert.deepEqual(Object.keys(h.checks).sort(), ['db_write', 'provider_credential', 'scan_progress'])
    assert.equal(h.checks.db_write.ok, true)
    assert.deepEqual([h.checks.scan_progress.ok, h.checks.scan_progress.stuck, h.checks.scan_progress.limit_s], [true, 0, STALE_RUNNING_S])
    assert.equal(h.checks.provider_credential.ok, true)
    // presence only: the body says so in plain words
    assert.match(h.checks.provider_credential.note, /not checked with the provider/)
    // one fixed row, overwritten on every probe: the table does not grow
    assert.equal((db.prepare("SELECT count(*) AS c FROM work_queue_meta WHERE k = 'health:deep'").get() as { c: number }).c, 1)
    assert.equal(q.seen.length, 0)
  } finally { q.restore() }
})

test('nothing running: the progress check passes', async () => {
  const q = quiet()
  try { const h = await probe(store()).check(); assert.deepEqual([h.ok, h.checks.scan_progress.ok, h.checks.scan_progress.stuck], [true, true, 0]) } finally { q.restore() }
})

test('database not writable: 503 names db_write, with the error kind only', async () => {
  const q = quiet()
  try {
    const refuse = (d: Db): Db => ({ ...d, run: async () => { throw new Error('SQLITE_READONLY: attempt to write a readonly database at /var/lib/dazl/prod.db for jane@customer.example') }, tx: async () => { throw new Error('SQLITE_READONLY: attempt to write a readonly database at /var/lib/dazl/prod.db') } })
    const res = await deepHealthResponse(probe(store(), { wrap: refuse }).check)
    assert.equal(res.status, 503)
    const text = await res.text(), body = JSON.parse(text)
    assert.equal(body.ok, false)
    assert.deepEqual(body.failing, ['db_write'])
    assert.deepEqual([body.checks.db_write.ok, body.checks.db_write.reason], [false, 'error'])
    assert.ok(!/READONLY|prod\.db|customer\.example|readonly/i.test(text), text)
    // the cause goes to the error reporter, not the body
    assert.ok(q.seen.some(r => r.where === 'health-deep:db_write'), JSON.stringify(q.seen))
  } finally { q.restore() }
})

test('a write that reads back a different value fails db_write', async () => {
  const q = quiet()
  try {
    const stale = (d: Db): Db => ({ ...d, tx: async () => 1 as never })
    const h = await probe(store(), { wrap: stale }).check()
    assert.deepEqual([h.ok, h.failing, h.checks.db_write.ok], [false, ['db_write'], false])
  } finally { q.restore() }
})

test('a running scan with no renewal for longer than the reaper limit: 503 names scan_progress', async () => {
  const q = quiet()
  try {
    const db = store()
    running(db, 'b'.repeat(24), NOW - STALE_RUNNING_S - 1)   // what the reaper would reap
    running(db, 'c'.repeat(24), NOW - STALE_RUNNING_S)       // at the limit: not past it
    const res = await deepHealthResponse(probe(db).check)
    assert.equal(res.status, 503)
    const text = await res.text(), body = JSON.parse(text)
    assert.deepEqual(body.failing, ['scan_progress'])
    assert.deepEqual([body.checks.scan_progress.ok, body.checks.scan_progress.reason, body.checks.scan_progress.stuck], [false, 'stuck', 1])
    // counts only: no job id, tenant, company or request text
    assert.ok(!/bbbbbbbb|tenant-private|Acme|roofers|jane@/.test(text), text)
    assert.equal(q.seen.filter(r => r.where === 'health-deep:failing').length, 1)
  } finally { q.restore() }
})

test('no credential: 503 names provider_credential; a saved workspace key counts as present', async () => {
  const q = quiet()
  try {
    const db = store()
    const res = await deepHealthResponse(probe(db, { env: { DAZL_TRIAL_ANTHROPIC_KEY: '  ' } }).check)
    const body = await res.json()
    assert.equal(res.status, 503)
    assert.deepEqual(body.failing, ['provider_credential'])
    assert.deepEqual([body.checks.provider_credential.ok, body.checks.provider_credential.reason], [false, 'missing'])
    db.prepare("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at) VALUES ('tenant-private-9', 'anthropic', 'ciphertext-private', '9f3k', ?)").run(NOW)
    const again = await deepHealthResponse(probe(db, { env: {} }).check)
    const text = await again.text()
    assert.equal(again.status, 200, text)
    assert.ok(!/ciphertext-private|9f3k|tenant-private/.test(text), text)
  } finally { q.restore() }
})

test('recovery: after the cache window the next probe reads the store again and answers ok', async () => {
  const q = quiet()
  try {
    const db = store()
    running(db, 'd'.repeat(24), NOW - STALE_RUNNING_S - 60)
    const p = probe(db)
    assert.equal((await p.check()).ok, false)
    db.prepare("UPDATE scan_jobs SET status = 'failed', error = 'timeout', claimed_at = NULL").run()   // the reaper ended it
    // inside the window the stored answer is served: the store is not read again
    p.t.ms = DEEP_CACHE_MS - 1
    assert.equal((await p.check()).ok, false)
    p.t.ms = DEEP_CACHE_MS + 1
    const h = await p.check()
    assert.deepEqual([h.ok, h.failing], [true, []])
  } finally { q.restore() }
})

test('cheap: answers inside the cache window and concurrent probes share one run of the checks', async () => {
  const q = quiet()
  try {
    let writes = 0
    const count = (d: Db): Db => ({ ...d, tx: (body, iso) => { writes++; return d.tx(body, iso) } })
    const p = probe(store(), { wrap: count })
    await Promise.all([p.check(), p.check(), p.check()])
    assert.equal(writes, 1)
    p.t.ms = 5000; await p.check()
    assert.equal(writes, 1)
    p.t.ms = DEEP_CACHE_MS + 1; await p.check()
    assert.equal(writes, 2)
  } finally { q.restore() }
})

test('no secret in the output: not the key, not its last characters, not an env value', async () => {
  const q = quiet()
  try {
    for (const env of [{ DAZL_TRIAL_ANTHROPIC_KEY: SECRET, DATABASE_URL: 'postgres://dazl:pw-private@db.internal:5432/dazl', DAZL_MASTER_KEY: 'master-private' }, {}]) {
      const res = await deepHealthResponse(probe(store(), { env }).check)
      const text = await res.text()
      assert.ok(!text.includes(SECRET) && !text.includes(SECRET.slice(-4)) && !/pw-private|db\.internal|master-private|postgres:\/\//.test(text), text)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      const body = JSON.parse(text)
      assert.deepEqual(Object.keys(body).sort(), ['age_s', 'checks', 'commit', 'db', 'failing', 'instance', 'ok'])
    }
  } finally { q.restore() }
})

// ---- GetFoolish/dazl-qa#31, #32: a key the provider refuses turns the check red ----
const CREDIT_BODY = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `Your credit balance is too low to access the API. key ${SECRET} org acme-private-org` }, request_id: 'req_private_011' })
const REJECTED = () => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${SECRET}` }, request_id: 'req_private_011' }), { status: 401 })
const LEAKS = /sk-ant|FIXTURE|acme-private|req_private|Your credit balance|x-api-key|api\.anthropic|invalid_request_error|authentication_error/

test('the model provider refused the last calls with the trial key: 503 with one plain sentence, until a call succeeds', async () => {
  const q = quiet()
  try {
    const db = store(), d = sqliteDb(db)
    for (let i = 0; i < 3; i++) await recordModelOutcome(d, 'trial', 'out_of_credit', NOW - 60 + i)
    const res = await deepHealthResponse(probe(db).check)
    const text = await res.text(), body = JSON.parse(text)
    assert.equal(res.status, 503, text)
    assert.deepEqual(body.failing, ['provider_credential'])
    const c = body.checks.provider_credential
    assert.deepEqual([c.ok, c.reason], [false, 'out_of_credit'])
    assert.equal(c.detail, 'the model provider refused the last 3 calls with the trial key: credit balance too low')
    assert.deepEqual(c.calls.trial, { refused_in_a_row: 3, refused_total: 3, class: 'out_of_credit', refused_at: NOW - 58 })
    assert.doesNotMatch(c.note, /presence only/)
    assert.equal(q.seen.filter(r => r.where === 'health-deep:failing').length, 1)
    // a call succeeds: green on the next read
    await recordModelOutcome(d, 'trial', 'ok', NOW)
    const again = await probe(db).check()
    assert.deepEqual([again.ok, again.failing, again.checks.provider_credential.detail], [true, [], undefined])
    assert.deepEqual(again.checks.provider_credential.calls?.trial, { refused_in_a_row: 0, refused_total: 3, class: null, refused_at: NOW - 58 })
  } finally { q.restore() }
})

test('a rejected key on the platform path is red too, said with its own words', async () => {
  const q = quiet()
  try {
    const db = store()
    await recordModelOutcome(sqliteDb(db), 'platform', 'key_rejected', NOW)
    const h = await probe(db).check()
    assert.deepEqual([h.ok, h.checks.provider_credential.ok, (h.checks.provider_credential as { reason?: string }).reason], [false, false, 'refused'])
    assert.equal(h.checks.provider_credential.detail, 'the model provider refused the last call with the platform key: key rejected')
  } finally { q.restore() }
})

test("a paying customer's own key refused is counted and is not red", async () => {
  const q = quiet()
  try {
    const db = store(), d = sqliteDb(db)
    await recordModelOutcome(d, 'customer', 'key_rejected', NOW - 5)
    await recordModelOutcome(d, 'customer', 'out_of_credit', NOW)
    const res = await deepHealthResponse(probe(db).check)
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.deepEqual(body.checks.provider_credential.calls.customer, { refused_in_a_row: 2, refused_total: 2, class: 'out_of_credit', refused_at: NOW })
    assert.equal(body.checks.provider_credential.detail, undefined)
    assert.equal(q.seen.length, 0)
  } finally { q.restore() }
})

test("refusals of the operator's key recorded before it was removed do not hold the check red once only workspace keys remain", async () => {
  const q = quiet()
  try {
    const db = store()
    await recordModelOutcome(sqliteDb(db), 'trial', 'key_rejected', NOW)
    db.prepare("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at) VALUES ('tenant-private-9', 'anthropic', 'ciphertext-private', '9f3k', ?)").run(NOW)
    assert.equal((await probe(db, { env: {} }).check()).ok, true)
  } finally { q.restore() }
})

// ---- reviewer's cases on PR #2193: an old refusal, one refused permission, a key the provider now accepts ----
test('a refusal older than 24 hours with nothing newer is not red: the note says when, and that it was not re-checked', async () => {
  const q = quiet()
  try {
    const db = store(), d = sqliteDb(db)
    await recordModelOutcome(d, 'trial', 'key_rejected', NOW - 3 * 86_400)
    const h = await probe(db).check()
    assert.deepEqual([h.ok, h.failing, h.checks.provider_credential.detail], [true, [], undefined])
    assert.equal(h.checks.provider_credential.note, `last refused at ${new Date((NOW - 3 * 86_400) * 1000).toISOString().slice(0, 16)}Z, not re-checked`)
    assert.equal(h.checks.provider_credential.calls?.trial?.refused_in_a_row, 1)   // still counted
    // just inside the day: red; at the day: not
    const edge = store()
    await recordModelOutcome(sqliteDb(edge), 'trial', 'out_of_credit', NOW - REFUSAL_FRESH_S + 1)
    assert.equal((await probe(edge).check()).ok, false)
    const over = store()
    await recordModelOutcome(sqliteDb(over), 'trial', 'out_of_credit', NOW - REFUSAL_FRESH_S)
    assert.equal((await probe(over).check()).ok, true)
    assert.equal(q.seen.filter(r => r.where === 'health-deep:failing').length, 1)
  } finally { q.restore() }
})

test('one refused permission is not red; two in a row are. An invalid key or an empty account is red at once', async () => {
  const q = quiet()
  try {
    const db = store(), d = sqliteDb(db)
    await recordModelOutcome(d, 'trial', 'permission_denied', NOW - 10)
    let h = await probe(db).check()
    assert.deepEqual([h.ok, h.checks.provider_credential.calls?.trial?.class], [true, 'permission_denied'])
    await recordModelOutcome(d, 'trial', 'permission_denied', NOW - 5)
    h = await probe(db).check()
    assert.deepEqual([h.ok, (h.checks.provider_credential as { reason?: string }).reason, h.checks.provider_credential.detail], [false, 'refused', 'the model provider refused the last 2 calls with the trial key: permission refused'])
    for (const cls of ['key_rejected', 'out_of_credit'] as const) {
      const one = store()
      await recordModelOutcome(sqliteDb(one), 'platform', cls, NOW)
      assert.equal((await probe(one).check()).ok, false, cls)
    }
  } finally { q.restore() }
})

test('the active check answering ok ends a rejected-key red from real calls; it does not end an out-of-credit one', async () => {
  const q = quiet()
  try {
    const accepted = () => new Response('{"data":[]}', { status: 200 })
    const db = store()
    await recordModelOutcome(sqliteDb(db), 'trial', 'key_rejected', NOW - 3600)
    assert.equal((await probe(db).check()).ok, false)                      // the check is off: red
    const h = await probe(db, { fetchImpl: counted(accepted).f, env: { DAZL_TRIAL_ANTHROPIC_KEY: SECRET, DAZL_HEALTH_MODEL_PROBE: 'anthropic' } }).check()
    assert.deepEqual([h.ok, h.checks.provider_credential.probe], [true, 'ok'])
    assert.match(h.checks.provider_credential.note, /^last refused at \d{4}-\d\d-\d\dT\d\d:\d\dZ; a no-cost check with the provider has been accepted since$/)
    const credit = store()
    await recordModelOutcome(sqliteDb(credit), 'trial', 'out_of_credit', NOW - 3600)
    const x = await probe(credit, { fetchImpl: counted(accepted).f, env: { DAZL_TRIAL_ANTHROPIC_KEY: SECRET, DAZL_HEALTH_MODEL_PROBE: 'anthropic' } }).check()
    assert.deepEqual([x.ok, x.checks.provider_credential.probe, (x.checks.provider_credential as { reason?: string }).reason], [false, 'ok', 'out_of_credit'])
  } finally { q.restore() }
})

const PROBE_ON = { DAZL_TRIAL_ANTHROPIC_KEY: SECRET, DAZL_HEALTH_MODEL_PROBE: 'anthropic' }
const counted = (answer: () => Response | Promise<Response>) => {
  const seen: { url: string; headers: Record<string, string>; method: string }[] = []
  const f = (async (url: string | URL, init?: RequestInit) => { seen.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), method: init?.method ?? 'GET' }); return answer() }) as unknown as typeof fetch
  return { f, seen }
}

test('the active check is off by default: the provider is never called', async () => {
  const q = quiet()
  try {
    const c = counted(REJECTED)
    const h = await probe(store(), { fetchImpl: c.f }).check()
    assert.deepEqual([h.ok, h.checks.provider_credential.probe, c.seen.length], [true, 'off', 0])
    for (const v of ['', 'off', '0', 'no', 'some-vendor-without-an-adapter']) {
      const x = await probe(store(), { fetchImpl: c.f, env: { DAZL_TRIAL_ANTHROPIC_KEY: SECRET, DAZL_HEALTH_MODEL_PROBE: v } }).check()
      assert.deepEqual([x.ok, x.checks.provider_credential.probe, c.seen.length], [true, 'off', 0], v)
    }
  } finally { q.restore() }
})

test('the active check, switched on: one no-cost request (list models), at most once per interval, accepted = green', async () => {
  const q = quiet()
  try {
    const c = counted(() => new Response(JSON.stringify({ data: [] }), { status: 200 }))
    const p = probe(store(), { fetchImpl: c.f, env: PROBE_ON })
    const h = await p.check()
    assert.deepEqual([h.ok, h.checks.provider_credential.probe], [true, 'ok'])
    assert.equal(c.seen.length, 1)
    // spends nothing: a GET to the models list, never a completion
    assert.deepEqual([c.seen[0]!.method, new URL(c.seen[0]!.url).pathname], ['GET', '/v1/models'])
    assert.doesNotMatch(h.checks.provider_credential.note, /presence only/)
    // the health cache expires many times inside the probe's own interval: still one request
    for (const ms of [DEEP_CACHE_MS + 1, 60_000, MODEL_PROBE_EVERY_S * 1000 - 1]) { p.t.ms = ms; await p.check() }
    assert.equal(c.seen.length, 1)
    p.t.ms = MODEL_PROBE_EVERY_S * 1000 + DEEP_CACHE_MS + 1; await p.check()
    assert.equal(c.seen.length, 2)
  } finally { q.restore() }
})

for (const [name, answer, reason, words] of [
  ['a rejected key', () => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${SECRET}` } }), { status: 401 }), 'refused', 'key rejected'],
  ['an account out of credit', () => new Response(CREDIT_BODY, { status: 400 }), 'out_of_credit', 'credit balance too low'],
] as const) {
  test(`the active check: ${name} turns the check red; an accepted key on a later check turns it green`, async () => {
    const q = quiet()
    try {
      let refuse = true
      const c = counted(() => refuse ? answer() : new Response('{}', { status: 200 }))
      const p = probe(store(), { fetchImpl: c.f, env: PROBE_ON })
      const res = await deepHealthResponse(p.check)
      const text = await res.text(), body = JSON.parse(text)
      assert.equal(res.status, 503, text)
      assert.deepEqual([body.failing, body.checks.provider_credential.reason, body.checks.provider_credential.probe], [['provider_credential'], reason, reason === 'refused' ? 'key_rejected' : reason])
      assert.equal(body.checks.provider_credential.detail, `the model provider refused a no-cost check of the app's key: ${words}`)
      assert.doesNotMatch(text, LEAKS)
      refuse = false
      p.t.ms = MODEL_PROBE_EVERY_S * 1000 + 1
      assert.equal((await p.check()).ok, true)
    } finally { q.restore() }
  })
}

test('the active check never hangs health: a provider that does not answer is cut off, and is not called red', async () => {
  const q = quiet()
  try {
    const c = counted(() => new Promise<Response>(() => { /* never answers */ }))
    const t0 = Date.now()
    const h = await probe(store(), { fetchImpl: c.f, env: PROBE_ON, probeTimeoutMs: 80 }).check()
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`)
    assert.deepEqual([h.ok, h.checks.provider_credential.ok, h.checks.provider_credential.probe], [true, true, 'inconclusive'])
    // a rate limit, a server fault and a dropped connection are not a refusal either
    // nor is a 401 or 403 that is not the provider's own (a proxy's page), or a permission the provider refuses on this request
    const permission = () => new Response(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'x' } }), { status: 403 })
    for (const a of [() => new Response('{}', { status: 429 }), () => new Response('upstream', { status: 502 }), () => { throw new TypeError('fetch failed') }, () => new Response('<html>Forbidden</html>', { status: 403 }), () => new Response('', { status: 401 }), permission]) {
      const x = await probe(store(), { fetchImpl: counted(a as () => Response).f, env: PROBE_ON }).check()
      assert.deepEqual([x.ok, x.checks.provider_credential.probe], [true, 'inconclusive'])
    }
  } finally { q.restore() }
})

test('the active check: after a refusal, an answer that says nothing (a timeout) does not turn the check green', async () => {
  const q = quiet()
  try {
    let mode: 'refuse' | 'silent' = 'refuse'
    const c = counted(() => mode === 'refuse' ? REJECTED() : new Response('{}', { status: 503 }))
    const p = probe(store(), { fetchImpl: c.f, env: PROBE_ON })
    assert.equal((await p.check()).ok, false)
    mode = 'silent'; p.t.ms = MODEL_PROBE_EVERY_S * 1000 + 1
    const h = await p.check()
    assert.deepEqual([h.ok, h.checks.provider_credential.probe, c.seen.length], [false, 'key_rejected', 2])
  } finally { q.restore() }
})

test('the active check is provider-neutral: another provider is one small adapter, no other change', async () => {
  const q = quiet()
  try {
    const other: ModelProbeAdapter = { keyEnv: 'OTHER_VENDOR_KEY', request: key => ({ url: 'https://models.other-vendor.example/v2/list', headers: { authorization: `Bearer ${key}` } }) }
    const c = counted(() => new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }), { status: 429 }))
    const h = await probe(store(), { fetchImpl: c.f, adapters: { other }, env: { DAZL_TRIAL_ANTHROPIC_KEY: SECRET, OTHER_VENDOR_KEY: 'other-private-key-000000000000', DAZL_HEALTH_MODEL_PROBE: 'other' } }).check()
    assert.deepEqual([h.ok, (h.checks.provider_credential as { reason?: string }).reason], [false, 'out_of_credit'])
    assert.deepEqual([c.seen[0]!.url, c.seen[0]!.headers.authorization], ['https://models.other-vendor.example/v2/list', 'Bearer other-private-key-000000000000'])
    // switched on with no key for that provider: said, not red, nothing sent
    const none = counted(() => new Response('{}', { status: 200 }))
    const x = await probe(store(), { fetchImpl: none.f, adapters: { other }, env: { DAZL_TRIAL_ANTHROPIC_KEY: SECRET, DAZL_HEALTH_MODEL_PROBE: 'other' } }).check()
    assert.deepEqual([x.ok, x.checks.provider_credential.probe, none.seen.length], [true, 'no_key', 0])
  } finally { q.restore() }
})

test('no secret in a red answer: not the key, a prefix of it, the provider error body, its request id or its address', async () => {
  const q = quiet()
  try {
    const db = store()
    await recordModelOutcome(sqliteDb(db), 'trial', 'out_of_credit', NOW)
    await recordModelOutcome(sqliteDb(db), 'customer', 'key_rejected', NOW)
    const c = counted(() => new Response(CREDIT_BODY, { status: 400, headers: { 'request-id': 'req_private_011' } }))
    const res = await deepHealthResponse(probe(db, { fetchImpl: c.f, env: { ...PROBE_ON, DATABASE_URL: 'postgres://dazl:pw-private@db.internal:5432/dazl' } }).check)
    const text = await res.text()
    assert.equal(res.status, 503)
    for (let n = 6; n <= SECRET.length; n++) assert.ok(!text.includes(SECRET.slice(0, n)) && !text.includes(SECRET.slice(-n)), `a ${n}-character piece of the key is in the answer`)
    assert.doesNotMatch(text, LEAKS)
    assert.ok(!/pw-private|db\.internal/.test(text), text)
    // the whole credential check is fixed words, whole numbers and booleans: every string in it is one this file knows
    const allowed = /^(out_of_credit|refused|key_rejected|ok|off|inconclusive|no_key|from the app's most recent model calls and a no-cost check with the provider|the model provider refused the last call with the trial key: credit balance too low)$/
    const walk = (v: unknown): void => { if (typeof v === 'string') assert.match(v, allowed); else if (v && typeof v === 'object') Object.values(v).forEach(walk); else assert.ok(v === null || typeof v === 'number' || typeof v === 'boolean', String(v)) }
    walk(JSON.parse(text).checks.provider_credential)
    // nor in what goes to the error reporter
    assert.doesNotMatch(JSON.stringify(q.seen), LEAKS)
  } finally { q.restore() }
})

// The real route handlers, in a child process with the route loader (as test/health-routes.test.ts does).
test('/api/health is unchanged (same fields, same status) and /api/health/deep answers beside it', () => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/health-route-loader.mjs', '--test', './test/helpers/health-deep-runtime.mts'],
  { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.error, undefined)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /(?:# |ℹ )pass 1\b/)   // TAP or the spec reporter, whichever this Node picks
  assert.match(r.stdout, /HEALTH_DEEP_ROUTES ok\b/)
})
