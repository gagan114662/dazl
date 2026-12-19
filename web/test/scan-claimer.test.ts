// Shared-queue scan claiming (lib/queue/scan-claimer.ts, DAZL_SCAN_SHARED_QUEUE=1, default off): the
// claim rules on both engines, the per-tenant limit, and kickRunner with the flag unset (legacy) and on. The scan run itself is a stub here (or, through kickRunner, the real runner
// with stubbed providers that are never reached); nothing leaves the process. The two-process Postgres cases are in
// two-instance-scan.test.ts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { setDb, sqliteDb, type Db } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { DbQueue } from '../lib/queue/db.ts'
import { kickSharedScanQueue, mirrorScans, scanPerTenantLimit, sharedScanQueue, type ClaimedScan } from '../lib/queue/scan-claimer.ts'
import { createJob, finishJob } from '../lib/scan/store-db.ts'
import { setErrorSinks } from '../lib/ops/errors.ts'
import { bothEngines } from './helpers/engines.ts'

const A = 'a'.repeat(32), B = 'b'.repeat(32), NOKEY = 'c'.repeat(32)
const LEASE = 60
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)) }
const until = async (cond: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 5)) } }

async function seed(db: Db) {
  for (const t of [A, B]) await db.run("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at, created_at) VALUES (?, 'anthropic', 'x', '1234', 1, 1)", [t])
  const job = (t: string, funded = 'user') => createJob(db, t, { business_name: 'Co', industry: 'dental', location: 'Toronto' }).then(async id => { if (funded !== 'user') await db.run('UPDATE scan_jobs SET funded_by = ? WHERE id = ?', [funded, id]); return id })
  return { job }
}
function harness(db: Db, slots = 10) {
  let inFlight = 0
  const ran: string[] = [], crashed: string[] = []
  const deps = (run?: (j: ClaimedScan) => Promise<'done' | 'failed' | 'retry'>) => ({
    queue: db, domain: db, leaseSeconds: LEASE,
    slots: { available: () => inFlight < slots, acquire: () => { inFlight++ }, release: () => { inFlight-- } },
    onCrash: (j: ClaimedScan) => { crashed.push(j.id) },
    run: run ?? (async (j: ClaimedScan) => { ran.push(`${j.id}@${j.attempts}`); return (await finishJob(db, j, { status: 'done', error: null })).owned ? 'done' as const : 'failed' as const }),
  })
  return { deps, ran, crashed, inFlight: () => inFlight }
}
const status = async (db: Db, id: string) => (await db.get<{ status: string; attempts: number; error: string | null }>('SELECT status, attempts, error FROM scan_jobs WHERE id = ?', [id]))!

test('the flag is off unless DAZL_SCAN_SHARED_QUEUE is exactly 1 (default off; a typo stays off)', () => {
  assert.equal(sharedScanQueue({}), false)
  assert.equal(sharedScanQueue({ DAZL_SCAN_SHARED_QUEUE: undefined }), false)
  for (const v of ['0', '', ' ', ' 1', '1 ', '01', '1.0', 'true', 'yes', 'on', 'TRUE', '\u0000', 'é', '١', 'x'.repeat(10_000)]) assert.equal(sharedScanQueue({ DAZL_SCAN_SHARED_QUEUE: v }), false, JSON.stringify(v.slice(0, 8)))
  assert.equal(sharedScanQueue({ DAZL_SCAN_SHARED_QUEUE: '1' }), true)
})

test('SCAN_PER_TENANT_MAX: an integer from 1 to 8; unset or blank is 1, and every malformed or out-of-range value is 1 (the stricter limit)', () => {
  assert.equal(scanPerTenantLimit({}), 1)
  for (const v of ['', ' ']) assert.equal(scanPerTenantLimit({ SCAN_PER_TENANT_MAX: v }), 1)
  for (const [v, n] of [['1', 1], ['2', 2], [' 3 ', 3], ['8', 8]] as const) assert.equal(scanPerTenantLimit({ SCAN_PER_TENANT_MAX: v }), n, v)
  for (const v of ['0', '9', '10', '-1', '1.5', '2.0', '1e0', '0x2', 'Infinity', 'NaN', 'abc', '٣', '2,3', '[2]', 'null', 'true', '9'.repeat(400)]) assert.equal(scanPerTenantLimit({ SCAN_PER_TENANT_MAX: v }), 1, v.slice(0, 12))
})

