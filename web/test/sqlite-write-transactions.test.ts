// dazl-qa#36: a SQLite transaction that reads first and writes later cannot wait for the write lock. It holds a read
// snapshot, so when another connection is writing or has committed since, the write fails at once with SQLITE_BUSY and
// the 5 second lock wait never runs. A transaction that begins as a write transaction (BEGIN IMMEDIATE) waits instead.
// Real connections to one temp file throughout; the second writer is another thread (helpers/sqlite-lock-worker.mts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateEmailGuess, reserveVerifySlot } from '../lib/people/email-pattern.ts'
import { drainVerifiedPendingLifecycle, migrateLifecycle } from '../lib/outreach/lifecycle.ts'

const WORKER = new URL('./helpers/sqlite-lock-worker.mts', import.meta.url)
type T = { after(f: () => void | Promise<void>): void; diagnostic(m: string): void }

function store(t: T): { file: string; open(timeout?: number): Database.Database } {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-write-tx-'))
  const handles: Database.Database[] = []
  t.after(() => { for (const h of handles) { try { h.close() } catch { /* already closed */ } } rmSync(dir, { recursive: true, force: true }) })
  const file = join(dir, 'app.db')
  const open = (timeout?: number) => { const h = new Database(file, timeout === undefined ? {} : { timeout }); h.pragma('journal_mode = WAL'); handles.push(h); return h }
  open().exec("CREATE TABLE counter (id INTEGER PRIMARY KEY, n INTEGER NOT NULL); INSERT INTO counter VALUES (1, 0); CREATE TABLE other (v TEXT)")
  return { file, open }
}

// A worker thread whose result is its one message; a crash or an exit without a message rejects. Ended with the test.
function thread<R>(t: T, data: Record<string, unknown>): Promise<R> {
  const w = new Worker(WORKER, { workerData: data })
  t.after(async () => { await w.terminate() })
  const result = new Promise<R>((res, rej) => {
    w.once('message', res); w.once('error', rej)
    w.once('exit', code => rej(new Error(`worker exited (${code}) without reporting`)))
  })
  result.catch(() => { /* reported where it is awaited */ })
  return result
}

async function waitFor(flag: Int32Array, index: number, reached: (v: number) => boolean, what: string): Promise<void> {
  for (let v = Atomics.load(flag, index); !reached(v); v = Atomics.load(flag, index)) {
    const r = Atomics.waitAsync(flag, index, v, 20_000)
    if (r.async && await r.value === 'timed-out') throw new Error(`timed out waiting for ${what}`)
  }
}

// Another thread takes the write lock; resolves once it is held. The lock is kept until release() or, when the main
// thread will be blocked waiting for it, for holdMs. committing() turns true just before the holder commits, so
// "the lock was still held" and "this waited for the holder" are read from the holder, not from a clock.
async function holdWriteLock(t: T, file: string, holdMs: number): Promise<{ committing(): boolean; release(): Promise<void>; done: Promise<unknown> }> {
  const flag = new Int32Array(new SharedArrayBuffer(16))
  const done = thread(t, { mode: 'hold', file, flag: flag.buffer, holdMs })
  await Promise.race([waitFor(flag, 0, v => v === 1, 'the write lock to be taken'), done.then(() => { throw new Error('the holder finished before it reported the lock') })])
  return {
    committing: () => Atomics.load(flag, 2) === 1,
    release: async () => { Atomics.store(flag, 1, 1); Atomics.notify(flag, 1); await done },
    done,
  }
}

// For a call that must WAIT for the holder: the lock was held when it started, so it can only have returned after the
// holder began committing. A main thread stalled past the hold proves nothing either way and says so.
async function mustHaveWaited<R>(t: T, lock: { committing(): boolean; done: Promise<unknown> }, call: () => R | Promise<R>): Promise<R> {
  const heldAtStart = !lock.committing()
  const out = await call()
  if (heldAtStart) assert.equal(lock.committing(), true, 'returned while the other connection still held the write lock')
  else t.diagnostic('the lock was released before the call started: the wait itself was not exercised in this run')
  await lock.done
  return out
}

