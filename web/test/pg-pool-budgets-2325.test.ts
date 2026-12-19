// Every run exercises the adapter and real pg-pool scheduler without opening a socket.
// The Postgres job also runs each server-side check against an isolated loopback
// schema. helpers/pg-test fails the whole file if that job lacks its required URL.
import test, { type TestContext } from 'node:test'
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { pgDb, PgBudgetError, StatementFailedInTx, type PgOptions, type PgPoolEvent } from '../lib/db/client.ts'
import { freshSchema, PG_URL } from './helpers/pg-test.ts'

type Store = ReturnType<typeof pgDb>
// Substitute only the driver transport on this pool. The production checkout,
// queue, deadlines, setup hook, telemetry and transaction interpreter still run.
function transport(t: TestContext, options: Partial<PgOptions> = {}) {
  const events: PgPoolEvent[] = []
  const setup: { text: string; values: unknown[]; query_timeout: number }[] = []
  const calls: string[] = []
  const db = pgDb({ connectionString: 'postgres://127.0.0.1:1/unused', max: 1, onPoolEvent: e => events.push(e), ...options })
  const wire: { setup: () => Promise<void>; query: (sql: string) => Promise<void> } = {
    setup: async () => {},
    query: async () => {},
  }
  class Client extends EventEmitter {
    _queryable = true
    connect(done: () => void) { queueMicrotask(done) }
    end(done: () => void) { queueMicrotask(done) }
    getTransactionStatus() { return 'I' }
    async query(request: string | typeof setup[number]) {
      if (typeof request === 'string') {
        calls.push(request)
        await wire.query(request)
      } else {
        setup.push(request)
        await wire.setup()
      }
      return { rows: [], rowCount: 1 }
    }
  }
  Object.assign(db.pool, { Client })
  t.after(() => db.close())
  return { db, events, setup, calls, wire }
}

async function isolated(options: Partial<PgOptions>, run: (db: Store, events: PgPoolEvent[]) => Promise<void>) {
  const schema = await freshSchema()
  const events: PgPoolEvent[] = []
  const db = pgDb({ connectionString: PG_URL!, max: 1, ...options, searchPath: schema.schema, onPoolEvent: e => events.push(e) })
  try {
    await db.run('CREATE TABLE probe (id integer PRIMARY KEY, value integer NOT NULL)')
    await db.run('INSERT INTO probe VALUES (1,0), (2,0)')
    await run(db, events)
  } finally { await db.close(); await schema.drop() }
}
const values = (db: Store) => db.all<{ value: number }>('SELECT value FROM probe ORDER BY id').then(rows => rows.map(r => r.value))
const failedStatement = (code: string) => (e: unknown) =>
  e instanceof StatementFailedInTx && (e.cause as { code?: string })?.code === code

test('#2325 refuses invalid limits before opening a connection', () => {
  for (const options of [{ max: 0 }, { maxWaiters: -1 }, { checkoutTimeoutMs: NaN }, { statementTimeoutMs: 0 },
    { lockTimeoutMs: -1 }, { transactionTimeoutMs: 0.5 }, { checkoutTimeoutMs: 2 ** 31 }]) {
    assert.throws(() => pgDb({ connectionString: 'unused', ...options }), RangeError)
  }
})

test('#2325 a late connection after checkout expiry cannot run a queued write', async t => {
  const { db, events, calls, wire } = transport(t, { checkoutTimeoutMs: 60 })
  let finish!: () => void
  wire.setup = () => new Promise<void>(resolve => { finish = resolve })
  const removed = new Promise<void>(resolve => { db.pool.once('remove', () => resolve()) })
  try {
    await assert.rejects(db.run('UPDATE probe SET value = 1'), { reason: 'checkout_timeout' })
  } finally { finish() }
  await removed
  assert.deepEqual(calls, [])
  assert.equal(db.pool.totalCount, 0)
  assert.deepEqual(events.map(e => e.reason), ['checkout_timeout'])
  wire.setup = async () => {}
  await db.get('SELECT 1')
  assert.deepEqual(calls, ['SELECT 1'])
})