bothEngines('funded pending scans are mirrored, claimed, bound and run once; an unfunded one waits, as with the legacy claimer', async ({ db }) => {
  const { job } = await seed(db)
  const a1 = await job(A), b1 = await job(B), trial = await job(NOKEY, 'trial'), unfunded = await job(NOKEY)
  const h = harness(db)
  await kickSharedScanQueue(h.deps()); await until(() => h.inFlight() === 0)
  assert.deepEqual(h.ran.sort(), [`${a1}@1`, `${b1}@1`, `${trial}@1`].sort())
  for (const id of [a1, b1, trial]) assert.deepEqual([(await status(db, id)).status, (await new DbQueue(db).get(id))!.status], ['done', 'done'])
  assert.deepEqual([(await status(db, unfunded)).status, await new DbQueue(db).get(unfunded)], ['pending', undefined], 'no key, not trial: not mirrored')
  // a second kick runs nothing again
  await kickSharedScanQueue(h.deps()); await until(() => h.inFlight() === 0)
  assert.equal(h.ran.length, 3)
  assert.equal(h.inFlight(), 0, 'every slot released')
})

bothEngines('#1081 a 50-domain import cannot take the next shared slot from an interactive search', async ({ db }) => {
  const { job } = await seed(db)
  const at = Math.floor(Date.now() / 1000)
  for (let i = 0; i < 50; i++) {
    const id = await job(A)
    await db.run('UPDATE scan_jobs SET csv_domain = ?, created_at = ? WHERE id = ?', ['example' + i + '.test', at - 60, id])
  }
  const worker = harness(db, 1)
  const releases: (() => void)[] = []
  const picked: string[] = []
  const kick = () => kickSharedScanQueue({ ...worker.deps(async j => {
    picked.push(j.user_id)
    await new Promise<void>(resolve => releases.push(resolve))
    return (await finishJob(db, j, { status: 'done', error: null })).owned ? 'done' : 'failed'
  }), perTenantInFlight: scanPerTenantLimit({}) })
  const timeline = async () => db.get<{ user_id: string; created_at: number; claimed_at: number }>(
    "SELECT user_id, created_at, claimed_at FROM scan_jobs WHERE status = 'running'")
  try {
    await kick()
    await until(() => releases.length === 1)
    const importer = await timeline()
    assert.equal(importer?.user_id, A)
    const interactive = await job(B)
    await kick()
    assert.equal((await status(db, interactive)).status, 'pending')
    releases.shift()!()
    await until(() => worker.inFlight() === 0)
    await kick()
    await until(() => releases.length === 1)
    const next = await timeline()
    assert.equal(next?.user_id, B)
    assert.deepEqual(picked, [A, B])
    assert.ok(importer && next)
    assert.ok(next.claimed_at >= next.created_at && next.claimed_at - next.created_at < 300)
    assert.equal(Number((await db.get<{ n: number }>(
      "SELECT count(*) AS n FROM scan_jobs WHERE user_id = ? AND status = 'pending'", [A]))?.n), 49)
    console.log('#1081 isolated queue', db.kind, JSON.stringify({
      csv: [importer.created_at, importer.claimed_at], interactive: [next.created_at, next.claimed_at], csv_waiting: 49,
    }))
  } finally {
    for (const release of releases) release()
    await until(() => worker.inFlight() === 0)
  }
  assert.deepEqual(worker.crashed, [])
})

bothEngines('run slots bound how many scans one instance takes per kick; the rest stay queued for the next kick or instance', async ({ db }) => {
  const { job } = await seed(db)
  for (let i = 0; i < 5; i++) await job(A)
  const h = harness(db, 2)
  const gate: (() => void)[] = []
  await kickSharedScanQueue({ ...h.deps(j => new Promise(res => gate.push(() => { h.ran.push(j.id); res('done') }))), perTenantInFlight: 8 })
  assert.equal(h.inFlight(), 2)
  assert.equal(await new DbQueue(db).depth({ status: 'claimed' }), 2)
  assert.equal(await new DbQueue(db).depth({ status: 'pending' }), 3)
  for (const g of gate) g()
  await until(() => h.inFlight() === 0) // the items settle asynchronously (a Postgres round trip each)
  assert.equal(await new DbQueue(db).depth({ status: 'done' }), 2)
})

