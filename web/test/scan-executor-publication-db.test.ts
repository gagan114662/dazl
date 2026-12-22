import assert from 'node:assert/strict'
import { addEnrichmentTx } from '../lib/connectors/store.ts'
import type { Db, Tx, TxBody } from '../lib/db/client.ts'
import { provenProviderLimit } from '../lib/llm/gateway-busy.ts'
import { beginDiscoveryEnrichmentStep } from '../lib/scan/enrichment.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { parsePutBackAt } from '../lib/scan/put-back.ts'
import { finishScanPublication, type Job, type VerifiedLead } from '../lib/scan/runner.ts'
import { reserveScanSpend, runWithScanSpend, scanCapConfig } from '../lib/scan/spend-cap.ts'
import { SourceRunLedger } from '../lib/scan/source-runs.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { createQueryJob, getJob, listLeads } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

const owner = 'showroom-inventory'
const query = 'Find Ontario furniture makers opening a second showroom'
const site = 'https://alderbrook.example.test'
const email = 'riley.chen@alderbrook.example.test'
const lead: VerifiedLead = {
  company: 'Alderbrook Joinery', company_domain: 'alderbrook.example.test', source_url: `${site}/press/new-showroom`,
  name: 'Riley Chen', contact: null, signal: 'Opening a second showroom', excerpt: 'Alderbrook Joinery is opening a second showroom.',
  score: 85, confidence: 85, fit: 4, action: 2, retrieved_at: 1796990400, event_date: null, date_status: 'undated',
}
const otherProof: VerifiedLead = { ...lead, source_url: `${site}/store-locations`, excerpt: 'Alderbrook Joinery is opening a second showroom this winter.' }

async function claimed(db: Db, watchId?: string) {
  const at = Math.floor(Date.now() / 1000)
  const id = await createQueryJob(db, owner, { query }, at)
  if (watchId) await db.run('UPDATE scan_jobs SET watch_id = ? WHERE id = ? AND user_id = ?', [watchId, id, owner])
  const job = await bindPendingScan<Job>(db, id, owner, { live: true, build: null }, at)
  assert.ok(job)
  return { job, at }
}

function publish(db: Db, job: Job, at: number, rows: VerifiedLead[], ledger: SourceRunLedger) {
  return finishScanPublication(db, job, 'done', null, { leads: rows, review: [], dropped: {} }, rows.length, ledger, 'discover', {
    *saveContacts(t: Tx): TxBody<void> {
      const stored = yield* t.get<{ id: string }>('SELECT id FROM leads WHERE scan_job_id = ? AND source_url = ?', [job.id, lead.source_url])
      assert.ok(stored)
      yield* addEnrichmentTx(t, job.user_id, stored.id, { connector: 'discover', kind: 'email', value: email,
        label: 'email verified on source page', confidence: null, source_url: `${site}/team/riley-chen`, source_date: '2026-12-11', retrieved_at: at })
    },
    markEnrichment: t => beginDiscoveryEnrichmentStep(t, job.id, job.user_id, job.attempts, at),
  })
}

bothEngines('#2259: final publication credits only the proof it stores and commits contacts before showing enrichment', async ({ db }) => {
  const { job, at } = await claimed(db)
  const ledger = new SourceRunLedger()
  ledger.candidates('search:tinyfish', [lead])
  ledger.candidates('adapter:rss', [otherProof])
  assert.equal(await publish(db, job, at, [lead, otherProof], ledger), true)
  assert.equal(await publish(db, job, at, [lead], ledger), false, 'a completed attempt cannot publish again')
  const shown = await readScanStatus(db, owner, job.id)
  assert.ok(shown)
  assert.equal(shown.status, 'enriching')
  assert.deepEqual(shown.source_runs.map(r => [r.collector, r.inserted_count]), [['adapter:rss', 0], ['search:tinyfish', 1]])
  const rows = await listLeads(db, owner, job.id)
  assert.deepEqual(rows.map(row => [row.company, row.source_url]), [['Alderbrook Joinery', lead.source_url]])
  const id = rows[0]?.id
  assert.ok(typeof id === 'string')
  assert.deepEqual(await db.all('SELECT value, source_url FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ?', [owner, id]),
    [{ value: email, source_url: `${site}/team/riley-chen` }])
})

bothEngines('#2259: failed final attribution rolls back contacts and leaves the attempt running', async ({ db }) => {
  const { job, at } = await claimed(db)
  const ledger = new SourceRunLedger()
  ledger.candidates('search:tinyfish', [lead])
  await db.run('DROP TABLE lead_sources')
  await assert.rejects(publish(db, job, at, [lead], ledger), /lead_sources/)
  assert.equal((await getJob(db, owner, job.id))?.status, 'running')
  assert.deepEqual(await listLeads(db, owner, job.id), [])
  assert.deepEqual(await db.all('SELECT value FROM lead_enrichments WHERE tenant_id = ?', [owner]), [])
  assert.deepEqual(await db.all('SELECT collector FROM scan_source_runs WHERE job_id = ?', [job.id]), [])
})

async function scheduledWatch(db: Db, at: number) {
  const id = 'alderbrook-showroom-watch'
  await db.run('INSERT INTO watches (id, user_id, query, icp, next_run_at) VALUES (?, ?, ?, ?, ?)', [id, owner, query, '{}', at + 7 * 86400])
  return id
}

bothEngines('#2259: the next run of the same watch does not mark its saved company new again', async ({ db }) => {
  const watchId = await scheduledWatch(db, Math.floor(Date.now() / 1000))
  for (const expected of [1, 0]) {
    const { job, at } = await claimed(db, watchId)
    assert.equal(await publish(db, job, at, [lead], new SourceRunLedger()), true)
    const published = await db.get<{ watch_new: number | string }>('SELECT watch_new FROM leads WHERE scan_job_id = ? AND source_url = ?', [job.id, lead.source_url])
    assert.equal(Number(published?.watch_new), expected)
  }
})

bothEngines('#2259: a proven start-of-search refusal moves its watch and records the same retry time', async ({ db }) => {
  const watchId = await scheduledWatch(db, Math.floor(Date.now() / 1000))
  const { job } = await claimed(db, watchId)
  const limit = await provenProviderLimit(Response.json({ error: 'provider_rate_limited', retry_after_s: 1800 }, { status: 429 }))
  assert.ok(limit?.retryAt)
  await runWithScanSpend({ db, jobId: job.id, tenantId: owner, attempt: Number(job.attempts), cap: scanCapConfig({}), accountLimits: null }, async () => {
    const hold = await reserveScanSpend('llm.anthropic', () => 0.02)
    assert.ok(hold)
    await hold.settle(0)
    hold.rejected(429, limit)
    assert.equal(await finishScanPublication(db, job, 'failed', 'provider_rate_limited', null, null, new SourceRunLedger()), true)
  })
  const shown = await readScanStatus(db, owner, job.id)
  assert.equal(shown?.error, 'provider_rate_limited')
  const schedule = await db.get<{ next_run_at: number | string }>('SELECT next_run_at FROM watches WHERE id = ? AND user_id = ?', [watchId, owner])
  assert.equal(Number(schedule?.next_run_at), limit.retryAt)
  const report = await db.get<{ report: string }>('SELECT report FROM scan_run_report WHERE job_id = ? AND attempt = ?', [job.id, job.attempts])
  assert.equal(parsePutBackAt(report?.report ?? null), limit.retryAt)
})
