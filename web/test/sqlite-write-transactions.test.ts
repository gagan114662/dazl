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

const WORKER = new URL('./helpers/sqlite-lock-worker.mts', import.meta.url)
const HOLD_MS = 400

function store(t: { after(f: () => void): void }): { file: string; open(timeout?: number): Database.Database } {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-write-tx-'))
  const handles: Database.Database[] = []
  t.after(() => { for (const h of handles) { try { h.close() } catch { /* already closed */ } } rmSync(dir, { recursive: true, force: true }) })
  const file = join(dir, 'app.db')
  const open = (timeout?: number) => { const h = new Database(file, timeout === undefined ? {} : { timeout }); h.pragma('journal_mode = WAL'); handles.push(h); return h }
  open().exec("CREATE TABLE counter (id INTEGER PRIMARY KEY, n INTEGER NOT NULL); INSERT INTO counter VALUES (1, 0); CREATE TABLE other (v TEXT)")
  return { file, open }
}

// Starts a thread that takes the write lock and keeps it HOLD_MS; resolves once the lock is held.
function holdWriteLock(file: string): { held: Promise<void>; done: Promise<void> } {
  const flag = new SharedArrayBuffer(4)
  const w = new Worker(WORKER, { workerData: { mode: 'hold', file, flag, holdMs: HOLD_MS } })
  const done = new Promise<void>((res, rej) => { w.once('message', () => res()); w.once('error', rej) })
  const held = (async () => { const r = Atomics.waitAsync(new Int32Array(flag), 0, 0, 10_000); if (r.async) await r.value })()
  return { held, done }
}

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
  assert.ok(Date.now() - t0 < 1000, `failed after ${Date.now() - t0} ms, not after the 5000 ms lock wait`)
  assert.equal((a.prepare('SELECT n FROM counter WHERE id = 1').get() as { n: number }).n, 0)
})

test('the hazard: the same transaction fails at once while another connection merely holds the write lock', async t => {
  const s = store(t), a = s.open()
  const lock = holdWriteLock(s.file)
  await lock.held
  const t0 = Date.now()
  assert.throws(() => a.transaction(() => {
    a.prepare('SELECT n FROM counter WHERE id = 1').get()
    a.prepare('UPDATE counter SET n = n + 1 WHERE id = 1').run()
  })(), busy)
  assert.ok(Date.now() - t0 < HOLD_MS / 2, `failed after ${Date.now() - t0} ms: it did not wait for the ${HOLD_MS} ms lock`)
  await lock.done
})

test('a deferred transaction whose first statement is a write waits for the lock (why write-first sites are left alone)', async t => {
  const s = store(t), a = s.open()
  const lock = holdWriteLock(s.file)
  await lock.held
  const t0 = Date.now()
  a.transaction(() => { a.prepare('UPDATE counter SET n = n + 1 WHERE id = 1').run(); a.prepare('SELECT n FROM counter WHERE id = 1').get() })()
  assert.ok(Date.now() - t0 >= HOLD_MS / 2, `returned after ${Date.now() - t0} ms: expected to wait for the lock`)
  assert.equal((a.prepare('SELECT n FROM counter WHERE id = 1').get() as { n: number }).n, 1)
  await lock.done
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
  const lock = holdWriteLock(s.file)
  await lock.held
  const t0 = Date.now()
  const n = await db.tx(function* (tx) {
    const row = yield* tx.get<{ n: number }>('SELECT n FROM counter WHERE id = 1')
    yield* tx.run('UPDATE counter SET n = ? WHERE id = 1', [row!.n + 1])
    return row!.n + 1
  })
  assert.equal(n, 1)
  assert.ok(Date.now() - t0 >= HOLD_MS / 2, `returned after ${Date.now() - t0} ms: expected to wait for the lock`)
  await lock.done
})

test('mailbox-check reservation (reads the caps, then writes) waits for a writer instead of failing at once', async t => {
  const s = store(t), a = s.open()
  migrateEmailGuess(a)
  a.prepare("INSERT INTO email_candidates (tenant_id, lead_id, person, address, format) VALUES ('t1', 'l1', 'P', 'p@example.com', 'first')").run()
  const lock = holdWriteLock(s.file)
  await lock.held
  const t0 = Date.now()
  await reserveVerifySlot(a, { tenantId: 't1', verifier: 'v', nowS: 1_800_000_000, dailyCap: 5, monthCap: 5 },
    () => a.prepare("UPDATE email_candidates SET verification = 'pending', checked_at = 1800000000 WHERE lead_id = 'l1' AND verification = 'none'").run().changes === 1)
  assert.ok(Date.now() - t0 >= HOLD_MS / 2, `returned after ${Date.now() - t0} ms: expected to wait for the lock`)
  assert.equal((a.prepare('SELECT n FROM email_verify_usage').get() as { n: number }).n, 1)
  assert.equal((a.prepare("SELECT verification FROM email_candidates WHERE lead_id = 'l1'").get() as { verification: string }).verification, 'pending')
  await lock.done
})