bothEngines('a scan cancelled while queued completes its item without running; a live attempt elsewhere is not bound twice', async ({ db }) => {
  const { job } = await seed(db)
  const cancelled = await job(A), live = await job(B)
  const q = new DbQueue(db)
  // mirrored before the cancellation
  await mirrorScans(db, q, Math.floor(Date.now() / 1000))
  assert.deepEqual([(await q.get(cancelled))!.status, (await q.get(live))!.status], ['pending', 'pending'])
  await db.run("UPDATE scan_jobs SET status = 'running', attempts = 1, claimed_at = ? WHERE id IN (?, ?)", [Math.floor(Date.now() / 1000), cancelled, live])
  await db.run("UPDATE scan_jobs SET status = 'failed', error = 'cancelled', claimed_at = NULL WHERE id = ?", [cancelled])
  const h = harness(db)
  await kickSharedScanQueue(h.deps()); await until(() => h.inFlight() === 0)
  assert.deepEqual(h.ran, [], 'nothing ran')
  assert.equal((await q.get(cancelled))!.status, 'done', 'a finished scan needs no run: its item completes')
  assert.equal((await q.get(live))!.status, 'pending', 'a fresh running row is a live attempt: released for a retry')
  assert.deepEqual([(await status(db, live)).status, (await status(db, live)).attempts], ['running', 1], 'and left alone')
})

bothEngines('a scan whose worker died (running past the lease) is taken over as the next attempt', async ({ db }) => {
  const { job } = await seed(db)
  const id = await job(A)
  await db.run("UPDATE scan_jobs SET status = 'running', attempts = 1, claimed_at = ? WHERE id = ?", [Math.floor(Date.now() / 1000) - LEASE - 5, id])
  const h = harness(db)
  await kickSharedScanQueue(h.deps()); await until(() => h.inFlight() === 0)
  assert.deepEqual(h.ran, [`${id}@2`])
  assert.deepEqual([(await status(db, id)).status, (await status(db, id)).attempts], ['done', 2])
})

// Review on #301: a stale reclaim must respect the retry cap exactly as the legacy reaper does (reapStaleJobs): at
// MAX_ATTEMPTS (3) the scan fails as 'timeout' and is never run a fourth time; below it, it runs as the next attempt.
for (const withItem of [false, true]) {
  bothEngines(`retry cap: a stale scan at attempt 3 fails as timeout and never runs as attempt 4; at attempt 2 it runs as attempt 3 (${withItem ? 'its queue item claimed by the dead instance' : 'no queue item yet'})`, async ({ db }) => {
    const { job } = await seed(db)
    const atCap = await job(A), below = await job(B)
    const q = new DbQueue(db)
    const now = Math.floor(Date.now() / 1000)
    if (withItem) {
      // mirrored and claimed by an instance that then died: the claims' leases have run out
      await mirrorScans(db, q, Math.floor(Date.now() / 1000))
      for (let i = 0; i < 2; i++) assert.ok(await q.claim({ kinds: ['scan'], leaseSeconds: LEASE, perTenantInFlight: 9, maxInFlight: 9 }))
      await db.run("UPDATE work_queue SET lease_expires_at = ? WHERE status = 'claimed'", [now - 5])
    }
    for (const [id, attempts] of [[atCap, 3], [below, 2]] as const) await db.run("UPDATE scan_jobs SET status = 'running', attempts = ?, claimed_at = ? WHERE id = ?", [attempts, now - LEASE - 5, id])
    const h = harness(db)
    // an expired claim is reaped by the next claim and goes back to pending after the queue's retry backoff
    // (DEFAULT_BACKOFF): one kick reaps it, the next one after the backoff runs it
    const later = withItem ? { now: () => Math.floor(Date.now() / 1000) + 7200 } : {}
    if (withItem) { await kickSharedScanQueue({ ...h.deps(), now: () => Math.floor(Date.now() / 1000) + 3600 }); await until(() => h.inFlight() === 0); assert.deepEqual(h.ran, []) }
    await kickSharedScanQueue({ ...h.deps(), ...later }); await until(() => h.inFlight() === 0)
    assert.deepEqual(h.ran, [`${below}@3`], 'only the scan below the cap ran, as attempt 3')
    const capped = await db.get<{ status: string; error: string; attempts: number; claimed_at: number | null; finished_at: number | null }>('SELECT status, error, attempts, claimed_at, finished_at FROM scan_jobs WHERE id = ?', [atCap])
    assert.deepEqual({ ...capped!, attempts: Number(capped!.attempts), finished_at: capped!.finished_at !== null }, { status: 'failed', error: 'timeout', attempts: 3, claimed_at: null, finished_at: true }, 'the legacy reaper\'s outcome')
    assert.deepEqual([(await status(db, below)).status, (await status(db, below)).attempts], ['done', 3])
    // a second kick changes nothing: the capped scan stays failed, never attempt 4
    await kickSharedScanQueue({ ...h.deps(), ...later }); await until(() => h.inFlight() === 0)
    assert.equal(h.ran.length, 1)
    assert.equal((await status(db, atCap)).attempts, 3)
    const item = await q.get(atCap)
    if (withItem) assert.equal(item!.status, 'done', 'its queue item is settled without running')
    else assert.equal(item, undefined, 'a failed scan is never mirrored')
  })
}

