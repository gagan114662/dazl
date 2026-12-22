// A running search reports in before its first lead: how many companies it found, how many it is checking, and their names.
import test from 'node:test'
import assert from 'node:assert/strict'
import { LiveProgressTracker, liveProgressLine, parseLiveProgress, type LiveProgress } from '../lib/scan/live-progress.ts'
import { bindPendingScan, handBackScanStep } from '../lib/scan/lifecycle-sql.ts'
import { SourceRunLedger } from '../lib/scan/source-runs.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { MAX_ATTEMPTS } from '../lib/scan/store.ts'
import { createQueryJob, finishJob } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

test('the tracker counts found, checking and confirmed, and lists only companies still being checked or waiting', async () => {
  const said: LiveProgress[] = []
  const t = new LiveProgressTracker(p => { said.push(p) })
  await t.found(['A Offices', 'B Offices', 'C Offices'])
  assert.deepEqual(said.at(-1), { found: 3, checking: 0, confirmed: 0, companies: [{ name: 'A Offices', state: 'waiting' }, { name: 'B Offices', state: 'waiting' }, { name: 'C Offices', state: 'waiting' }] })
  await t.checking('B Offices')
  assert.deepEqual(said.at(-1)!.companies[0], { name: 'B Offices', state: 'checking' }, 'the one being checked comes first')
  await t.done('B Offices', true); await t.checking('A Offices'); await t.done('A Offices', false)
  assert.deepEqual(said.at(-1), { found: 3, checking: 0, confirmed: 1, companies: [{ name: 'C Offices', state: 'waiting' }] }, 'a confirmed company is a lead and a ruled-out one is gone: neither stays in the list')
  await t.found(['C Offices'])
  assert.equal(said.at(-1)!.found, 3, 'a company found twice is counted once')
})
test('a failed progress write does not interrupt the next candidate observation', async () => {
  const written: LiveProgress[] = []
  const tracker = new LiveProgressTracker(progress => {
    if (!progress.checking) throw new Error('store is busy')
    written.push(progress)
  })
  await tracker.found(['Alderbrook Joinery'])
  await tracker.checking('Alderbrook Joinery')
  assert.deepEqual(written, [{ found: 1, checking: 1, confirmed: 0, companies: [{ name: 'Alderbrook Joinery', state: 'checking' }] }])
})
test('the line reads like a person reporting in, and says nothing before a company is found', () => {
  assert.equal(liveProgressLine(null), null)
  assert.equal(liveProgressLine({ found: 0, checking: 0, confirmed: 0, companies: [] }), null)
  assert.equal(liveProgressLine({ found: 14, checking: 6, confirmed: 0, companies: [] }), 'Found 14 companies, checking proof on 6...')
  assert.equal(liveProgressLine({ found: 1, checking: 1, confirmed: 0, companies: [] }), 'Found 1 company, checking proof on 1...')
  assert.equal(liveProgressLine({ found: 20, checking: 3, confirmed: 5, companies: [] }), 'Found 20 companies, checking proof on 3, 5 confirmed so far...')
  assert.equal(liveProgressLine({ found: 20, checking: 0, confirmed: 5, companies: [] }), 'Found 20 companies, 5 confirmed so far.')
})
test('stored progress is read back only when it is well formed', () => {
  const p = { found: 2, checking: 1, confirmed: 0, companies: [{ name: 'A Offices', state: 'checking' }, { name: 'B Offices', state: 'waiting' }] }
  assert.deepEqual(parseLiveProgress(JSON.stringify(p)), p)
  for (const bad of [null, '', 'not json', '[]', JSON.stringify({ found: -1, checking: 0, confirmed: 0, companies: [] }), JSON.stringify({ found: 1, checking: 0, confirmed: 0 })]) assert.equal(parseLiveProgress(bad), null)
  assert.deepEqual(parseLiveProgress(JSON.stringify({ ...p, companies: [{ name: 'A', state: 'confirmed' }, { name: 5, state: 'waiting' }] }))!.companies, [], 'only companies still open are listed')
})

