// Lane PLACES (order J): the fit gate asks the place resolver about the host label of a ministry / department lead ("edu.<label>.<cc>")
// before it reads the lead, so a ministry on a region-named host is held for ANY region, with no province named in the code. A lookup
// that fails changes nothing else: the lead is then judged like any other (never an error).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { applyBuyerFitGate } from '../lib/scan/buyer-fit.ts'
import { governmentHostLabelToResolve } from '../lib/non-buyer.ts'
import type { Provider } from '../lib/llm/provider.ts'
import { fixtureFetch, resetGeo } from './helpers/geo-fixture.ts'

const LEADS = [
  { id: 'ministry', company: 'Ministry of Education', domain: 'edu.ontario.ca' },
  { id: 'department', company: 'Department of Transport', domain: 'transport.victoria.au' },
  { id: 'private', company: 'Northwind Dental', domain: 'northwind-dental.example' },
]
const prov: Provider = { research: async () => ({ text: '', citedUrls: [] }), complete: async () => LEADS.map((_, i) => `COMPANY ${i + 1} | fit yes | quote expanding and updating our finance and operations software`).join('\n') }
const page = async () => ({ text: 'We are expanding and updating our finance and operations software this year. '.repeat(3), title: 'Home', retrievedAt: 1 })
function build() {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, query, seller, created_at) VALUES ('J','T','Ledgerly','software','anywhere','running','Finance software buyers','Accounting software for private companies',1000)").run()
  for (const l of LEADS) db.prepare("INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, score, evidence_excerpt, event_date, date_status, confidence, fit, intent, why, source_kind, company_domain) VALUES (?, 'J', 'Dana Ruiz', ?, 'Replacing its finance system', ?, 85, ?, '2026-11-10', 'verified', 85, 5, 5, 'expanding', 'discover', ?)")
    .run(l.id, l.company, `https://${l.domain}/news`, `${l.company} is replacing its finance system`, l.domain)
  return db
}
const held = (db: Database.Database) => (db.prepare("SELECT id FROM leads WHERE review_reason = 'public_sector_non_buyer' ORDER BY id").all() as { id: string }[]).map(r => r.id)

test.beforeEach(() => resetGeo())

test('which host labels are asked: only a ministry / department / government lead on a country ending', () => {
  assert.equal(governmentHostLabelToResolve('Ministry of Education', 'edu.ontario.ca'), 'ontario')
  assert.equal(governmentHostLabelToResolve('Department of Transport', 'https://transport.new-south-wales.au/x'), 'new south wales')
  assert.equal(governmentHostLabelToResolve('Ministry of Education', 'edu.ontario.com'), null)
  assert.equal(governmentHostLabelToResolve('Ministry of Education', 'education.co.uk'), null, 'a registrant-kind label is not a region')
  assert.equal(governmentHostLabelToResolve('Northwind Dental', 'northwind.ontario.ca'), null)
  assert.equal(governmentHostLabelToResolve('Ministry of Education', null), null)
})
test('resolved: the ministry and the department on region-named hosts are held, in two countries; the private buyer is not', async () => {
  const db = build(); const f = fixtureFetch()
  await applyBuyerFitGate(db, 'J', prov, 'k', 'Accounting software for private companies', { fetchPage: page, placeFetch: f.fetchImpl })
  assert.deepEqual(held(db), ['department', 'ministry'])
  assert.deepEqual(f.calls.map(c => new URL(c.url).searchParams.get('q')).sort(), ['ontario', 'victoria'])
})
test('the lookup is unavailable or fails: nobody is held by the host, nothing throws, the gate still runs', async () => {
  // a saved-answers file of its own: the test above saved its answers beside the test database, as a real worker does
  const dir = mkdtempSync(join(tmpdir(), 'geo-cache-')); const before = process.env.DAZL_GEO_CACHE_PATH
  process.env.DAZL_GEO_CACHE_PATH = join(dir, 'places.json')
  try {
  for (const placeFetch of [undefined, (async () => { throw new Error('map service down') }) as typeof fetch]) {
    resetGeo()
    const db = build()
    const r = await applyBuyerFitGate(db, 'J', prov, 'k', 'Accounting software for private companies', { fetchPage: page, ...(placeFetch ? { placeFetch } : {}) })
    assert.deepEqual(held(db), [])
    assert.equal(typeof r.checked, 'number')
  }
  } finally { if (before === undefined) delete process.env.DAZL_GEO_CACHE_PATH; else process.env.DAZL_GEO_CACHE_PATH = before; rmSync(dir, { recursive: true, force: true }); resetGeo() }
})