bothEngines('a crash fails the item (not retried) and goes to onCrash; a retry outcome puts the item back; a scan pending again after a terminal item is re-enqueued', async ({ db }) => {
  const { job } = await seed(db)
  const boom = await job(A)
  const h = harness(db)
  await kickSharedScanQueue(h.deps(async () => { throw new Error('escaped runJob') })); await until(() => h.inFlight() === 0)
  assert.deepEqual(h.crashed, [boom])
  const q = new DbQueue(db)
  assert.deepEqual([(await q.get(boom))!.status, (await q.get(boom))!.lastError], ['failed', 'executor_failed'])
  // the runner put the scan back to pending (a retryable failure): the dead item is retired and a new one enqueued
  await db.run("UPDATE scan_jobs SET status = 'pending', claimed_at = NULL WHERE id = ?", [boom])
  await kickSharedScanQueue(h.deps()); await until(() => h.inFlight() === 0)
  assert.deepEqual(h.ran, [`${boom}@2`])
  assert.equal((await q.get(boom))!.status, 'done')
  const again = await job(B)
  await kickSharedScanQueue(h.deps(async () => 'retry')); await until(() => h.inFlight() === 0)
  assert.deepEqual([(await q.get(again))!.status, (await q.get(again))!.lastError], ['pending', 'executor_retry'])
})

// #355: one tenant's backlog cannot hold every run slot. A has 6 scans queued first, B and C one each, 10 free slots, and
// every scan hangs (a slow provider). Without the per-tenant limit A would take 6 slots in queue order before B and C.
bothEngines('per-tenant limit: a backlogged tenant holds at most SCAN_PER_TENANT_MAX claims, every other tenant is served in the same kick, and a settled claim frees its tenant for the next', async ({ db }) => {
  const { job } = await seed(db)
  await db.run("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at, created_at) VALUES (?, 'anthropic', 'x', '1234', 1, 1)", [NOKEY])
  const aJobs: string[] = []
  for (let i = 0; i < 6; i++) aJobs.push(await job(A))
  const b = await job(B), c = await job(NOKEY)
  const h = harness(db, 10)
  const gate = new Map<string, () => void>()
  const hang = (j: ClaimedScan) => new Promise<'done'>(res => gate.set(j.id, () => { h.ran.push(j.id); void finishJob(db, j, { status: 'done', error: null }).then(() => res('done')) }))
  const q = new DbQueue(db)
  const claimedBy = async (t: string) => Number((await db.get<{ c: number }>("SELECT count(*) AS c FROM work_queue WHERE tenant_id = ? AND status = 'claimed'", [t]))!.c)
  await kickSharedScanQueue(h.deps(hang))
  assert.deepEqual([await claimedBy(A), await claimedBy(B), await claimedBy(NOKEY)], [1, 1, 1], 'A one claim; B and C served in the same kick')
  assert.equal(h.inFlight(), 3)
  assert.deepEqual([(await status(db, b)).status, (await status(db, c)).status], ['running', 'running'])
  assert.equal(await q.depth({ tenantId: A, status: 'pending' }), 5, "A's backlog waits")
  // a second kick (another instance, or the next tick) takes nothing more of A while its claim is live
  await kickSharedScanQueue(h.deps(hang))
  assert.equal(await claimedBy(A), 1, 'the limit counts committed claims, so a second kick cannot exceed it')
  // A's scan settles: its next one is claimed by the next kick
  const firstA = aJobs.find(id => gate.has(id))!
  gate.get(firstA)!(); await until(() => h.inFlight() === 2)
  await kickSharedScanQueue(h.deps(hang))
  assert.equal(await claimedBy(A), 1)
  assert.equal(await q.depth({ tenantId: A, status: 'done' }), 1)
  // with the limit raised to 2, A takes a second slot: the limit, not the queue order, is what bounds it
  await kickSharedScanQueue({ ...h.deps(hang), perTenantInFlight: 2 })
  assert.equal(await claimedBy(A), 2)
  for (const g of gate.values()) g()
  await until(() => h.inFlight() === 0)
})

