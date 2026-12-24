// The two reads behind "Show older searches" on Past scans, through the routes the Leads page calls: GET /api/scan/jobs?before=<id>
// lists the searches older than that one, and GET /api/campaigns?view=history&before=<same id> gives those very searches'
// current counts, so an older card shows its leads as they stand now. Synthetic accounts and rows only; no network.
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createJob, migrateScan } from '../lib/scan/store.ts'
import { setScanDb, setUser } from './helpers/tenant-route-db.ts'

register('./helpers/tenant-route-loader.mjs', import.meta.url)
const { GET: jobsRoute } = await import('../app/api/scan/jobs/route.ts')
const { GET: campaignsRoute } = await import('../app/api/campaigns/route.ts')
const { NextRequest } = await import('next/server')

function store(count: number) {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  migrateScan(db)
  const ids: string[] = []
  for (let i = 0; i < count; i++) {
    const id = createJob(db, 'A', { business_name: 'Example', industry: 'test', location: 'test' })
    db.prepare("UPDATE scan_jobs SET query = ?, created_at = ?, status = 'running' WHERE id = ?").run(`Example search ${i}`, 1_000 + i, id)
    db.prepare("UPDATE scan_jobs SET status = 'done', verified = 0, needs_review = 0, dropped = 0 WHERE id = ?").run(id)
    ids.push(id)
  }
  setScanDb(db)
  return ids
}
const read = async (route: (req: InstanceType<typeof NextRequest>) => Promise<Response>, path: string) => {
  const res = await route(new NextRequest(`http://test${path}`))
  return { status: res.status, body: await res.json() }
}

test('Show older searches reads the searches past the newest 20 and the current counts of those very searches', async () => {
  const ids = store(25)
  setUser({ id: 'A', business_name: 'Example' })
  const first = await read(jobsRoute, '/api/scan/jobs')
  assert.deepEqual([first.body.jobs.length, first.body.more], [20, true])
  const last = first.body.jobs.at(-1).id
  const older = await read(jobsRoute, `/api/scan/jobs?before=${last}`)
  assert.deepEqual(older.body.jobs.map((j: { id: string }) => j.id), ids.slice(0, 5).reverse())
  assert.equal(older.body.more, false)

  const newest = await read(campaignsRoute, '/api/campaigns?view=history')
  assert.deepEqual(newest.body.campaigns.map((c: { id: string }) => c.id), ids.slice(5).reverse(), 'the first read covers the newest 20 only')
  const runs = await read(campaignsRoute, `/api/campaigns?view=history&before=${last}`)
  assert.equal(runs.status, 200)
  assert.deepEqual(runs.body.campaigns.map((c: { id: string }) => c.id), ids.slice(0, 5).reverse(), 'the older read covers the older page')
  for (const c of runs.body.campaigns) assert.ok(c.run?.label, `${c.id} has a current status to show`)
})

test('a cursor that is not a search id is refused, and another account reads nothing past one of these searches', async () => {
  const ids = store(25)
  setUser({ id: 'A', business_name: 'Example' })
  assert.equal((await read(jobsRoute, '/api/scan/jobs?before=nope')).status, 404)
  assert.equal((await read(campaignsRoute, '/api/campaigns?view=history&before=nope')).status, 404)
  setUser({ id: 'B', business_name: 'Other' })
  assert.deepEqual((await read(jobsRoute, `/api/scan/jobs?before=${ids[10]}`)).body.jobs, [])
  assert.deepEqual((await read(campaignsRoute, `/api/campaigns?view=history&before=${ids[10]}`)).body.campaigns, [])
  setUser(null)
  assert.equal((await read(campaignsRoute, `/api/campaigns?view=history&before=${ids[10]}`)).status, 401)
})
