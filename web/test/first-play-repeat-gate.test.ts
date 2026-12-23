import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { register } from 'node:module'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { setDb, sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createQueryJob } from '../lib/scan/store-db.ts'
import { setScanDb, trapScanDb } from './helpers/tenant-route-db.ts'

register('./helpers/tenant-route-loader.mjs', import.meta.url)
const { NextRequest } = await import('next/server')
const { POST: tick } = await import('../app/api/internal/tick/route.ts')

const now = Date.parse('2026-12-01T15:10:00Z')
const tenant = 'a'.repeat(32)

type Watch = { id: string; user_id: string; active: number; next_run_at: number }

async function firstPlayFixture(t: TestContext, setting: string | undefined) {
  const secret = randomUUID()
  const previous = new Map<string, string | undefined>()
  for (const [name, value] of Object.entries({
    AUTOPILOT_TICK_SECRET: secret,
    DAZL_FIRST_PLAY_REPEAT: setting,
    DAZL_SCAN_SHARED_QUEUE: '0',
  })) {
    previous.set(name, process.env[name])
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  const raw = new Database(':memory:')
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    trapScanDb()
    setDb(null)
    raw.close()
  })
  migrateAllSqlite(raw)
  setScanDb(raw)
  t.mock.timers.enable({ apis: ['Date'], now })

  const db = sqliteDb(raw)
  // The account row satisfies the stored shape without a mailbox or any authentication material.
  await db.run("INSERT INTO users (id, email, password_hash, salt) VALUES (?, '', '', '')", [tenant])
  const query = 'Independent firms'
  const jobId = await createQueryJob(db, tenant, { query, icp: JSON.stringify({ summary: query }) }, now / 1000 - 360)
  await db.run("UPDATE scan_jobs SET status = 'running' WHERE id = ?", [jobId])
  await db.run("UPDATE scan_jobs SET status = 'done', finished_at = ? WHERE id = ?", [now / 1000 - 60, jobId])

  return async (step: string) => {
    const response = await tick(new NextRequest('http://localhost/api/internal/tick', {
      method: 'POST', headers: { authorization: `Bearer ${secret}` },
    }))
    assert.equal(response.status, 200)
    const result = await response.json() as { ok?: boolean; run?: string; first_play_repeats?: number }
    assert.equal(result.ok, true)
    assert.equal(typeof result.run, 'string', 'the scheduler completed a tick rather than skipping it')
    const watches = await db.all<Watch>('SELECT id, user_id, active, next_run_at FROM watches')
    const job = await db.get<{ watch_id: string | null }>('SELECT watch_id FROM scan_jobs WHERE id = ?', [jobId])
    assert.ok(job, 'the completed first search is still stored')
    const watch = watches[0]
    const state = {
      repeats: result.first_play_repeats,
      watches: watches.length,
      linked: job.watch_id !== null,
      ownWatchLinked: !!watch && watch.user_id === tenant && job.watch_id === watch.id,
      active: watch?.active === 1,
      future: !!watch && watch.next_run_at > Date.now() / 1000,
      jobs: (await db.get<{ n: number }>('SELECT count(*) AS n FROM scan_jobs'))?.n,
    }
    t.diagnostic(`${step}: ${JSON.stringify(state)}`)
    return { state, watch }
  }
}

for (const [label, value] of [
  ['unset', undefined], ['empty', ''], ['0', '0'], ['2', '2'], ['true', 'true'], ['uppercase true', 'TRUE'],
  ['yes', 'yes'], ['on', 'on'], ['enabled', 'enabled'], ['01', '01'], ['space-prefixed 1', ' 1'],
  ['space-suffixed 1', '1 '], ['newline-suffixed 1', '1\n'],
] as const) {
  test(`#1042 #1571: first-play repeat stays off when DAZL_FIRST_PLAY_REPEAT is ${label}`, async t => {
    const runTick = await firstPlayFixture(t, value)
    assert.deepEqual((await runTick('tick')).state, {
      repeats: 0, watches: 0, linked: false, ownWatchLinked: false, active: false, future: false, jobs: 1,
    })
  })
}

test('#1042 #1571: exact first-play opt-in schedules one future watch and does not enroll again', async t => {
  const runTick = await firstPlayFixture(t, '1')
  const first = await runTick('first tick')
  assert.deepEqual(first.state, {
    repeats: 1, watches: 1, linked: true, ownWatchLinked: true, active: true, future: true, jobs: 1,
  })

  t.mock.timers.tick(60_000)
  const next = await runTick('next tick')
  assert.deepEqual(next.state, {
    repeats: 0, watches: 1, linked: true, ownWatchLinked: true, active: true, future: true, jobs: 1,
  })
  const unchanged = first.watch?.id === next.watch?.id && first.watch?.next_run_at === next.watch?.next_run_at
  t.diagnostic(`next tick kept the same watch and schedule: ${unchanged}`)
  assert.ok(unchanged, 'the next tick neither replaced nor rescheduled the watch')
})