bothEngines("an item whose tenant is not the scan's owner binds nothing and completes; the scan is re-mirrored under its owner and run once as its owner's", async ({ db }) => {
  const { job } = await seed(db)
  const b = await job(B)
  const q = new DbQueue(db)
  await q.enqueue({ id: b, tenantId: A, kind: 'scan' }) // corrupted: B's scan id under A
  const h = harness(db)
  await kickSharedScanQueue(h.deps()); await until(() => h.inFlight() === 0)
  assert.deepEqual(h.ran, [], 'not run under the wrong tenant')
  assert.deepEqual([(await status(db, b)).status, (await status(db, b)).attempts], ['pending', 0], "B's row untouched")
  assert.equal((await q.get(b))!.status, 'done', 'the wrong item completes')
  await kickSharedScanQueue(h.deps()); await until(() => h.inFlight() === 0)
  assert.deepEqual(h.ran, [`${b}@1`], 'next kick: re-mirrored under B, run once')
  assert.deepEqual([(await q.get(b))!.tenantId, (await q.get(b))!.status], [B, 'done'])
})

bothEngines('the scan lane: runtime-worker claims of the same tenant never count against its scan limit', async ({ db }) => {
  const { job } = await seed(db)
  const a = await job(A)
  const q = new DbQueue(db)
  await q.enqueue({ id: 'w1', tenantId: A, kind: 'text-stats' })
  assert.ok(await q.claim({ kinds: ['text-stats'], lane: true, perTenantInFlight: 1, maxInFlight: 2 }), 'a worker item of A is claimed')
  const h = harness(db)
  await kickSharedScanQueue(h.deps()); await until(() => h.inFlight() === 0)
  assert.deepEqual(h.ran, [`${a}@1`], "A's scan still ran: the worker claim is in another lane")
  assert.equal((await q.get('w1'))!.status, 'claimed', 'and the worker item is untouched')
})

test('#2328 kickRunner recognizes a missing scan on its own SQLite handle without claiming or running it', async () => {
  const { kickRunner } = await import('../lib/scan/runner.ts')
  const raw = new Database(':memory:')
  const previous = process.env.DAZL_SCAN_SHARED_QUEUE, url = process.env.DATABASE_URL
  try {
    migrateAllSqlite(raw)
    const q = new DbQueue(sqliteDb(raw))
    await q.enqueue({ id: 'removed', tenantId: A, kind: 'scan' })
    process.env.DAZL_SCAN_SHARED_QUEUE = '1'
    delete process.env.DATABASE_URL
    await kickRunner(raw)
    const item = await q.get('removed')
    assert.equal(item?.status, 'done')
    assert.equal(item?.attempts, 0)
  } finally {
    if (previous === undefined) delete process.env.DAZL_SCAN_SHARED_QUEUE
    else process.env.DAZL_SCAN_SHARED_QUEUE = previous
    if (url !== undefined) process.env.DATABASE_URL = url
    raw.close()
  }
})

