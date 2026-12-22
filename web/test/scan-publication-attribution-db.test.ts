import assert from 'node:assert/strict'
import type { Db, Tx, TxBody } from '../lib/db/client.ts'
import { dedupKey } from '../lib/scan/evidence.ts'
import { bindPendingScan, finalizeScanStep, ownAttemptStep } from '../lib/scan/lifecycle-sql.ts'
import { SourceRunLedger } from '../lib/scan/source-runs.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { insertVerifiedLeadStep } from '../lib/scan/store.ts'
import { createQueryJob, getJob, listLeads } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

async function claimedSearch(db: Db) {
  const now = Math.floor(Date.now() / 1000), tenant = 'retail-inventory'
  const id = await createQueryJob(db, tenant, { query: 'Find independent shops opening a second showroom in the past 90 days' }, now)
  const claimed = await bindPendingScan(db, id, tenant, { live: true, build: null }, now)
  assert.ok(claimed)
  const job = claimed
  const company = 'Alderbrook Joinery'
  const excerpt = `${company} is opening a second showroom.`
  const accepted = {
    name: '', company, contact: null, signal: 'Announced a second showroom', source_url: 'https://alderbrook.example.test/news/second-showroom',
    score: 85, excerpt, evidence_excerpt: excerpt, event_date: '2026-12-11', date_status: 'unverified', retrieved_at: now, confidence: 80,
  }
  const unconfirmed = { ...accepted, source_url: 'https://alderbrook.example.test/catalog' }
  const ledger = new SourceRunLedger()
  ledger.record('search:tinyfish', 'ok', 2)
  ledger.candidates('search:tinyfish', [accepted, unconfirmed])
  ledger.candidates('adapter:rss', [unconfirmed])
  const key = dedupKey(accepted)
  function* publish(t: Tx): TxBody<void> {
    assert.ok(yield* ownAttemptStep(t, job))
    const inserted = yield* insertVerifiedLeadStep(t, id, { ...accepted, dedup_key: key }, now)
    yield* ledger.writeAttributionStep(t, id, job.attempts, [accepted], [], new Set(inserted ? [`${key}|${accepted.source_url}`] : []))
    yield* finalizeScanStep(t, job, { status: 'done', error: null, candidates: 2, verified: 1, needsReview: 0, dropped: null }, now)
  }
  return { tenant, id, publish }
}

bothEngines('#2259: final attribution credits the retained proof, not another page for the same company', async ({ db }) => {
  const { tenant, id, publish } = await claimedSearch(db)
  await db.tx(publish)
  const shown = await readScanStatus(db, tenant, id)
  assert.equal(shown?.status, 'done')
  assert.deepEqual(shown?.source_runs.map(r => [r.collector, r.candidate_count, r.verified_count, r.inserted_count]), [
    ['adapter:rss', 1, 0, 0], ['search:tinyfish', 2, 1, 1],
  ])
  assert.deepEqual(await db.all(`SELECT l.company, s.collector, s.attempt FROM lead_sources s
    JOIN leads l ON l.id = s.lead_id WHERE l.scan_job_id = ? ORDER BY s.collector`, [id]),
    [{ company: 'Alderbrook Joinery', collector: 'search:tinyfish', attempt: 1 }])
})

bothEngines('#2259: an attribution write failure cannot leave a finished scan or publish its leads', async ({ db }) => {
  const { tenant, id, publish } = await claimedSearch(db)
  await db.run('DROP TABLE lead_sources')
  await assert.rejects(db.tx(publish), /lead_sources/)
  assert.equal((await getJob(db, tenant, id))?.status, 'running')
  assert.deepEqual(await listLeads(db, tenant, id), [])
  assert.deepEqual(await db.all('SELECT collector FROM scan_source_runs WHERE job_id = ?', [id]), [])
})