const HOLD_MS = 500
const UNTIL_RELEASED = 20_000
const busy = (e: unknown) => String((e as { code?: string }).code).startsWith('SQLITE_BUSY')

test('the hazard: a deferred transaction that reads, then writes after another connection committed, fails at once', t => {
  const s = store(t), a = s.open(), b = s.open()
  assert.equal(a.pragma('busy_timeout', { simple: true }), 5000) // the wait that does not apply here
  const t0 = Date.now()
  assert.throws(() => a.transaction(() => {
    a.prepare('SELECT n FROM counter WHERE id = 1').get()
    b.prepare("INSERT INTO other (v) VALUES ('b')").run() // another writer commits in between
    a.prepare('UPDATE counter SET n = n + 1 WHERE id = 1').run()
  })(), busy)
  assert.ok(Date.now() - t0 < 4000, `failed after ${Date.now() - t0} ms, not after the 5000 ms lock wait`)
  assert.equal((a.prepare('SELECT n FROM counter WHERE id = 1').get() as { n: number }).n, 0)
})

test('the hazard: the same transaction fails at once while another connection merely holds the write lock', async t => {
  const s = store(t), a = s.open()
  const lock = await holdWriteLock(t, s.file, UNTIL_RELEASED)
  assert.throws(() => a.transaction(() => {
    a.prepare('SELECT n FROM counter WHERE id = 1').get()
    a.prepare('UPDATE counter SET n = n + 1 WHERE id = 1').run()
  })(), busy)
  assert.equal(lock.committing(), false, 'it failed while the lock was still held: it did not wait for it')
  await lock.release()
})

test('a deferred transaction whose first statement is a write waits for the lock (why write-first sites are left alone)', async t => {
  const s = store(t), a = s.open()
  const lock = await holdWriteLock(t, s.file, HOLD_MS)
  await mustHaveWaited(t, lock, () => a.transaction(() => { a.prepare('UPDATE counter SET n = n + 1 WHERE id = 1').run(); a.prepare('SELECT n FROM counter WHERE id = 1').get() })())
  assert.equal((a.prepare('SELECT n FROM counter WHERE id = 1').get() as { n: number }).n, 1)
})

test('BEGIN IMMEDIATE: no other connection can commit between the read and the write', t => {
  const s = store(t), a = s.open(), b = s.open(0)
  a.transaction(() => {
    a.prepare('SELECT n FROM counter WHERE id = 1').get()
    assert.throws(() => b.prepare("INSERT INTO other (v) VALUES ('b')").run(), busy) // b has to wait its turn
    a.prepare('UPDATE counter SET n = n + 1 WHERE id = 1').run()
  }).immediate()
  assert.equal((a.prepare('SELECT n FROM counter WHERE id = 1').get() as { n: number }).n, 1)
})

test('the shared helper (Db.tx) reads then writes while another connection holds the write lock: it waits and commits', async t => {
  const s = store(t), db = sqliteDb(s.open())
  const lock = await holdWriteLock(t, s.file, HOLD_MS)
  const seen = await mustHaveWaited(t, lock, () => db.tx(function* (tx) {
    const row = yield* tx.get<{ n: number }>('SELECT n FROM counter WHERE id = 1')
    const held = yield* tx.get<{ c: number }>('SELECT count(*) AS c FROM other')
    yield* tx.run('UPDATE counter SET n = ? WHERE id = 1', [row!.n + 1])
    return { n: row!.n + 1, holderRows: held!.c }
  }))
  assert.deepEqual(seen, { n: 1, holderRows: 1 }) // it ran after the holder's commit, on a snapshot that includes it
})