test('kickRunner: with DAZL_SCAN_SHARED_QUEUE unset (the default) the legacy claimer runs and the work queue is never touched; with it 1, it claims through the work queue on its own SQLite handle (the real runner, its crash path)', async () => {
  const { kickRunner } = await import('../lib/scan/runner.ts')
  const { saveKey } = await import('../lib/llm/key-store.ts')
  const run = async (flag: boolean) => {
    const raw = new Database(':memory:'); migrateAllSqlite(raw)
    const master = randomBytes(32); saveKey(raw, A, 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
    const id = await createJob(sqliteDb(raw), A, { business_name: 'Co', industry: 'dental', location: 'Toronto' })
    const providers = { anthropic: { research: async () => { throw new Error('provider must not be reached') } } } as never
    const restore = setErrorSinks([])
    delete process.env.DAZL_SCAN_SHARED_QUEUE
    if (flag) { process.env.DAZL_SCAN_SHARED_QUEUE = '1'; setDb({ kind: 'sqlite' } as unknown as Db) } // a trap: the queue must be this handle, not getDb()
    try {
      // the job's clock throws before runJob's own try: a crash, so no provider call and no network
      await kickRunner(raw, { providers, master, score: false, jobBudgetMs: 60_000, clock: () => { throw new Error('clock broke') } })
      await flush()
    } finally { restore(); delete process.env.DAZL_SCAN_SHARED_QUEUE; setDb(null) }
    const job = raw.prepare('SELECT status, error, attempts FROM scan_jobs WHERE id = ?').get(id)
    const items = raw.prepare('SELECT id, status, last_error FROM work_queue').all()
    raw.close()
    return { id, job, items }
  }
  const on = await run(true)
  assert.deepEqual(on.job, { status: 'failed', error: 'crashed', attempts: 1 })
  assert.deepEqual(on.items, [{ id: on.id, status: 'failed', last_error: 'executor_failed' }], 'claimed through the queue')
  const off = await run(false)
  assert.deepEqual(off.job, { status: 'failed', error: 'crashed', attempts: 1 }, 'default: the legacy claimer ran it the same way')
  assert.deepEqual(off.items, [], 'default (unset): the work queue is never touched')
})

bothEngines('#1081 a status poll and a tick cannot both spend the last scan slot while a CSV job binds', async ({ db }) => {
  const { job } = await seed(db)
  // The first import worker is still waiting for the scan_jobs UPDATE. A
  // different tenant starts an interactive search and its poll kicks the queue.
  for (let i = 0; i < 50; i++) {
    await db.run('UPDATE scan_jobs SET csv_domain = ? WHERE id = ?', [`office${i}.test`, await job(A)])
  }
  const h = harness(db, 1)
  let binding = false, resume!: () => void, complete!: () => void
  const wait = new Promise<void>(resolve => { resume = resolve })
  const running = new Promise<void>(resolve => { complete = resolve })
  const deps = h.deps(async j => {
    h.ran.push(j.user_id)
    await running
    return (await finishJob(db, j, { status: 'done', error: null })).owned ? 'done' : 'failed'
  })
  const delayed: Db = { ...db, async get<T>(sql: string, params?: Parameters<Db['get']>[1]) {
    if (!binding && sql.startsWith('UPDATE scan_jobs')) { binding = true; await wait }
    return db.get<T>(sql, params)
  } }
  const tick = kickSharedScanQueue({ ...deps, domain: delayed })
  try {
    await until(() => binding)
    const interactive = await job(B)
    await kickSharedScanQueue(deps)
    resume()
    await tick
    assert.equal(h.inFlight(), 1, 'concurrent queue kicks exceeded the local process limit')
    assert.deepEqual(h.ran, [A])
    assert.equal((await status(db, interactive)).status, 'pending')
    assert.equal(await new DbQueue(db).depth({ status: 'claimed' }), 1)
    complete()
    await until(() => h.inFlight() === 0)
    await kickSharedScanQueue(deps)
    await until(() => h.inFlight() === 0)
    assert.deepEqual(h.ran, [A, B], 'the interactive tenant must get the next slot')
    assert.equal((await status(db, interactive)).attempts, 1)
  } finally {
    resume()
    complete()
    await tick
    await until(() => h.inFlight() === 0)
  }
})

bothEngines('#1081 an empty queue or a failed bind returns the reserved slot', async ({ db }) => {
  const h = harness(db, 1)
  await kickSharedScanQueue(h.deps())
  assert.equal(h.inFlight(), 0)
  const { job } = await seed(db)
  await job(A)
  const broken: Db = { ...db, async get<T>(sql: string, params?: Parameters<Db['get']>[1]) {
    if (sql.startsWith('UPDATE scan_jobs')) throw new Error('bind unavailable')
    return db.get<T>(sql, params)
  } }
  await assert.rejects(kickSharedScanQueue({ ...h.deps(), domain: broken }), /bind unavailable/)
  assert.equal(h.inFlight(), 0)
  assert.deepEqual(h.ran, [])
  await job(B)
  await kickSharedScanQueue(h.deps())
  await until(() => h.inFlight() === 0)
  assert.equal(h.ran.length, 1)
})
