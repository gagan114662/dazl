// Async data layer: one interface over SQLite (today's runtime store) and Postgres (the target store).
// Modules move onto Db one area at a time (docs/PLATFORM.md step 2). Until a module is moved it keeps using its own
// better-sqlite3 handle, so nothing here changes runtime behaviour while DATABASE_URL is unset.
//
// SQL is written once with sqlite-style `?` placeholders; the PG adapter rewrites them to $1..$n (see toPgPlaceholders
// for what it accepts and what it refuses). Dialect differences (strftime, INSERT OR IGNORE, rowid) are the caller's
// job: a module ported to Db must use SQL both engines accept.
import Database from 'better-sqlite3'
import pg from 'pg'
import type { CompanyFirstResults, CompanyFirstVisibility } from '../scan/company-first-results.ts'

// Values both engines bind the same way. Booleans are not accepted: better-sqlite3 cannot bind them and PG would store
// a real boolean, so a caller passes 0/1 for SQLite-style INTEGER flags (the schema's convention).
export type Param = string | number | bigint | null
export interface RunResult { changes: number }
export interface Db {
  readonly kind: 'sqlite' | 'pg'
  companyFirstResults?(tenantId: string, jobId: string, now: Date): Promise<CompanyFirstResults | null>
  companyFirstVisibility?(tenantId: string, jobId: string, now: Date): Promise<CompanyFirstVisibility | null>
  all<T = Record<string, unknown>>(sql: string, params?: Param[]): Promise<T[]>
  get<T = Record<string, unknown>>(sql: string, params?: Param[]): Promise<T | undefined>
  run(sql: string, params?: Param[]): Promise<RunResult>
  // Runs body as one transaction. body is a generator that yields statements through `t` and cannot await anything
  // else, so a transaction can never pause for unrelated work:
  //   await db.tx(function* (t) { const r = yield* t.get<Row>('SELECT …', [id]); yield* t.run('UPDATE …', [id]); return r })
  // SQLite drives it synchronously inside one better-sqlite3 IMMEDIATE transaction: nothing else in the process runs
  // until it commits or rolls back, so code still on the raw handle never sees or joins a half-done transaction.
  // PG drives it on one pooled client between BEGIN and COMMIT.
  // Commit when body returns; roll back when body throws or any statement fails (a failed statement always fails the
  // transaction on both engines, as PG has already aborted it).
  tx<T>(body: (t: Tx) => TxBody<T>, isolation?: 'serializable'): Promise<T>
  close(): Promise<void>
}

// A statement a tx body yields; `t` builds them so `yield*` returns a typed result.
export interface TxOp { op: 'all' | 'get' | 'run'; sql: string; params: Param[] }
export type TxBody<T> = Generator<TxOp, T, unknown>
export interface Tx {
  readonly kind: 'sqlite' | 'pg'
  all<T = Record<string, unknown>>(sql: string, params?: Param[]): TxBody<T[]>
  get<T = Record<string, unknown>>(sql: string, params?: Param[]): TxBody<T | undefined>
  run(sql: string, params?: Param[]): TxBody<RunResult>
}

// A body that yields anything but a statement (say `yield somePromise`) is a bug: refuse it rather than guess.
function asOp(v: unknown): TxOp {
  const o = v as Partial<TxOp> | null
  if (!o || (o.op !== 'all' && o.op !== 'get' && o.op !== 'run') || typeof o.sql !== 'string' || !Array.isArray(o.params)) {
    throw new TypeError('a tx body may only yield statements built by its Tx (yield* t.get/all/run), never promises or other values')
  }
  return o as TxOp
}

function txBuilder(kind: Db['kind']): Tx {
  return {
    kind,
    *all<T>(sql: string, params: Param[] = []): TxBody<T[]> { return (yield { op: 'all', sql, params }) as T[] },
    *get<T>(sql: string, params: Param[] = []): TxBody<T | undefined> { return (yield { op: 'get', sql, params }) as T | undefined },
    *run(sql: string, params: Param[] = []): TxBody<RunResult> { return (yield { op: 'run', sql, params }) as RunResult },
  }
}