test('mailbox-check reservation (reads the caps, then writes) waits for a writer instead of failing at once', async t => {
  const s = store(t), a = s.open()
  migrateEmailGuess(a)
  a.prepare("INSERT INTO email_candidates (tenant_id, lead_id, person, address, format) VALUES ('t1', 'l1', 'P', 'p@example.com', 'first')").run()
  const lock = await holdWriteLock(t, s.file, HOLD_MS)
  await mustHaveWaited(t, lock, () => reserveVerifySlot(a, { tenantId: 't1', verifier: 'v', nowS: 1_800_000_000, dailyCap: 5, monthCap: 5 },
    () => a.prepare("UPDATE email_candidates SET verification = 'pending', checked_at = 1800000000 WHERE lead_id = 'l1' AND verification = 'none'").run().changes === 1))
  assert.equal((a.prepare('SELECT n FROM email_verify_usage').get() as { n: number }).n, 1)
  assert.equal((a.prepare("SELECT verification FROM email_candidates WHERE lead_id = 'l1'").get() as { verification: string }).verification, 'pending')
})

test('nothing pending: the lifecycle drain at the start of a send pass does not queue for the write lock', async t => {
  const s = store(t), a = s.open()
  a.exec('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, email_verified_at INTEGER)')
  migrateLifecycle(a)
  const lock = await holdWriteLock(t, s.file, UNTIL_RELEASED)
  assert.equal(drainVerifiedPendingLifecycle(a), 0)
  assert.equal(lock.committing(), false, 'it returned while the lock was still held')
  await lock.release()
})