test('#2325 a healthy wait reports duration and throwing telemetry cannot interrupt the caller', async t => {
  const logged: PgPoolEvent[] = []
  const { db, calls } = transport(t, { onPoolEvent: e => { logged.push(e); throw new Error('observer failed') } })
  const held = await db.pool.connect()
  const pending = db.run('UPDATE probe SET value = 4')
  setTimeout(() => held.release(), 125)
  assert.equal((await pending).changes, 1)
  assert.deepEqual(calls, ['UPDATE probe SET value = 4'])
  assert.equal(logged[0]?.reason, 'waited')
  assert.ok(logged[0].wait_ms >= 100)
  assert.equal(logged[0].max_waiters, 24)
})

test('#2325 held pool rejects excess requests and timed-out writes never run after release', async t => {
  const { db, events, calls } = transport(t, { checkoutTimeoutMs: 120 })
  const held = await db.pool.connect()
  try {
    const writes = Array.from({ length: 40 }, () => db.run('UPDATE probe SET value = ?', [981234]))
    assert.equal(db.pool.waitingCount, 24)
    const results = await Promise.allSettled(writes)
    assert.ok(results.every(r => r.status === 'rejected' && r.reason instanceof PgBudgetError))
    assert.equal(events.filter(e => e.reason === 'saturated').length, 16)
    assert.equal(events.filter(e => e.reason === 'checkout_timeout').length, 24)
    assert.equal(db.pool.waitingCount, 0)
    assert.doesNotMatch(JSON.stringify(events), /981234|UPDATE|postgres:|probe/)
  } finally { held.release() }
  await db.get('SELECT 1')
  assert.deepEqual(calls, ['SELECT 1'])

  if (PG_URL) await t.test('[pg] no expired write or transaction reaches the server', async () => {
    await isolated({ maxWaiters: 3, checkoutTimeoutMs: 300 }, async (db, events) => {
      const client = await db.pool.connect()
      let started = 0
      try {
        const work = [
          db.run('UPDATE probe SET value = ? WHERE id = 1 /* private_marker */', [981234]),
          db.tx(function* (t) { started++; yield* t.run('UPDATE probe SET value = 2 WHERE id = 2') }),
          db.all('SELECT 1'),
          ...Array.from({ length: 37 }, () => db.get('SELECT 1')),
        ]
        assert.equal(db.pool.waitingCount, 3)
        const results = await Promise.allSettled(work)
        assert.equal(db.pool.waitingCount, 0, 'pg-pool removed the expired callbacks')
        assert.ok(results.every(r => r.status === 'rejected' && r.reason instanceof PgBudgetError))
        assert.equal(events.filter(e => e.reason === 'saturated').length, 37)
        assert.equal(events.filter(e => e.reason === 'checkout_timeout').length, 3)
        assert.ok(events.some(e => e.reason === 'checkout_timeout' && e.wait_ms > 0))
        assert.doesNotMatch(JSON.stringify(events), /981234|private_marker|UPDATE|postgres:|SELECT|probe/)
      } finally { client.release() }
      assert.deepEqual(await values(db), [0, 0])
      assert.equal(started, 0)
      assert.equal((await db.run('UPDATE probe SET value = 3 WHERE id = 1')).changes, 1)
      assert.deepEqual(await values(db), [3, 0])
    })
  })
})

