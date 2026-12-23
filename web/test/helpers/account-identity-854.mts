import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { homeReady } from '../../lib/outreach/home-ready.ts'
import { measureCase } from '../../scripts/matrix-score.mts'
import { addEnrichment } from '../../lib/connectors/store.ts'
import { markSeenBefore } from '../../lib/scan/store.ts'
import { companyKey } from '../../lib/scan/evidence.ts'
import { ownSiteBuyerRows } from './own-site-buyer.ts'
import { routedDomain } from './mailbox-evidence.ts'

const now = Math.floor(Date.now() / 1000)
const day = new Date((now - 5 * 86400) * 1000).toISOString().slice(0, 10)
const expect = { location_keywords: ['Ohio'], category_keywords: ['dental'] }

function seed() {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  setScanDb(db); setUser({ id: 'A', business_name: 'Seller' })
  const job = (id: string) => db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, candidates, created_at) VALUES (?, 'A', 'x', '(from request)', '-', 'Dental practices in Ohio that opened a new location', 'running', 5, ?)").run(id, now - 86400)
  const lead = (id: string, domain: string | null, company = 'Cloudhill Inc', jobId = 'current') => {
    db.prepare(`INSERT INTO leads (id, scan_job_id, company, signal, source_url, confidence, evidence_excerpt, event_date, date_status, event_date_proof, created_at, human_confirmed_at, company_domain)
      VALUES (?, ?, ?, 'opened a new location', 'https://news.example/a', 80, 'Cloudhill opened a new location', ?, 'unverified', 'page_bound', ?, ?, ?)`).run(id, jobId, company, day, now - 10, now - 1, domain)
    const site = domain ?? 'unknown.example'
    for (const row of ownSiteBuyerRows(site, { at: now })) addEnrichment(db, 'A', id, row)
    addEnrichment(db, 'A', id, {
      connector: 'sitecrawl', kind: 'email', value: `dana.reyes@${site}`, label: null,
      source_url: `https://${site}/team/dana-reyes`, confidence: null, source_date: day, retrieved_at: now,
    })
    addEnrichment(db, 'A', id, routedDomain(site, now))
  }
  return { db, job, lead }
}

for (const reverse of [true, false]) test('#854 Home and benchmark agree on separate sites and an ambiguous name, reverse=' + reverse, async () => {
  const { db, job, lead } = seed()
  job('current')
  const rows = [
    () => lead('unknown', null, 'Cloudhill LLC'),
    () => lead('east', 'east.example'),
    () => lead('alias', 'east.example', 'Another Trading Name'),
    () => lead('west', 'west.example', 'Cloudhill Corp'),
  ]
  for (const add of reverse ? rows.reverse() : rows) add()
  db.prepare("UPDATE scan_jobs SET status='done'").run()
  const home = await homeReady('A', now)
  const matrix = measureCase(db, 'A', 'current', { expect }, new Date(now * 1000))
  assert.deepEqual([home.ready, home.judged, matrix.ready], [2, 3, 2])
  assert.equal(home.held.length, 1)
  assert.match(home.held[0].reason, /share this name/)
  assert.deepEqual(matrix.held, { [home.held[0].reason]: 1 })
  assert.equal(home.companies.find(r => r.lead_id === 'unknown')?.details, undefined)
  assert.deepEqual(home.companies.filter(r => r.ready).map(r => r.details?.email).sort(), ['dana.reyes@east.example', 'dana.reyes@west.example'])
  db.close()
})

test('#854 seen-before suppresses an alias, leaves the same name at a new site and ambiguous records visible', () => {
  const { db, job, lead } = seed()
  job('old')
  lead('old-east', 'east.example', 'Cloudhill Inc', 'old')
  lead('old-other', null, 'Sunhill Inc', 'old')
  job('current')
  lead('west', 'west.example', 'Cloudhill Corp')
  lead('alias', 'www.east.example', 'Another Trading Name')
  lead('unknown', null, 'Cloudhill LLC')
  lead('other', 'sun.example', 'Sunhill LLC')
  assert.equal(markSeenBefore(db, 'A', 'current', companyKey), 2)
  assert.deepEqual(db.prepare('SELECT id FROM leads WHERE seen_before=1 ORDER BY id').all(), [{id: 'alias'}, {id: 'other'}])
  db.close()
})
