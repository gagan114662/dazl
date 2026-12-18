// Offline only: a migrated database, real work queue, and a runner that only finishes a row.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { sqliteDb, type Db, type Param } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { DbQueue } from '../lib/queue/db.ts'
import { kickSharedScanQueue, mirrorScans, type ClaimedScan } from '../lib/queue/scan-claimer.ts'
import { finishJob } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

const LIVE = { live: true, build: 'live' }
const CANDIDATE = { live: false, build: 'candidate' }
const now = 1_800_000_000
function memory() {
  const raw = new Database(':memory:')
  migrateAllSqlite(raw)
  return sqliteDb(raw)
}

type Seed = { id: string; tenant: string; build: string | null }
async function seed(domain: Db, queue: Db, rows: Seed[], mirrored = true) {
  for (let i = 0; i < rows.length; i += 128) {
    const chunk = rows.slice(i, i + 128)
    await domain.run(
      `INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,funded_by,run_on,created_at) VALUES
         ${chunk.map(() => "(?,?,'Biz','test','test','pending','trial',?,?)").join(',')}`,
      chunk.flatMap((r, j) => [r.id, r.tenant, r.build, 1 + i + j]))
    if (mirrored) await queue.run(
      `INSERT INTO work_queue(id,tenant_id,kind,status,attempts,max_attempts,not_before,created_at) VALUES
         ${chunk.map(() => "(?,?,'scan','pending',0,3,1,?)").join(',')}`,
      chunk.flatMap((r, j) => [r.id, r.tenant, 1 + i + j]))
  }
}

function worker(domain: Db, queue: Db, role: typeof LIVE, slots = 1) {
  const ran: string[] = [], errors: unknown[] = []
  let active = 0, claimed = 0
  async function kick(time = now) {
    claimed = 0
    await kickSharedScanQueue({
      domain, queue, role, owner: role.build, now: () => time, log: () => {},
      slots: { available: () => claimed < slots, acquire: () => { active++; claimed++ }, release: () => { active-- } },
      run: async (job: ClaimedScan) => {
        ran.push(job.id)
        const result = await finishJob(domain, job, { status: 'done', error: null })
        assert.ok(result.owned)
        return 'done' as const
      },
      onCrash: (_job, error) => { errors.push(error) },
    })
    for (let i = 0; active && i < 2000; i++) await new Promise(r => setTimeout(r, 2))
    assert.equal(active, 0)
    assert.deepEqual(errors, [])
  }
  return { ran, kick }
}

const count = async (db: Db, sql: string) => Number((await db.get<{ n: string | number }>(sql))!.n)
async function untouched(queue: Db, domain: Db, total: number) {
  assert.equal(await count(queue, `SELECT count(*) AS n FROM work_queue WHERE id LIKE 'blocked-%'
    AND status='pending' AND attempts=0 AND not_before=1 AND claimed_at IS NULL AND claimed_by IS NULL
    AND lease_expires_at IS NULL AND claim_token IS NULL AND claim_log IS NULL AND last_error IS NULL`), total)
  assert.equal(await count(domain, "SELECT count(*) AS n FROM scan_jobs WHERE id LIKE 'blocked-%' AND status='pending' AND attempts=0 AND ran_on IS NULL"), total)
  assert.equal(await count(queue, "SELECT count(*) AS n FROM work_queue_meta WHERE k LIKE 't:blocked-%'"), 0)
}

