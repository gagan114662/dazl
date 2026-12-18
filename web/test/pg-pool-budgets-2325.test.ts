// #2325. Real row locks and real pooled connections in throwaway PostgreSQL
// schemas. No remote database, provider, customer account or outbound delivery.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pgDb, PgBudgetError, StatementFailedInTx, type PgOptions, type PgPoolEvent } from '../lib/db/client.ts'
import { freshSchema, pgSkip, PG_URL } from './helpers/pg-test.ts'

type Store = ReturnType<typeof pgDb>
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

test('#2325 held pool rejects excess requests and timed-out writes never run after release', { skip: pgSkip }, async () => {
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

test('#2325 conflict rolls back prior statements and local settings before reuse', { skip: pgSkip }, async () => {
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

test('#2325 server statement timeout cancels slow work even after an earlier write', { skip: pgSkip }, async () => {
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

test('#2325 total deadline discards the session and never replays the transaction', { skip: pgSkip }, async () => {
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

test('#2325 preserves stricter deployment ceilings and bounds a lifecycle override to its transaction', { skip: pgSkip }, async () => {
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

for (const phase of ['ROLLBACK', 'COMMIT'] as const) {
  test('#2325 discard after failed ' + phase + ' without replay or leakage', { skip: pgSkip }, async () => {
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
}
