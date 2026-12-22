import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { admitScan } from '../lib/db/admit-scan.ts'
import { writeAdmittedScan } from '../lib/scan/admission-db.ts'
import { bindPendingScan, renewOwnedAttempt } from '../lib/scan/lifecycle-sql.ts'
import { briefHash, startedOperation } from '../lib/scan/operation-key.ts'
import { countActiveJobsStep, finishJob, getJob, listLeads, reapStaleJobs } from '../lib/scan/store-db.ts'
import { STALE_RUNNING_S } from '../lib/scan/store.ts'
import { bothEngines } from './helpers/engines.ts'

bothEngines('#2259: an admitted search survives a lost claim and publishes only to its workspace', async ({ db }) => {
  const [tenantId, otherTenant, id] = Array.from({ length: 3 }, () => randomBytes(12).toString('hex'))
  const date = new Date('2026-12-15T12:00:00Z')
  const at = Math.floor(date.getTime() / 1000)
  const query = 'Find independent shops opening a second location in the past 90 days'
  const brief = { query, offer: 'Inventory forecasting software' }
  const operation = { key: 'fall-expansion-search', hash: briefHash(brief) }
  const active = await admitScan(db, tenantId, { plan: 'free', now: date, *check(t) {
    assert.equal(yield* countActiveJobsStep(t, tenantId, at), 0)
  } }, t => writeAdmittedScan(t, {
    id, tenantId, input: { query: brief }, runOn: null, operation, websiteApproval: null, decisions: [],
    estimate: JSON.stringify({ total: 0.3, payer: 'trial', cap: 1 }), funding: { kind: 'trial', ip: '192.0.2.4' },
  }, at))
  assert.equal(active.ok, true)
  assert.deepEqual(await startedOperation(db, tenantId, operation.key, operation.hash, at + 1), { job_id: id, status: 'pending', same: true })
  assert.equal(await startedOperation(db, otherTenant, operation.key, operation.hash, at + 1), null)
  assert.deepEqual(await db.get('SELECT funded_by, estimate, search_accepted_at FROM scan_jobs WHERE id = ?', [id]),
    { funded_by: 'trial', estimate: '{"total":0.3,"payer":"trial","cap":1}', search_accepted_at: at })
  assert.equal((await db.get<{ n: number }>('SELECT count(*) AS n FROM trial_scans WHERE tenant_id = ? AND job_id = ?', [tenantId, id]))?.n, 1)

  const live = { live: true, build: null }
  const first = await bindPendingScan(db, id, tenantId, live, at + 1)
  assert.ok(first)
  const resumedAt = at + STALE_RUNNING_S + 2
  assert.equal(await renewOwnedAttempt(db, { ...first, user_id: otherTenant }, resumedAt), false)
  assert.equal(await reapStaleJobs(db, resumedAt), 1)
  const recovered = await bindPendingScan(db, id, tenantId, live, resumedAt)
  assert.ok(recovered)
  assert.equal(recovered.attempts, 2)
  assert.equal(await renewOwnedAttempt(db, first, resumedAt + 1), false)
  assert.equal(await renewOwnedAttempt(db, recovered, resumedAt + 1), true)
  assert.equal((await getJob(db, tenantId, id))?.claimed_at, resumedAt + 1)

  const result = {
    status: 'done' as const, error: null, now: resumedAt + 1, candidates: 1,
    leads: [{ name: '', company: 'Alderbrook Joinery', contact: null, signal: 'Announced a second showroom',
      source_url: 'https://alderbrook.example.test/news/second-showroom', score: 85, evidence_excerpt: 'Alderbrook Joinery is opening a second showroom.',
      event_date: '2026-12-11', date_status: 'unverified', retrieved_at: resumedAt, confidence: 80, dedup_key: 'alderbrook-joinery', fit: 4 }],
  }
  assert.deepEqual(await finishJob(db, first, result), { owned: false })
  assert.deepEqual(await finishJob(db, { ...recovered, user_id: otherTenant }, result), { owned: false })
  assert.equal((await getJob(db, tenantId, id))?.status, 'running')
  assert.deepEqual(await listLeads(db, tenantId, id), [])

  assert.equal((await finishJob(db, recovered, result)).owned, true)
  assert.equal((await getJob(db, tenantId, id))?.status, 'done')
  assert.deepEqual((await listLeads(db, tenantId, id)).map(l => l.company), ['Alderbrook Joinery'])
  assert.equal(await getJob(db, otherTenant, id), undefined)
  assert.deepEqual(await listLeads(db, otherTenant, id), [])
})