for (const split of [false, true]) {
  bothEngines('#2328 a foreign scan holds its tenant slot only through its lease, split=' + split, async ({ db: queue }) => {
    const domain = split ? memory() : queue
    try {
      await seed(domain, queue, [
        { id: 'foreign', tenant: 'shared', build: 'candidate' },
        { id: 'ordinary', tenant: 'shared', build: null },
      ])
      const q = new DbQueue(queue)
      const claim = await q.claim({ kinds: ['scan'], lane: true, now, leaseSeconds: 60, owner: 'candidate' }, ['foreign'])
      assert.ok(claim)
      const before = await q.get('foreign')
      const live = worker(domain, queue, LIVE)
      await live.kick(now + 59)
      assert.deepEqual(live.ran, [], 'the fresh claim counts across releases')
      await live.kick(now + 60)
      assert.deepEqual(live.ran, ['ordinary'], 'a dead build no longer consumes the tenant slot')
      assert.deepEqual(await q.get('foreign'), before, 'no foreign retry, token release or attempt')
    } finally { if (split) await domain.close() }
  })

  bothEngines('#2328 missing scans are retired only on the complete store, split=' + split, async ({ db: queue }) => {
    const domain = split ? memory() : queue
    try {
      const q = new DbQueue(queue)
      for (const id of ['absent', 'expired', 'fresh']) await q.enqueue({ kind: 'scan', tenantId: id, id, now, dedupeKey: id })
      for (const [id, leaseSeconds] of [['expired', 60], ['fresh', 61]] as const) {
        assert.ok(await q.claim({ kinds: ['scan'], lane: true, now, leaseSeconds }, [id]))
      }
      await seed(domain, queue, [{ id: 'other-build', tenant: 'other', build: 'candidate' }])
      const before = await queue.all('SELECT * FROM work_queue ORDER BY id')
      const live = worker(domain, queue, LIVE)
      await live.kick(now + 60)
      assert.deepEqual(live.ran, [])
      if (split) {
        assert.deepEqual(await queue.all('SELECT * FROM work_queue ORDER BY id'), before, 'an absent local scan may be active elsewhere')
      } else {
        assert.equal(await count(queue, `SELECT count(*) AS n FROM work_queue WHERE id IN ('absent','expired') AND status='done'
          AND claim_token IS NULL AND claimed_at IS NULL AND lease_expires_at IS NULL AND dedupe_key IS NULL`), 2)
        assert.equal((await q.get('absent'))?.attempts, 0)
        assert.equal((await q.get('expired'))?.attempts, 1)
        assert.equal((await q.get('fresh'))?.status, 'claimed')
        assert.equal((await q.get('other-build'))?.status, 'pending', 'role-filtered scans are not orphans')
      }
    } finally { if (split) await domain.close() }
  })

  bothEngines('#2328 deep queues in both directions, split=' + split, async ({ db: queue }) => {
    const domain = split ? memory() : queue
    try {
      for (const role of [CANDIDATE, LIVE]) {
        let size = 0
        for (const depth of [500, 501, 510, 4096]) {
          const more = Array.from({ length: depth - size }, (_, j) => {
            const i = size + j, id = 'blocked-' + i
            return { id, tenant: id, build: role.live ? (i % 2 ? 'candidate' : 'previous') : (i % 2 ? 'previous' : null) }
          })
          await seed(domain, queue, more)
          size = depth
          const w = worker(domain, queue, role)
          for (let i = 0; i < 3; i++) await w.kick(now + i * 4000)
          assert.deepEqual(w.ran, [])
          await untouched(queue, domain, depth)
          assert.equal(await count(queue, "SELECT COALESCE(MAX(v),0) AS n FROM work_queue_meta WHERE k='token'"), 0)
        }
        const own = { id: 'mine', tenant: 'mine', build: role.live ? null : role.build }
        await seed(domain, queue, [own], false)
        const one = worker(domain, queue, role), two = worker(domain, queue, role)
        await Promise.all([one.kick(), two.kick()])
        assert.deepEqual([...one.ran, ...two.ran], ['mine'], 'eligible item behind the backlog is run once')
        assert.equal((await new DbQueue(queue).get('mine'))?.attempts, 1)
        await untouched(queue, domain, size)
        await queue.run('DELETE FROM work_queue')
        await queue.run('DELETE FROM work_queue_meta')
        await domain.run('DELETE FROM scan_jobs')
      }
    } finally { if (split) await domain.close() }
  })

  bothEngines('#2328 two builds, live handoff and concurrent owners, split=' + split, async ({ db: queue }) => {
    const domain = split ? memory() : queue
    try {
      await seed(domain, queue, [
        { id: 'first', tenant: 'ordinary', build: null }, { id: 'second', tenant: 'ordinary', build: null },
        { id: 'gate', tenant: 'tagged', build: 'candidate' }, { id: 'old', tenant: 'previous', build: 'live' },
      ])
      const candidate = worker(domain, queue, CANDIDATE), old = worker(domain, queue, LIVE)
      await Promise.all([candidate.kick(), old.kick()])
      assert.deepEqual(candidate.ran, ['gate'])
      assert.deepEqual(old.ran, ['first'])
      const promoted = worker(domain, queue, { ...CANDIDATE, live: true })
      const rollback = worker(domain, queue, { ...LIVE, live: false })
      await Promise.all([promoted.kick(), rollback.kick()])
      assert.deepEqual(promoted.ran, ['second'])
      assert.deepEqual(rollback.ran, ['old'])
      assert.equal(await count(queue, "SELECT count(*) AS n FROM work_queue WHERE status='done' AND attempts=1"), 4)
      assert.equal(await count(domain, "SELECT count(*) AS n FROM scan_jobs WHERE status='done' AND attempts=1"), 4)
    } finally { if (split) await domain.close() }
  })
}