test('#2325 conflict rolls back prior statements and local settings before reuse', async t => {
  const { db, calls, events, wire } = transport(t)
  wire.query = async sql => {
    if (sql === 'SELECT 2') throw Object.assign(new Error('busy'), { code: '55P03' })
  }
  await assert.rejects(db.tx(function* (tx) {
    yield* tx.run('UPDATE probe SET value = 1')
    yield* tx.get('SELECT 2')
  }), failedStatement('55P03'))
  assert.deepEqual(calls, ['BEGIN', 'UPDATE probe SET value = 1', 'SELECT 2', 'ROLLBACK'])
  assert.equal(db.pool.idleCount, 1)
  assert.deepEqual(events.map(e => e.reason), ['lock_timeout'])

  if (PG_URL) await t.test('[pg] conflicting row lock and local setting rollback', async () => {
    await isolated({ max: 2, lockTimeoutMs: 100, statementTimeoutMs: 1500 }, async (db, events) => {
      const locker = await db.pool.connect()
      await locker.query('BEGIN')
      try {
        await locker.query('SELECT id FROM probe WHERE id=1 FOR UPDATE')
        await assert.rejects(db.tx(function* (t) {
          yield* t.get("SELECT set_config('dazl.test_marker', 'temporary', true)")
          yield* t.run('UPDATE probe SET value = 5 WHERE id = 2')
          yield* t.run('UPDATE probe SET value = 6 WHERE id = 1')
        }), failedStatement('55P03'))
        assert.deepEqual(await values(db), [0, 0])
        const state = await db.get<{ clean: boolean }>("SELECT COALESCE(current_setting('dazl.test_marker', true), '') = '' AS clean")
        assert.equal(state?.clean, true)
        assert.ok(events.some(e => e.reason === 'lock_timeout'))
      } finally { await locker.query('ROLLBACK'); locker.release() }
      assert.deepEqual(await values(db), [0, 0])
    })
  })
})

test('#2325 server statement timeout cancels slow work even after an earlier write', async t => {
  const { db, calls, events, wire } = transport(t)
  wire.query = async () => { throw Object.assign(new Error('cancelled'), { code: '57014' }) }
  await assert.rejects(db.run('UPDATE probe SET value = 1'), { code: '57014' })
  assert.deepEqual(calls, ['UPDATE probe SET value = 1'])
  assert.deepEqual(events.map(e => e.reason), ['statement_timeout'])
  assert.equal(db.pool.totalCount, 0)

  if (PG_URL) await t.test('[pg] server cancels both standalone and transactional writes', async () => {
    await isolated({ statementTimeoutMs: 100 }, async (db, events) => {
      await assert.rejects(db.tx(function* (t) {
        yield* t.run('UPDATE probe SET value = 1 WHERE id = 2')
        yield* t.get('SELECT pg_sleep(1)')
      }), failedStatement('57014'))
      assert.ok(events.some(e => e.reason === 'statement_timeout'))
      assert.deepEqual(await values(db), [0, 0])
      await assert.rejects(db.run('UPDATE probe SET value = 7 FROM pg_sleep(1) WHERE id = 1'), { code: '57014' })
      assert.deepEqual(await values(db), [0, 0])
    })
  })
})

test('#2325 total deadline discards the session and never replays the transaction', async t => {
  const { db, calls, wire, events } = transport(t, { transactionTimeoutMs: 60 })
  let resume!: () => void
  wire.query = async sql => {
    if (sql === 'SELECT 1') await new Promise<void>(resolve => { resume = resolve })
  }
  try {
    await assert.rejects(db.tx(function* (tx) {
      yield* tx.run('UPDATE probe SET value = 1')
      yield* tx.get('SELECT 1')
      yield* tx.run('UPDATE probe SET value = 2')
    }), { reason: 'execution_timeout' })
  } finally { resume() }
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['BEGIN', 'UPDATE probe SET value = 1', 'SELECT 1'])
  assert.equal(db.pool.totalCount, 0)
  assert.deepEqual(events.map(e => e.reason), ['execution_timeout'])

  if (PG_URL) await t.test('[pg] backend replacement and nontransactional sequence detect replay', async () => {
    await isolated({ transactionTimeoutMs: 150, statementTimeoutMs: 3000 }, async (db, events) => {
      const pid = await db.get<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await db.run('CREATE SEQUENCE visits')
      await assert.rejects(db.tx(function* (t) {
        yield* t.run("UPDATE probe SET value = nextval('visits') WHERE id = 2")
        yield* t.get('SELECT pg_sleep(0.45)')
        yield* t.run('UPDATE probe SET value = 8 WHERE id = 1')
      }), { reason: 'execution_timeout' })
      assert.ok(events.some(e => e.reason === 'execution_timeout'))
      const next = await db.get<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      assert.notEqual(next?.pid, pid?.pid)
      await db.run('UPDATE probe SET value = 9 WHERE id = 2')
      assert.deepEqual(await values(db), [0, 9])
      assert.equal((await db.get<{ n: number }>("SELECT nextval('visits') AS n"))?.n, 2)
    })
  })
})