test('contention: 4 connections x 50 read-then-write transactions on one file all commit, none lost', async t => {
  const s = store(t), N = 4, ROUNDS = 50
  const flag = new Int32Array(new SharedArrayBuffer(16))
  const results = Array.from({ length: N }, () => thread<{ ok: number; errors: string[] }>(t, { mode: 'count', file: s.file, flag: flag.buffer, rounds: ROUNDS }))
  await Promise.race([waitFor(flag, 3, v => v === N, 'every connection to be open'), Promise.all(results).then(() => { throw new Error('a thread finished before the start') })])
  const t0 = Date.now()
  Atomics.store(flag, 0, 1); Atomics.notify(flag, 0) // all four start together
  const out = await Promise.all(results)
  assert.deepEqual(out.flatMap(o => o.errors), [])
  assert.deepEqual(out.map(o => o.ok), Array(N).fill(ROUNDS))
  assert.equal((s.open().prepare('SELECT n FROM counter WHERE id = 1').get() as { n: number }).n, N * ROUNDS) // each +1 was computed from its own read
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms: inside the lock wait`)
})

test('reads are not serialised: a plain read and a read-only transaction run while another connection holds the write lock', async t => {
  const s = store(t), a = s.open(), db = sqliteDb(a)
  const lock = await holdWriteLock(t, s.file, UNTIL_RELEASED)
  assert.equal((await db.get<{ n: number }>('SELECT n FROM counter WHERE id = 1'))!.n, 0)
  const seen = a.transaction(() => [a.prepare('SELECT n FROM counter WHERE id = 1').get(), a.prepare('SELECT count(*) AS c FROM other').get()] as [{ n: number }, { c: number }])()
  assert.deepEqual(seen, [{ n: 0 }, { c: 0 }]) // the writer's uncommitted row is not visible
  assert.equal(lock.committing(), false, 'both reads returned while the lock was still held')
  await lock.release()
})

// Every raw better-sqlite3 transaction in the app begins as a write transaction (`.immediate()`), except the ones
// listed here by their first statement, which is a write (so they wait for the lock, as a test above shows). A
// transaction that may read before it writes must not be added here: write `.immediate()` instead. Changing the first
// statement of a listed one fails this test on purpose: check that it still writes first, then update the entry.
const WRITE_FIRST_DEFERRED: Record<string, string[]> = {
  'lib/db/insertion-order.ts': ["if (!cols.some(c => c.name === 'insert_seq')) db.exec(`A"], // cols is read before the transaction
  'lib/db/sqlite-store.ts': ['for (const r of unnamed) name.run(newPublicId(), r.id) }', 'for (const s of BACKFILL_SQL) d.prepare(s).run() }'],
  'lib/outreach/autopilot.ts': ["db.prepare('UPDATE autopilot_settings SET enabled = 0 WH"],
  'lib/outreach/lifecycle.ts': ["const ins = db.prepare('INSERT INTO lifecycle_events (ev"],
  'lib/outreach/onboarding-policy.ts': ['db.prepare(OPT_IN_SQL)', 'changed = (db.prepare(WITHDRAW_SQL).run(now, tenantId) a'],
  'lib/outreach/sequences.ts': ['try {', 'db.prepare("INSERT INTO sequences (id, tenant_id, lead_i', "db.prepare('UPDATE sequence_steps SET subject = ?, body ", 'const first = steps.find(st => st.step === 1)!'],
  'lib/outreach/service.ts': ["db.prepare('INSERT OR IGNORE INTO suppressions (tenant_i"],
  'lib/outreach/test-fixture.ts': ["db.prepare('INSERT INTO scan_jobs (id, user_id, business"],
  'lib/scan/commenter-import.ts': ['db.prepare("INSERT INTO scan_jobs (id, user_id, business', 'if (batch.job_id) {'],
  'lib/scan/csv-import.ts': ["db.prepare('INSERT INTO csv_batches (id, user_id, total,", 'db.prepare("INSERT INTO scan_jobs (id, user_id, business'],
  'lib/scan/ranking-fixture.ts': ['db.prepare("INSERT INTO scan_jobs (id, user_id, business'],
  'lib/scan/runner.ts': ['const now = Math.floor(Date.now() / 1000)'],
  'lib/scan/store.ts': ['for (const o of dependents) if (o.tbl_name !== table) db'],
  'lib/scan/verification-fixture.ts': ['db.prepare("INSERT INTO scan_jobs (id, user_id, business', 'if (ids.leadId) {'],
  'lib/scan/work-email-fixture.ts': ["db.prepare('DELETE FROM work_email_lookups WHERE tenant_"],
  'lib/secrets-rewrap.ts': ['const ch = db.prepare(`UPDATE "${p.spec.table}" SET "${p'],
  'lib/shared/lease.ts': ['check(); return f() }'], // check() is the fence UPDATE
}

// The first statement of every transaction in `src` that is not invoked with .immediate(): called directly, with
// another mode, or kept in a variable to call later.
function deferredTransactions(src: string): { line: number; first: string }[] {
  const out: { line: number; first: string }[] = []
  let i = 0
  while ((i = src.indexOf('.transaction(', i)) !== -1) {
    const start = i + '.transaction('.length
    let depth = 1, j = start
    while (j < src.length && depth > 0) { if (src[j] === '(') depth++; else if (src[j] === ')') depth--; j++ }
    if (!/^\s*\.immediate\(/.test(src.slice(j, j + 40))) {
      const body = src.slice(start, j - 1).replace(/^[^]*?=>\s*\{?/, '')
      const first = body.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('//')) ?? ''
      out.push({ line: src.slice(0, i).split('\n').length, first: first.slice(0, 56) })
    }
    i = j
  }
  return out
}

test('inventory: no raw SQLite transaction in lib/ or app/ is deferred unless it is a listed write-first one', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const found: Record<string, string[]> = {}
  const where: string[] = []
  for (const top of ['lib', 'app']) {
    for (const rel of readdirSync(join(root, top), { recursive: true }) as string[]) {
      if (!/\.(ts|tsx|mts)$/.test(rel)) continue
      const file = `${top}/${rel.split('\\').join('/')}`
      const src = readFileSync(join(root, file), 'utf8')
      if (!src.includes('.transaction(')) continue
      // The autopilot send commit is kept in a variable and begun as a write transaction where it is called (asserted below).
      const hits = deferredTransactions(src).filter(h => !(file === 'lib/outreach/autopilot.ts' && /const commit = db\.transaction/.test(src.split('\n')[h.line - 1])))
      if (hits.length) { found[file] = hits.map(h => h.first); where.push(...hits.map(h => `${file}:${h.line}`)) }
    }
  }
  assert.deepEqual(found, WRITE_FIRST_DEFERRED, `deferred transactions now: ${where.join(', ')}. One that may read before it writes must use .immediate() (dazl-qa#36).`)
  const autopilot = readFileSync(join(root, 'lib/outreach/autopilot.ts'), 'utf8')
  assert.equal(autopilot.split('commit.immediate()').length - 1, 1)
  assert.doesNotMatch(autopilot, /\bcommit\(\)|commit\.(deferred|default|exclusive)\(/)
})