export function checkParams(params: readonly unknown[]): Param[] {
  params.forEach((v, i) => {
    const ok = v === null || typeof v === 'string' || typeof v === 'bigint' || (typeof v === 'number' && Number.isFinite(v))
    if (!ok) throw new TypeError(`unsupported SQL parameter at index ${i}: ${v === undefined ? 'undefined' : typeof v}${typeof v === 'boolean' ? ' (pass 0 or 1)' : ''}`)
  })
  return params as Param[]
}

// ---- placeholders ----

// Words after which a `?` is a value, not an operator.
const VALUE_KEYWORDS = new Set(['SELECT', 'WHERE', 'AND', 'OR', 'NOT', 'LIKE', 'ILIKE', 'GLOB', 'ESCAPE', 'BETWEEN', 'IS',
  'THEN', 'ELSE', 'WHEN', 'CASE', 'LIMIT', 'OFFSET', 'VALUES', 'SET', 'BY', 'ON', 'RETURNING', 'DISTINCT', 'ALL', 'ANY', 'IN', 'EXISTS'])

// `?` -> `$n`. A small lexer skips everything PG treats as text: '...' strings (E'...' with backslash escapes),
// "..." identifiers, $tag$...$tag$ dollar quotes, -- comments and nested /* */ comments. It refuses, instead of
// rewriting, any SQL it cannot place safely:
//  - a `?` right after an operand (a column, literal, `)` or another `?`): that is PG's jsonb `?` operator, as are
//    `?|` and `?&`, none of which this API supports;
//  - existing $1-style parameters (mixing the two styles);
//  - unterminated strings, identifiers, dollar quotes or comments.
export function toPgPlaceholders(sql: string): string {
  let out = '', n = 0, i = 0
  // What came before, for the operand test: 'op' (start, punctuation, operator), 'kw' (value keyword), 'operand'.
  let prev: 'op' | 'kw' | 'operand' = 'op'
  const isIdStart = (c: string | undefined) => !!c && /[A-Za-z_\u0080-\uffff]/.test(c)
  const isId = (c: string | undefined) => !!c && /[A-Za-z0-9_$\u0080-\uffff]/.test(c)
  while (i < sql.length) {
    const ch = sql[i]
    if (/\s/.test(ch)) { out += ch; i++; continue }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i); const end = nl === -1 ? sql.length : nl
      out += sql.slice(i, end); i = end; continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1, j = i + 2
      while (j < sql.length && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2 } else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2 } else j++
      }
      if (depth > 0) throw new Error('unterminated comment in SQL')
      out += sql.slice(i, j); i = j; continue
    }
    if (ch === "'" || ch === '"') {
      const end = scanQuoted(sql, i, ch, false)
      out += sql.slice(i, end); i = end; prev = 'operand'; continue
    }
    if (ch === '$') {
      if (/[0-9]/.test(sql[i + 1] ?? '')) throw new Error('SQL already uses $n parameters; write ? placeholders only')
      const m = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/)
      if (!m) throw new Error(`unexpected $ in SQL at ${i}`)
      const close = sql.indexOf(m[0], i + m[0].length)
      if (close === -1) throw new Error('unterminated dollar-quoted string in SQL')
      const end = close + m[0].length
      out += sql.slice(i, end); i = end; prev = 'operand'; continue
    }
    if (isIdStart(ch)) {
      let j = i + 1
      while (isId(sql[j])) j++
      const word = sql.slice(i, j)
      if ((word === 'E' || word === 'e') && sql[j] === "'") {
        const end = scanQuoted(sql, j, "'", true)
        out += sql.slice(i, end); i = end; prev = 'operand'; continue
      }
      out += word; i = j; prev = VALUE_KEYWORDS.has(word.toUpperCase()) ? 'kw' : 'operand'; continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      let j = i + 1
      while (/[0-9.eE]/.test(sql[j] ?? '') || ((sql[j] === '+' || sql[j] === '-') && /[eE]/.test(sql[j - 1]))) j++
      out += sql.slice(i, j); i = j; prev = 'operand'; continue
    }
    if (ch === '?') {
      if (sql[i + 1] === '|' || sql[i + 1] === '&') throw new Error('jsonb ?| / ?& operators are not supported through Db')
      if (prev === 'operand') throw new Error(`? at ${i} follows an operand, so it would be a jsonb operator, not a parameter; not supported through Db`)
      out += `$${++n}`; i++; prev = 'operand'; continue
    }
    out += ch; i++
    prev = ch === ')' || ch === ']' ? 'operand' : 'op'
  }
  return out
}