test('#2325 preserves stricter deployment ceilings and bounds a lifecycle override to its transaction', async t => {
  const { db, setup } = transport(t, { searchPath: 'isolated' })
  await db.get('SELECT 1')
  assert.equal(db.pool.options.connectionTimeoutMillis, 2000)
  assert.deepEqual(setup.map(q => q.values), [[15000, 5000, 30000], ['isolated']])
  assert.ok(setup.every(q => q.query_timeout === 2000))
  assert.match(setup[0].text, /idle_in_transaction_session_timeout/)

  if (PG_URL) await t.test('[pg] startup ceilings survive a transaction-local override', async () => {
    const url = new URL(PG_URL!)
    url.searchParams.set('options', '-c statement_timeout=900ms -c lock_timeout=75ms')
    await isolated({ connectionString: url.toString() }, async db => {
      const settings = () => db.get("SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")
      assert.deepEqual(await settings(), { statement: '900ms', lock: '75ms' })
      const override = await db.tx(function* (t) {
        yield* t.get("SELECT set_config('lock_timeout', ?, true)", ['30ms'])
        return yield* t.get("SELECT current_setting('lock_timeout') AS value")
      })
      assert.deepEqual(override, { value: '30ms' })
      assert.deepEqual(await settings(), { statement: '900ms', lock: '75ms' })
    })
  })
})

for (const phase of ['ROLLBACK', 'COMMIT'] as const) {
  test('#2325 discard after failed ' + phase + ' without replay or leakage', async t => {
    const { db, calls, events, wire } = transport(t)
    wire.query = async sql => {
      if (sql === phase) throw Object.assign(new Error('private_marker'), { code: 'ECONNRESET' })
    }
    const reason = phase === 'ROLLBACK' ? 'rollback_failed' : 'commit_uncertain'
    await assert.rejects(db.tx(function* (tx) {
      yield* tx.run('UPDATE probe SET value = 1')
      if (phase === 'ROLLBACK') throw new Error('abort')
    }), { reason })
    assert.equal(db.pool.totalCount, 0)
    await db.get('SELECT 1')
    assert.deepEqual(calls, ['BEGIN', 'UPDATE probe SET value = 1', phase, 'SELECT 1'])
    assert.deepEqual(events.map(e => e.reason), [reason])
    assert.doesNotMatch(JSON.stringify(events), /private_marker|ECONNRESET|UPDATE|probe/)

    if (PG_URL) await t.test('[pg] check persisted state and backend identity after transport failure', async () => {
      await isolated({}, async (db, events) => {
        const pid = await db.get<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        // Use a real transaction. Interrupt only the cleanup request or receipt
        // at the driver boundary, after the original write has reached Postgres.
        db.pool.once('acquire', client => {
          const query = client.query.bind(client)
          client.query = (async (...args: unknown[]) => {
            if (args[0] !== phase) return Reflect.apply(query, client, args)
            if (phase === 'COMMIT') await query('COMMIT')
            throw Object.assign(new Error('private_marker'), { code: 'ECONNRESET' })
          }) as typeof client.query
        })
        const reason = phase === 'ROLLBACK' ? 'rollback_failed' : 'commit_uncertain'
        await assert.rejects(db.tx(function* (t) {
          yield* t.run('UPDATE probe SET value = value + 1 WHERE id = 2')
          if (phase === 'ROLLBACK') throw new Error('abort this transaction')
        }), { reason })
        assert.deepEqual(await values(db), [0, phase === 'COMMIT' ? 1 : 0])
        assert.notEqual((await db.get<{ pid: number }>('SELECT pg_backend_pid() AS pid'))?.pid, pid?.pid)
        assert.ok(events.some(e => e.reason === reason))
        assert.doesNotMatch(JSON.stringify(events), /private_marker|ECONNRESET|UPDATE|probe/)
      })
    })
  })
}
