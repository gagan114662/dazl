import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Db } from '../lib/db/client.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { readInterruptedCompanies, readWatchExclusions } from '../lib/scan/prior-companies.ts'
import { createQueryJob, finishJob } from '../lib/scan/store-db.ts'
import type { QueryInput } from '../lib/scan/store.ts'
import { bothEngines } from './helpers/engines.ts'

const DAY = 86_400
const now = Math.floor(Date.now() / 1000)
const query = 'Find Ohio companies with 10 to 100 employees that recently posted a payroll, HR or office manager job'
const offer = 'Payroll software for small employers'
const home = 'dayton-payroll', neighbor = 'toledo-payroll'

async function admit(db: Db, tenant: string, input: Partial<QueryInput>, at: number) {
  const id = await createQueryJob(db, tenant, { query, offer, ...input }, at)
  const job = await bindPendingScan(db, id, tenant, { live: true, build: null }, at)
  assert.ok(job)
  return { ...job, query }
}

async function past(db: Db, tenant: string, company: string, domain: string, at: number, watchId?: string, retryOf?: string) {
  const job = await admit(db, tenant, { watchId }, at)
  if (retryOf) await db.run('UPDATE scan_jobs SET operation_key = ? WHERE id = ?', [`retry:${retryOf}:${randomUUID()}`, job.id])
  const interrupted = !watchId
  assert.equal((await finishJob(db, job, {
    status: interrupted ? 'failed' : 'done', error: interrupted ? 'research_interrupted' : null, now: at,
    leads: [{ name: '', company, contact: null, signal: 'Hiring a payroll specialist', source_url: `https://${domain}/careers/payroll`,
      score: 80, evidence_excerpt: `${company} is hiring a payroll specialist.`, event_date: null, date_status: null,
      retrieved_at: at, confidence: 80, dedup_key: company.toLowerCase(), source_kind: 'discover' }],
  })).owned, true)
  await db.run('UPDATE leads SET company_domain = ? WHERE scan_job_id = ?', [domain, job.id])
  return job
}

bothEngines('#2259: prior watch companies use the latest sighting per company and site, only in the owning workspace and watch', async ({ db }) => {
  const watchId = 'weekly-payroll-hires'
  await past(db, home, 'Harbor Freight Supply', 'harborfreight.example.test', now - 14 * DAY, watchId)
  await past(db, home, 'Harbor Freight Supply', 'harborfreight-cleveland.example.test', now - 7 * DAY, watchId)
  await past(db, home, 'Harbor Freight Supply', 'harborfreight.example.test', now - DAY, watchId)
  await past(db, neighbor, 'Riverbend Logistics', 'riverbend.example.test', now, watchId)
  await past(db, home, 'Fairview Plumbing', 'fairviewplumbing.example.test', now, 'weekly-trade-hires')

  assert.deepEqual(await readWatchExclusions(db, home, watchId), [
    { company: 'Harbor Freight Supply', company_domain: 'harborfreight.example.test' },
    { company: 'Harbor Freight Supply', company_domain: 'harborfreight-cleveland.example.test' },
  ])
})

bothEngines('#2259: a continuation follows own interrupted scans but stops at a foreign ancestor', async ({ db }) => {
  const foreign = await past(db, neighbor, 'Riverbend Logistics', 'riverbend.example.test', now - 2 * DAY)
  const previous = await past(db, home, 'Harbor Freight Supply', 'harborfreight.example.test', now - DAY, undefined, foreign.id)
  const current = await admit(db, home, {}, now)
  await db.run('UPDATE scan_jobs SET operation_key = ? WHERE id = ?', [`retry:${previous.id}:${randomUUID()}`, current.id])
  assert.deepEqual(await readInterruptedCompanies(db, current, offer), ['Harbor Freight Supply'])
})