bothEngines('#2259: only the current workspace and running attempt can publish candidate progress', async ({ db }) => {
  const now = Math.floor(Date.now() / 1000)
  const owner = 'office-supplier', neighbor = 'industrial-supplier'
  const role = { live: true, build: null }
  const query = 'Find offices opening new locations near Oakville, Ontario'
  const id = await createQueryJob(db, owner, { query }, now)
  const first = await bindPendingScan(db, id, owner, role, now)
  assert.ok(first)
  assert.equal((await db.tx(t => handBackScanStep(t, first, MAX_ATTEMPTS, false, now + 1))).requeued, true)
  const retry = await bindPendingScan(db, id, owner, role, now + 1)
  assert.ok(retry)

  const firstWriter = new SourceRunLedger({ db, job: first })
  const wrongWorkspace = new SourceRunLedger({ db, job: { ...retry, user_id: neighbor } })
  const waiting: LiveProgress = { found: 1, checking: 0, confirmed: 0, companies: [{ name: 'Bronte Workspace', state: 'waiting' }] }
  const checking: LiveProgress = { found: 1, checking: 1, confirmed: 0, companies: [{ name: 'Bronte Workspace', state: 'checking' }] }
  const writer = new SourceRunLedger({ db, job: retry })
  const ownerStatus = () => readScanStatus(db, owner, id)
  await firstWriter.recordDiscoveryProgress(waiting)
  assert.equal((await ownerStatus())?.live, null, 'attempt one no longer holds the scan')
  await wrongWorkspace.recordDiscoveryProgress(waiting)
  assert.equal((await ownerStatus())?.live, null, 'the neighboring workspace cannot write the scan')
  await writer.recordDiscoveryProgress(checking)
  assert.deepEqual((await ownerStatus())?.live, checking)
  assert.equal(await readScanStatus(db, neighbor, id), undefined)

  assert.equal((await finishJob(db, retry, { status: 'done', error: null, now: now + 2 })).owned, true)
  await writer.recordDiscoveryProgress(waiting)
  assert.equal((await ownerStatus())?.live, null, 'the finished scan reports its outcome instead')
  assert.deepEqual(await db.get('SELECT live_progress FROM scan_jobs WHERE id = ?', [id]), { live_progress: JSON.stringify(checking) })
})

bothEngines('#2259: older candidate progress cannot overwrite a newer observation', async ({ db }) => {
  const now = Math.floor(Date.now() / 1000), tenant = 'office-supplier'
  const id = await createQueryJob(db, tenant, { query: 'Find offices opening new locations near Oakville, Ontario' }, now)
  const job = await bindPendingScan(db, id, tenant, { live: true, build: null }, now)
  assert.ok(job)
  const waiting: LiveProgress = { found: 1, checking: 0, confirmed: 0, companies: [{ name: 'Bronte Workspace', state: 'waiting' }] }
  const confirmed: LiveProgress = { found: 1, checking: 0, confirmed: 1, companies: [] }
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let newerDispatched = false
  const delayed: typeof db = { ...db, async run(sql, params) {
    if (params?.[0] === JSON.stringify(waiting)) { entered.resolve(); await release.promise }
    if (params?.[0] === JSON.stringify(confirmed)) newerDispatched = true
    return db.run(sql, params)
  } }
  // The synchronous SQLite handle cannot reorder writes. Pause a PostgreSQL write before it reaches its connection.
  const writer = new SourceRunLedger({ db: db.kind === 'pg' ? delayed : db, job })
  const first = writer.recordDiscoveryProgress(waiting)
  if (db.kind === 'pg') await entered.promise
  const second = writer.recordDiscoveryProgress(confirmed)
  try { if (newerDispatched) await second } finally { release.resolve() }
  await Promise.all([first, second])
  assert.deepEqual((await readScanStatus(db, tenant, id))?.live, confirmed)
})