function scanQuoted(sql: string, start: number, q: string, backslash: boolean): number {
  let i = start + 1
  while (i < sql.length) {
    if (backslash && sql[i] === '\\') { i += 2; continue }
    if (sql[i] === q) { if (sql[i + 1] === q) { i += 2; continue } return i + 1 }
    i++
  }
  throw new Error(q === '"' ? 'unterminated quoted identifier in SQL' : 'unterminated quoted string in SQL')
}

// ---- transactions ----

export class StatementFailedInTx extends Error {
  constructor(cause: unknown) { super(`a statement failed inside the transaction, so it was rolled back: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }) }
}

type Ops = { all: Db['all']; get: Db['get']; run: Db['run'] }

// ---- SQLite ----

function executeSqlite(handle: Database.Database, o: TxOp): unknown {
  const st = handle.prepare(o.sql)
  const p = checkParams(o.params)
  return o.op === 'all' ? st.all(...p) : o.op === 'get' ? st.get(...p) : { changes: st.run(...p).changes }
}

// Startup migrations use the same transaction interpreter before the async Db is published.
export function sqliteTransaction<T>(handle: Database.Database, body: (t: Tx) => TxBody<T>): T {
  const t = txBuilder('sqlite')
  return handle.transaction(() => {
    const g = body(t)
    let step = g.next()
    while (!step.done) {
      const o = asOp(step.value)
      let v: unknown
      try { v = executeSqlite(handle, o) } catch (e) { throw new StatementFailedInTx(e) }
      step = g.next(v)
    }
    return step.value
  }).immediate()
}

export function sqliteDb(handle: Database.Database): Db {
  const exec = (o: TxOp) => executeSqlite(handle, o)
  const ops: Ops = {
    all: async <T>(sql: string, params: Param[] = []) => exec({ op: 'all', sql, params }) as T[],
    get: async <T>(sql: string, params: Param[] = []) => exec({ op: 'get', sql, params }) as T | undefined,
    run: async (sql: string, params: Param[] = []) => exec({ op: 'run', sql, params }) as RunResult,
  }
  const db: Db = {
    kind: 'sqlite',
    ...ops,
    async companyFirstResults(tenantId, jobId, now) {
      const { readBoundCompanyFirstResults } = await import('../scan/company-first-results.ts')
      return readBoundCompanyFirstResults(handle, db, tenantId, jobId, now)
    },
    async companyFirstVisibility(tenantId, jobId, now) {
      const { readBoundCompanyFirstVisibility } = await import('../scan/company-first-results.ts')
      return readBoundCompanyFirstVisibility(handle, db, tenantId, jobId, now)
    },
    async tx(body) { return sqliteTransaction(handle, body) },
    close: async () => { handle.close() },
  }
  return db
}

// ---- Postgres ----

// int8 (OID 20) comes back from the pg driver as a string. Every INTEGER column is BIGINT in the translated schema
// (epoch seconds), so parse it to a number, and fail loudly beyond 2^53 instead of losing precision.
const INT8 = 20
export function parseInt8(v: string): number {
  const n = Number(v)
  if (!Number.isSafeInteger(n)) throw new Error(`unsafe integer from pg: ${v}`)
  return n
}
const types = {
  getTypeParser: ((oid: number, format?: string) => oid === INT8 ? parseInt8 : pg.types.getTypeParser(oid, format as 'text')) as typeof pg.types.getTypeParser,
}

type Queryable = { query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }> }

function pgOps(q: Queryable): Ops {
  const query = async (sql: string, params: Param[] = []) => q.query(toPgPlaceholders(sql), checkParams(params))
  return {
    all: async <T>(sql: string, params?: Param[]) => (await query(sql, params)).rows as T[],
    get: async <T>(sql: string, params?: Param[]) => (await query(sql, params)).rows[0] as T | undefined,
    run: async (sql: string, params?: Param[]) => ({ changes: (await query(sql, params)).rowCount ?? 0 }),
  }
}

// Request handlers and queue workers share this pool. Allow at most 24 waiters per
// connection (256 total), 2 s for checkout, 5 s per lock, 15 s per statement and
// 30 s per transaction. A worker's network work happens outside its transaction.
// Deploy migrations use their own pool (scripts/db-migrate.mts) and advisory lock.
export interface PgOptions {
  connectionString: string
  max?: number
  searchPath?: string
  maxWaiters?: number
  checkoutTimeoutMs?: number
  lockTimeoutMs?: number
  statementTimeoutMs?: number
  transactionTimeoutMs?: number
  onPoolEvent?: (event: PgPoolEvent) => void
}

type PoolReason = 'saturated' | 'checkout_timeout' | 'waited' | 'lock_timeout' | 'statement_timeout'
  | 'execution_timeout' | 'connection_error' | 'rollback_failed' | 'commit_uncertain'
export interface PgPoolEvent {
  type: 'pg_pool'
  reason: PoolReason
  wait_ms: number
  elapsed_ms: number
  waiting: number
  active: number
  max_waiters: number
}

// A failed checkout never dispatched SQL. After dispatch the outcome may be
// unknown, e.g. the server may have committed before the connection dropped.
export class PgBudgetError extends Error {
  readonly reason: PoolReason
  constructor(reason: PoolReason) {
    super(reason === 'saturated' || reason === 'checkout_timeout'
      ? 'database ' + reason + ' before dispatch'
      : 'database ' + reason + ': outcome unconfirmed, do not replay')
    this.name = 'PgBudgetError'
    this.reason = reason
  }
}

function budget(name: string, value: number, minimum = 1): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > 2_147_483_647) throw new RangeError('invalid PostgreSQL ' + name)
  return value
}

export function pgDb(opts: PgOptions): Db & { pool: pg.Pool } {
  if (opts.searchPath !== undefined && !/^[a-z_][a-z0-9_]*$/.test(opts.searchPath)) throw new Error('invalid search_path')
  const max = budget('max', opts.max ?? 10)
  const waiters = budget('maxWaiters', opts.maxWaiters ?? Math.min(256, max * 24), 0)
  const checkout = budget('checkoutTimeoutMs', opts.checkoutTimeoutMs ?? 2000)
  const lock = budget('lockTimeoutMs', opts.lockTimeoutMs ?? 5000)
  const statement = budget('statementTimeoutMs', opts.statementTimeoutMs ?? 15000)
  const transaction = budget('transactionTimeoutMs', opts.transactionTimeoutMs ?? 30000)
  const pool = new pg.Pool({
    connectionString: opts.connectionString, max, types,
    // pg-pool removes timed-out waiters instead of issuing their work later.
    connectionTimeoutMillis: checkout,
    async onConnect(client) {
      // pg_settings reports milliseconds even when the role, database or startup
      // options use other units. A zero is unbounded. Do not raise a lower limit.
      // A transaction can still SET LOCAL a specific lifecycle lock deadline.
      const setup = {
        text: `SELECT set_config(name, LEAST(NULLIF(setting::integer, 0),
                  CASE name WHEN 'statement_timeout' THEN $1::integer WHEN 'lock_timeout' THEN $2::integer ELSE $3::integer END
                )::text || 'ms', false)
               FROM pg_settings WHERE name IN ('statement_timeout','lock_timeout','idle_in_transaction_session_timeout')`,
        values: [statement, lock, transaction], query_timeout: checkout,
      }
      await client.query(setup)
      if (opts.searchPath) {
        const path = { text: "SELECT set_config('search_path', $1, false)", values: [opts.searchPath], query_timeout: checkout }
        await client.query(path)
      }
    },
  })

  // Only fixed reason codes, counters and durations leave this boundary. Never
  // serialize driver errors, SQL, connection options, identifiers or bind values.
  function observe(reason: PoolReason, start: number, acquired = performance.now()) {
    const event: PgPoolEvent = { type: 'pg_pool', reason, wait_ms: Math.round(acquired - start),
      elapsed_ms: Math.round(performance.now() - start), waiting: pool.waitingCount,
      active: pool.totalCount - pool.idleCount, max_waiters: waiters }
    try {
      if (opts.onPoolEvent) opts.onPoolEvent(event)
      else console.warn(JSON.stringify(event))
    } catch { /* telemetry must never change a database outcome */ }
  }
  pool.on('error', () => observe('connection_error', performance.now()))

  async function acquire(start: number) {
    // An idle pool hands connections out on the next tick. Count only callers
    // beyond the idle and still-openable sessions against the waiting limit.
    if (pool.waitingCount >= waiters + pool.idleCount + max - pool.totalCount) {
      observe('saturated', start)
      throw new PgBudgetError('saturated')
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let expired = false
    // The driver's checkout timer does not cover the asynchronous onConnect
    // hook. Release a late connection without ever giving it application SQL.
    const pending = pool.connect().then(client => {
      if (expired || performance.now() - start >= checkout) {
        client.release(true)
        throw new PgBudgetError('checkout_timeout')
      }
      return client
    })
    try {
      return await Promise.race([pending, new Promise<never>((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(new PgBudgetError('checkout_timeout')) }, checkout)
      })])
    } catch (error) {
      const timedOut = error instanceof PgBudgetError || (error instanceof Error && /timeout/i.test(error.message))
      observe(timedOut ? 'checkout_timeout' : 'connection_error', start)
      if (timedOut) throw new PgBudgetError('checkout_timeout')
      throw error
    } finally { clearTimeout(timer) }
  }

  async function withConnection<T>(begin: string | null, work: (q: Queryable) => Promise<T>): Promise<T> {
    const start = performance.now()
    const client = await acquire(start)
    const acquired = performance.now()
    if (acquired - start >= 100) observe('waited', start, acquired)
    // The server cancels slow statements. This last-resort clock also covers
    // network stalls and multi-statement transactions. Never dispatch a later
    // statement (including COMMIT) from a timed-out operation.
    const limit = begin ? transaction : Math.min(2_147_483_647, statement + 1000)
    let stopped = false, discard = false, committing = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let disconnected!: () => void
    const guard = new Promise<never>((_, reject) => {
      disconnected = () => { stopped = true; reject(new PgBudgetError('connection_error')) }
      timer = setTimeout(() => { stopped = true; reject(new PgBudgetError('execution_timeout')) }, limit)
    })
    // While borrowed, a PoolClient has no idle error listener.
    client.on('error', disconnected)
    const q: Queryable = { query(text, values) {
      if (stopped || performance.now() - acquired >= limit) throw new PgBudgetError('execution_timeout')
      return client.query(text, values)
    } }
    const execute = async () => {
      if (begin) await q.query(begin)
      const value = await work(q)
      if (begin) {
        committing = true
        await q.query('COMMIT')
      }
      return value
    }
    try {
      return await Promise.race([execute(), guard])
    } catch (error) {
      const cause = error instanceof StatementFailedInTx ? error.cause : error
      const code = (cause as { code?: unknown } | null)?.code
      const lost = cause instanceof PgBudgetError && cause.reason === 'connection_error'
      const timedOut = cause instanceof PgBudgetError || (cause instanceof Error && cause.message === 'Query read timeout')
      // Only a definite transaction abort can retain a retryable SQLSTATE.
      // A lost COMMIT receipt could mean the data already changed.
      const knownAbort = cause instanceof pg.DatabaseError && (code === '40001' || code === '40P01' || cause.code?.startsWith('23'))
      if (timedOut || (committing && !knownAbort)) {
        discard = true
        const reason = committing ? 'commit_uncertain' : lost ? 'connection_error' : 'execution_timeout'
        observe(reason, start, acquired)
        throw new PgBudgetError(reason)
      }
      if (code === '55P03' || code === '57014') observe(code === '55P03' ? 'lock_timeout' : 'statement_timeout', start, acquired)
      if (begin && !committing) {
        try { await Promise.race([client.query('ROLLBACK'), guard]) } catch {
          discard = true
          observe('rollback_failed', start, acquired)
          throw new PgBudgetError('rollback_failed')
        }
      } else {
        discard = true
      }
      throw error
    } finally {
      stopped = true
      clearTimeout(timer)
      client.off('error', disconnected)
      client.release(discard || client.getTransactionStatus() !== 'I')
    }
  }

  const ops = pgOps({ query: (text, values) => withConnection(null, q => q.query(text, values)) })
  return {
    kind: 'pg', pool,
    all: ops.all, get: ops.get, run: ops.run,
    async tx(body, isolation) {
      const begin = isolation === 'serializable' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN'
      return withConnection(begin, async client => {
        const run = pgOps(client)
        const g = body(txBuilder('pg'))
        let step = g.next()
        while (!step.done) {
          const o = asOp(step.value)
          let v: unknown
          try { v = await (o.op === 'all' ? run.all(o.sql, o.params) : o.op === 'get' ? run.get(o.sql, o.params) : run.run(o.sql, o.params)) } catch (e) { throw new StatementFailedInTx(e) }
          step = g.next(v)
        }
        return step.value
      })
    },
    close: () => pool.end(),
  }
}

// ---- selection ----

let shared: Promise<Db> | null = null

// A store a module can take from either kind of caller during the runner's storage port: the Db layer, or a raw
// better-sqlite3 handle (today's runner), wrapped as a Db on that same connection, so it reads and writes exactly what
// the raw calls did.
export type DbLike = Db | Database.Database
export function asDb(d: DbLike): Db { return 'tx' in d && 'kind' in d ? d : sqliteDb(d) }

// Points getDb() at a given store. For tests that run route handlers against their own fixture database (the route
// harness in test/helpers/tenant-route-db.ts); the app never calls it.
export function setDb(db: Db | null): void { shared = db ? Promise.resolve(db) : null }

// DATABASE_URL set -> Postgres; otherwise the app's existing SQLite handle. Production must not set DATABASE_URL until
// the owner authorizes the cutover (docs/PLATFORM.md, "Production go/no-go").
export function getDb(): Promise<Db> {
  shared ??= (async () => {
    const url = process.env.DATABASE_URL
    if (url) return pgDb({ connectionString: url })
    // The app's store with every module's sqlite migrate*() (lib/db/sqlite-migrations.ts, all idempotent). Not through
    // lib/scan/service.ts: that module needs next/headers, so plain-Node callers (scripts, tests) could not open the store.
    const { getAuthDb } = await import('./sqlite-store.ts')
    const { migrateAllSqlite } = await import('./sqlite-migrations.ts')
    const raw = getAuthDb()
    migrateAllSqlite(raw)
    return sqliteDb(raw)
  })()
  return shared
}
