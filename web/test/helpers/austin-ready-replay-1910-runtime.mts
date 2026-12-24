import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { verifySyntheticReadyBuyer } from '../fixtures/synthetic-ready-buyer-1910.ts'
import { homeReady } from '../../lib/outreach/home-ready.ts'
import { AUSTIN_JOB_ID, AUSTIN_LEADS, seedAustinJob } from '../fixtures/austin-0e6a919e.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { publicDns } from './public-dns.ts'

publicDns()

const tenant = 'A'
const now = Date.parse('2026-11-26T15:00:00Z') / 1000
const target = AUSTIN_LEADS.find(lead => lead.company_domain && lead.name && !lead.event_date)
assert.ok(target, 'the baseline has a named buyer whose hiring date was unverified')

const db = new Database(':memory:')
try {
  migrateAllSqlite(db)
  setScanDb(db)
  setUser({ id: tenant, business_name: 'Acme' })
  seedAustinJob(db, tenant, now)
  const before = await homeReady(tenant, now)
  assert.equal(before.ready, 0)
  assert.equal(before.judged, AUSTIN_LEADS.length)

  // Simulate only the persisted proof for an exact, dated first-party posting.
  // The replay does not assert that this posting was recovered in production.
  db.prepare(`UPDATE leads
    SET source_url = ?, event_date = '2026-11-25', date_status = 'verified',
      event_date_proof = 'page_bound', review_reason = NULL
    WHERE id = ? AND scan_job_id = ?`)
    .run(`https://${target.company_domain}/careers/fixture-posting`, target.id, AUSTIN_JOB_ID)

  const after = await homeReady(tenant, now)
  const held = after.companies.find(lead => lead.lead_id === target.id)
  assert.equal(held?.ready, false)
  // 4fb339bc (#2197): READY needs a fit grade. The captured prod rows were never graded, so date proof alone still cannot
  // make this lead ready; what holds it now is the missing grade (graded, it would be ready on LinkedIn by 08e04d2b, which
  // discover-counts-cards-1926 pins on this same lead).
  assert.equal(held?.reason, 'profile fit has not been checked yet', 'date proof alone cannot make an ungraded lead ready')
  assert.equal(after.ready, 0)
  assert.deepEqual(after.companies.filter(lead => lead.lead_id !== target.id),
    before.companies.filter(lead => lead.lead_id !== target.id))
} finally {
  db.close()
}

await verifySyntheticReadyBuyer()
