import assert from 'node:assert/strict'
import { readCrawlTargets } from '../lib/connectors/sitecrawl.ts'
import type { Db } from '../lib/db/client.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { createQueryJob } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

const owner = 'showroom-buyers'
const query = 'Find Ontario furniture makers opening a second showroom'
const profile = JSON.stringify({ where: ['Ontario, Canada'], who: ['Showroom manager'] })
const ready = { id: 'alderbrook-showroom', company: 'Alderbrook Joinery', source_url: 'https://alderbrook.example.test/news/second-showroom' }
const pendingProof = { id: 'canal-street-showroom', company: 'Canal Street Cabinets', source_url: 'https://canalstreet.example.test/company/news' }
const closed = { id: 'copper-lane-job', company: 'Copper Lane Woodworks', source_url: 'https://copperlane.example.test/careers/showroom' }

async function claimSearch(db: Db, tenant: string, input: { query: string; icp?: string }) {
  const now = Math.floor(Date.now() / 1000)
  const id = await createQueryJob(db, tenant, input, now)
  assert.ok(await bindPendingScan(db, id, tenant, { live: true, build: null }, now))
  return id
}

async function saveLead(db: Db, jobId: string, lead: typeof ready, signal: string, score: number, hold: string | null = null) {
  await db.run(`INSERT INTO leads (id, scan_job_id, company, source_url, signal, score, confidence, review_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [lead.id, jobId, lead.company, lead.source_url, signal, score, hold === null ? 85 : null, hold])
}

bothEngines('#2259: crawl targets refuse a foreign search and a mixed lead subset from other searches', async ({ db }) => {
  const own = await claimSearch(db, owner, { query })
  const otherSearch = await claimSearch(db, owner, { query: 'Find Ontario furniture makers advertising a new showroom role' })
  const foreign = await claimSearch(db, 'fixture-showroom-buyers', { query })
  await saveLead(db, own, ready, 'Signed a lease for its new showroom', 75)
  await saveLead(db, otherSearch, closed, 'Advertised a showroom manager position', 98)
  await saveLead(db, foreign, pendingProof, 'Opened a second showroom', 82)
  assert.equal(await readCrawlTargets(db, owner, foreign), undefined)
  const allowed = await readCrawlTargets(db, owner, own, [pendingProof, ready, closed])
  assert.deepEqual(allowed?.leads.map(l => l.id), [ready.id])
})

bothEngines('#2259: a capped whole-search crawl retains stored targeting and reads a ready company before a reviewable hold', async ({ db }) => {
  const id = await claimSearch(db, owner, { query, icp: profile })
  await saveLead(db, id, ready, 'Signed a lease for its new showroom', 75)
  await saveLead(db, id, pendingProof, 'Announced a showroom launch date', 82, 'blocked_by_site')
  await saveLead(db, id, closed, 'Advertised a showroom manager position', 98, 'job_closed')
  const targets = await readCrawlTargets(db, owner, id, undefined, 2)
  assert.equal(targets?.job.icp, profile)
  assert.deepEqual(targets?.leads.map(l => [l.id, l.review_reason]), [[ready.id, null], [pendingProof.id, 'blocked_by_site']])
})