bothEngines('#2328 the global lane limit also counts only fresh foreign leases', async ({ db }) => {
  const q = new DbQueue(db)
  for (const id of ['previous', 'next']) await q.enqueue({ id, tenantId: id, kind: 'scan', now })
  const options = { kinds: ['scan'], lane: true, maxInFlight: 1, leaseSeconds: 60 }
  assert.ok(await q.claim({ ...options, now }, ['previous']))
  const before = await q.get('previous')
  assert.equal(await q.claim({ ...options, now: now + 59 }, ['next']), null)
  assert.equal((await q.claim({ ...options, now: now + 60 }, ['next']))?.item.id, 'next')
  assert.deepEqual(await q.get('previous'), before)
})

bothEngines('#2323 fair service, durable continuation, concurrent mirrors and a missing item after an existing prefix', async ({ db: queue }) => {
  const domain = memory()
  try {
    await seed(domain, queue, Array.from({ length: 1000 }, (_, i) => ({ id: 'big-' + i, tenant: 'big', build: null })))
    await queue.run("DELETE FROM work_queue WHERE id='big-978'")
    await seed(domain, queue, [{ id: 'small', tenant: 'small', build: null }], false)
    const run = worker(domain, queue, LIVE, 2)
    await run.kick()
    assert.deepEqual(run.ran, ['big-0', 'small'], 'small tenant is visible even outside a full first page')
    // Recreate the queue object between passes, as after a restart.
    for (let i = 0; i < 18; i++) await Promise.all([mirrorScans(domain, new DbQueue(queue), now), mirrorScans(domain, new DbQueue(queue), now)])
    assert.equal((await new DbQueue(queue).get('big-978'))?.status, 'pending')
    assert.equal(await count(queue, "SELECT count(*) AS n FROM work_queue WHERE status='done' AND attempts=1"), 2)
    assert.equal(await count(queue, "SELECT count(*) AS n FROM work_queue WHERE status='pending' AND attempts=0"), 999)
  } finally { await domain.close() }
})

test('#2323 bounded database reads at 10, 1,000 and 10,000 mirrored scans, no mirror without a slot', async () => {
  const db = memory()
  let reads = 0, rows = 0
  const counted: Db = {
    ...db,
    async all<T>(sql: string, params?: Param[]) {
      const batch = await db.all<T>(sql, params)
      rows += batch.length; reads++
      return batch
    },
    async get<T>(sql: string, params?: Param[]) { reads++; rows++; return db.get<T>(sql, params) },
  }
  let size = 0
  try {
    for (const depth of [10, 1000, 10000]) {
      await seed(db, db, Array.from({ length: depth - size }, (_, j) => ({ id: 'scan-' + (size + j), tenant: 't' + j % 10, build: null })))
      size = depth
      reads = 0; rows = 0
      assert.equal(await mirrorScans(counted, new DbQueue(counted), now), 0)
      assert.ok(reads <= 5 && rows <= 260, 'reads=' + reads + ' rows=' + rows)
    }
    await seed(db, db, [{ id: 'no-slot', tenant: 'other', build: null }], false)
    await worker(db, db, LIVE, 0).kick()
    assert.equal(await new DbQueue(db).get('no-slot'), undefined)
  } finally { await db.close() }
})

bothEngines('#2328 terminal cleanup passes a live-only prefix, without claiming it or stealing a live lease', async ({ db: queue }) => {
  const domain = memory()
  try {
    await seed(domain, queue, Array.from({ length: 160 }, (_, i) => ({ id: 'blocked-' + i, tenant: 'blocked-' + i, build: null })))
    await seed(domain, queue, [
      { id: 'z-cancelled', tenant: 'cancelled', build: 'candidate' },
      { id: 'z-leased', tenant: 'leased', build: 'candidate' },
      { id: 'z-foreign', tenant: 'other', build: 'previous' },
    ])
    await domain.run("UPDATE scan_jobs SET status='running',attempts=1,claimed_at=? WHERE id LIKE 'z-%'", [now])
    await domain.run("UPDATE scan_jobs SET status='failed',error='cancelled',claimed_at=NULL WHERE id LIKE 'z-%'")
    await queue.run("UPDATE work_queue SET status='claimed',claim_token=900,claimed_at=?,lease_expires_at=?,attempts=1 WHERE id='z-leased'", [now, now+100])
    const q = new DbQueue(queue)
    for (let i = 0; i < 3; i++) await worker(domain, queue, CANDIDATE).kick()
    assert.equal((await q.get('z-cancelled'))?.status, 'done')
    assert.equal((await q.get('z-cancelled'))?.attempts, 0)
    assert.equal((await q.get('z-foreign'))?.status, 'pending')
    assert.equal((await q.get('z-leased'))?.status, 'claimed')
    await untouched(queue, domain, 160)
  } finally { await domain.close() }
})