test('contention: 4 connections x 50 read-then-write transactions on one file all commit, none lost', async t => {
  const s = store(t), N = 4, ROUNDS = 50
  const flag = new SharedArrayBuffer(4)
  const results = Array.from({ length: N }, () => new Promise<{ ok: number; errors: string[] }>((res, rej) => {
    const w = new Worker(WORKER, { workerData: { mode: 'count', file: s.file, flag, rounds: ROUNDS } })
    w.once('message', res); w.once('error', rej)
  }))
  await new Promise(r => setTimeout(r, 300)) // let every thread open its connection before the start
  const t0 = Date.now()
  Atomics.store(new Int32Array(flag), 0, 1); Atomics.notify(new Int32Array(flag), 0)
  const out = await Promise.all(results)
  assert.deepEqual(out.flatMap(o => o.errors), [])
  assert.deepEqual(out.map(o => o.ok), Array(N).fill(ROUNDS))
  assert.equal((s.open().prepare('SELECT n FROM counter WHERE id = 1').get() as { n: number }).n, N * ROUNDS) // each +1 was computed from its own read
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms: inside the lock wait`)
})

test('reads are not serialised: a plain read and a read-only transaction run while another connection holds the write lock', async t => {
  const s = store(t), a = s.open(), db = sqliteDb(a)
  const lock = holdWriteLock(s.file)
  await lock.held
  const t0 = Date.now()
  assert.equal((await db.get<{ n: number }>('SELECT n FROM counter WHERE id = 1'))!.n, 0)
  const seen = a.transaction(() => [a.prepare('SELECT n FROM counter WHERE id = 1').get(), a.prepare('SELECT count(*) AS c FROM other').get()] as [{ n: number }, { c: number }])()
  assert.deepEqual(seen, [{ n: 0 }, { c: 0 }]) // the writer's uncommitted row is not visible
  assert.ok(Date.now() - t0 < HOLD_MS / 2, `reads took ${Date.now() - t0} ms: they must not wait for the writer`)
  await lock.done
})

// Every raw better-sqlite3 transaction in the app begins as a write transaction (`.immediate()`), except the ones
// listed here, whose FIRST statement is a write (so they wait for the lock, as the test above shows). A transaction
// that may read before it writes must not be added here: write `.immediate()` instead.
const WRITE_FIRST_DEFERRED: Record<string, number> = {
  'lib/db/insertion-order.ts': 1, 'lib/db/sqlite-store.ts': 2, 'lib/outreach/autopilot.ts': 1, 'lib/outreach/lifecycle.ts': 1,
  'lib/outreach/onboarding-policy.ts': 2, 'lib/outreach/sequences.ts': 4, 'lib/outreach/service.ts': 1, 'lib/outreach/test-fixture.ts': 1,
  'lib/scan/commenter-import.ts': 2, 'lib/scan/csv-import.ts': 2, 'lib/scan/ranking-fixture.ts': 1, 'lib/scan/runner.ts': 1, 'lib/scan/store.ts': 1,
  'lib/scan/verification-fixture.ts': 2, 'lib/scan/work-email-fixture.ts': 1, 'lib/secrets-rewrap.ts': 1, 'lib/shared/lease.ts': 1,
}

// Transactions in `src` that are not invoked with .immediate(): called directly, or kept in a variable to call later.
function deferredTransactions(src: string): number[] {
  const lines: number[] = []
  let i = 0
  while ((i = src.indexOf('.transaction(', i)) !== -1) {
    let depth = 1, j = i + '.transaction('.length
    while (j < src.length && depth > 0) { if (src[j] === '(') depth++; else if (src[j] === ')') depth--; j++ }
    if (!/^\s*\.immediate\(/.test(src.slice(j, j + 40))) lines.push(src.slice(0, i).split('\n').length)
    i = j
  }
  return lines
}

test('inventory: no raw SQLite transaction in lib/ or app/ is deferred unless it is a listed write-first one', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const found: Record<string, number> = {}
  const where: string[] = []
  for (const top of ['lib', 'app']) {
    for (const rel of readdirSync(join(root, top), { recursive: true }) as string[]) {
      if (!/\.(ts|tsx|mts)$/.test(rel)) continue
      const file = `${top}/${rel}`
      const src = readFileSync(join(root, file), 'utf8')
      if (file === 'lib/db/client.ts' || !src.includes('.transaction(')) continue // the helper itself: .immediate(), asserted above by behaviour
      const lines = deferredTransactions(src).filter(l => !(file === 'lib/outreach/autopilot.ts' && /const commit = db\.transaction/.test(src.split('\n')[l - 1])))
      if (lines.length) { found[file] = lines.length; where.push(...lines.map(l => `${file}:${l}`)) }
    }
  }
  assert.deepEqual(found, WRITE_FIRST_DEFERRED, `deferred transactions now: ${where.join(', ')}. One that may read before it writes must use .immediate() (dazl-qa#36).`)
  // The one transaction kept in a variable is begun as a write transaction where it is called.
  assert.match(readFileSync(join(root, 'lib/outreach/autopilot.ts'), 'utf8'), /return commit\.immediate\(\)/)
})
