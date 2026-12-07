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
import { DEEP_CACHE_MS, deepHealthResponse, makeDeepHealth, resetDeepHealthReport } from '../lib/ops/health-deep.ts'

const NOW = 1_900_000_000
const SECRET = 'sk-ant-api03-FIXTUREsecretFIXTUREsecretFIXTURE'
const store = () => { const db = new Database(':memory:'); migrateAllSqlite(db); return db }
const running = (db: Database.Database, id: string, claimedAt: number) => {
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, created_at) VALUES (?, 'tenant-private-name', 'Acme Roofing Private', 'industry', 'place', 'find roofers who email jane@customer.example', ?)").run(id, NOW - 9999)
  db.prepare("UPDATE scan_jobs SET status = 'running', claimed_at = ? WHERE id = ?").run(claimedAt, id)
}
// a probe with its own clock: `ms` moves the cache clock, `now` is the store's time in seconds
function probe(db: Database.Database, o: { env?: Record<string, string | undefined>; wrap?: (d: Db) => Db } = {}) {
  const t = { ms: 0 }
  const base = sqliteDb(db)
  const check = makeDeepHealth({ db: async () => (o.wrap ? o.wrap(base) : base), env: () => o.env ?? { DAZL_TRIAL_ANTHROPIC_KEY: SECRET }, now: () => NOW, cacheClock: () => t.ms })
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
