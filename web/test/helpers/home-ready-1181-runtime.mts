import { acceptedMailbox } from './mailbox-evidence.ts'
// Refs #1181. Real Home endpoint and migrations, isolated SQLite stores, no network.
// The timer starts after seeding. CI asserts a read bound instead of a wall clock
// sensitive to unrelated test workers. Run this file directly for local timings.
import assert from 'node:assert/strict'
import { Session } from 'node:inspector/promises'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { GET } from '../../app/api/home/ready/route.ts'
import { homeReady, type HomeReady } from '../../lib/outreach/home-ready.ts'
import { leadHoldReason, timingOptsFor } from '../../lib/outreach/lead-hold.ts'
import { listLeads } from '../../lib/scan/store.ts'
import { addEnrichment, enrichmentsForLeads } from '../../lib/connectors/store.ts'
import { ownSiteBuyerRows } from './own-site-buyer.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { domainReviewFor } from '../../lib/outreach/domain-review-view.ts'
import { setDomainReview } from '../../lib/scan/domain-review-action.ts'
import { markCompanyFirstBudget } from '../../lib/company-first/product-discovery.ts'
import { recordTimingProof } from '../../lib/scan/timing-proof.ts'

const now = Math.floor(Date.now() / 1_000)
const recent = new Date((now - 86400 * 3) * 1000).toISOString().slice(0, 10)
function setup(t: TestContext) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  setScanDb(db)
  setUser({ id: 'seller', business_name: 'Synthetic' })
  const addJob = db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,query,status,created_at) VALUES(?,?,'Synthetic','Dental','Ohio','Dental practices in Ohio opening a second location','running',?)")
  const closeJob = db.prepare("UPDATE scan_jobs SET status='done' WHERE id=?")
  const addLead = db.prepare(`INSERT INTO leads(id,scan_job_id,company,company_domain,signal,source_url,confidence,evidence_excerpt,
    review_reason,event_date,date_status,event_date_proof,fit,created_at,human_confirmed_at)
    VALUES(?,?,?,?,'opened a second location','https://news.example/a',85,'opened a second location',?,?,'unverified','page_bound',?,?,?)`)
  const addFact = db.prepare('INSERT INTO lead_enrichments(id,lead_id,tenant_id,connector,kind,value,label,source_url,source_date,retrieved_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
  const job = (j: number, names: number[], held = false, user = 'seller') => {
    const at = now - j - 1, id = String(j).padStart(24, '0')
    addJob.run(id, user, at)
    for (const i of names) {
      const lead = 'lead-' + j + '-' + i, host = 'clinic' + i + '.example'
      addLead.run(lead, id, 'Clinic ' + i, host, held ? 'quote_unconfirmed' : null, recent, 4, at, held ? null : at)
      if (held) continue
      const address = 'dana@' + host
      const facts = [...ownSiteBuyerRows(host, { at }),
        { connector: 'sitecrawl', kind: 'email', value: address, label: null, source_url: 'https://' + host + '/contact' },
        acceptedMailbox(address, at)]
      for (const row of facts) addFact.run(lead + '-' + row.kind, lead, user, row.connector, row.kind, row.value, row.label, row.source_url, recent, at)
    }
    closeJob.run(id)
    return id
  }
  return { db, job }
}
async function measure(db: Database.Database, scenario: string) {
  const prepare = db.prepare
  let reads = 0
  db.prepare = function (sql: string) { reads++; return prepare.call(db, sql) } as typeof prepare
  const started = performance.now()
  try {
    const response = await GET()
    const body = await response.json() as HomeReady
    const elapsed = performance.now() - started
    assert.equal(response.status, 200)
    console.log(scenario, Math.round(elapsed) + 'ms', reads + ' statements')
    return { body, reads }
  } finally { db.prepare = prepare }
}

test('#1181 Home checks 600 different customers with their actual contact evidence in bounded reads', async t => {
  const { db, job } = setup(t)
  db.transaction(() => {
    for (let j = 0; j < 3; j++) job(j, Array.from({ length: 200 }, (_, i) => 200 * j + i))
    job(4, [600], false, 'other')
  })()
  const { body, reads } = await measure(db, '600 distinct leads')
  assert.deepEqual([body.ready, body.leads_checked, body.scans_checked, body.capped], [600, 600, 3, false])
  assert.ok(body.companies.every(c => c.details?.contact_name === 'Dana Reyes' && c.details.email?.endsWith('.example')))
  assert.ok(reads <= 48, 'too many SQL statements: ' + reads)
})

test('#1181 Home counts 3,000 scans repeating ten ready companies without reading each scan', async t => {
  const { db, job } = setup(t)
  db.transaction(() => {
    for (let j = 0; j < 3000; j++) job(j, Array.from({ length: 10 }, (_, i) => i))
  })()
  const { body, reads } = await measure(db, '3,000 scans repeating ten ready companies')
  assert.deepEqual([body.ready, body.leads_checked, body.scans_checked, body.leads_in_window, body.capped], [10, 10, 3000, 30000, false])
  assert.deepEqual(body.scans, [{ job_id: '0'.repeat(24), ready: 10 }])
  assert.ok(reads <= 48, 'too many SQL statements: ' + reads)
})

test('#1181 3,000 held scans stop exactly after the last complete scan at the lead cap', async t => {
  const { db, job } = setup(t)
  db.transaction(() => { for (let j = 0; j < 3000; j++) job(j, [j], true) })()
  const { body, reads } = await measure(db, '3,000 scans with one held lead')
  assert.deepEqual([body.ready, body.leads_checked, body.scans_checked, body.scans_in_window, body.capped], [0, 600, 600, 3000, true])
  assert.deepEqual(body.held, [{ reason: 'needs your review', count: 600, job_id: null, scans: 600 }])
  assert.ok(reads <= 48, 'too many SQL statements: ' + reads)
})

test('#1181 batched holds match the scalar rule across jobs, report attempts and tenants', async t => {
  const { db, job } = setup(t)
  const first = job(1, [1, 2, 3]), second = job(2, [4]), third = job(3, [5]), foreign = job(4, [6], false, 'other')
  const report = db.prepare('INSERT INTO scan_run_report(job_id, attempt, report) VALUES(?, ?, ?)')
  report.run(first, 1, JSON.stringify({ held_lead_ids: ['lead-1-1'] }))
  report.run(first, 2, JSON.stringify({ held_lead_ids: ['lead-1-2'] }))
  report.run(foreign, 1, JSON.stringify({ held_lead_ids: ['lead-1-1'] }))
  db.prepare("UPDATE leads SET human_confirmed_at=NULL WHERE id='lead-1-3'").run()
  db.prepare("UPDATE scan_jobs SET icp=? WHERE id=?").run(JSON.stringify({ window_days: 1 }), second)
  report.run(third, 1, '{bad JSON')
  const expected = new Map<string, string>()
  for (const id of [first, second, third]) {
    const stored = db.prepare('SELECT query, icp, run_budget FROM scan_jobs WHERE user_id=? AND id=?').get('seller', id) as { query: string; icp: string | null; run_budget: string | null }
    const rows = listLeads(db, 'seller', id, 500, true) as (Record<string, unknown> & { id: string })[]
    for (const l of rows) {
      const facts = enrichmentsForLeads(db, 'seller', [l.id])
      expected.set(l.id, leadHoldReason(db, 'seller', l, facts[l.id] ?? [], timingOptsFor(stored), new Date(now * 1000)) ?? '')
    }
  }
  const result = await homeReady('seller', now)
  assert.deepEqual(new Map(result.companies.map(c => [c.lead_id, c.reason])), expected)
  assert.deepEqual(result.companies.filter(c => c.ready).map(c => c.lead_id), ['lead-1-1'])
  assert.equal(result.scans_in_window, 3)
  assert.equal((await homeReady('other', now)).judged, 1)
})

test('#1181 batch contact checks respect global unsubscribe and tenant-specific suppression', async t => {
  const { db, job } = setup(t)
  job(1, [1, 2, 3])
  const block = db.prepare('INSERT INTO suppressions(tenant_id,email,reason) VALUES(?,?,?)')
  block.run('other', 'dana@clinic1.example', 'manual')
  block.run('other', 'dana@clinic2.example', 'unsubscribe')
  block.run('seller', 'dana@clinic3.example', 'bounce')
  const result = await homeReady('seller', now)
  assert.deepEqual(result.companies.filter(c => c.ready).map(c => c.details?.email), ['dana@clinic1.example'])
})

test('#1181 the per-scan cap is applied before hiding a higher-ranked row', async t => {
  const { db, job } = setup(t)
  job(1, [1, 2, 3, 4])
  db.prepare("UPDATE leads SET seen_before=1, fit=5 WHERE id='lead-1-3'").run()
  db.prepare("UPDATE leads SET fit=2 WHERE id='lead-1-1'").run()
  const result = await homeReady('seller', now, { perScan: 2 })
  assert.deepEqual([result.leads_in_window, result.leads_checked, result.scans_checked, result.capped], [3, 1, 0, true])
  assert.deepEqual(result.companies.map(c => c.lead_id), ['lead-1-2'])
})

async function readHomeOnce(scenario: string): Promise<HomeReady> {
  // Count production calls without substituting a review verdict or depending on elapsed time.
  const profiler = new Session()
  profiler.connect()
  try {
    await profiler.post('Profiler.enable')
    await profiler.post('Profiler.startPreciseCoverage', { callCount: true })
    const response = await GET()
    const { result } = await profiler.post('Profiler.takePreciseCoverage')
    const calls = (file: string, fn: string) => result.filter(script => script.url.endsWith(file))
      .flatMap(script => script.functions.filter(f => f.functionName === fn))
      .reduce((n, f) => n + f.ranges[0].count, 0)
    const counts = { website: calls('/scan/opportunity.ts', 'identityOf'), review: calls('/outreach/domain-review-view.ts', 'domainReviewFor') }
    assert.equal(response.status, 200)
    assert.deepEqual(counts, { website: 1, review: 1 }, scenario)
    console.log(`Home website and review: ${scenario}, ${counts.website} identity and ${counts.review} review`)
    return await response.json() as HomeReady
  } finally { profiler.disconnect() }
}

test('#1181 the Home handler reads each website and review once, including completed company-first scans', async t => {
  const { db, job } = setup(t)
  const id = job(1, [1])
  const lead = { id: 'lead-1-1', contact: null }
  const rows = () => enrichmentsForLeads(db, 'seller', [lead.id])[lead.id]
  const original = rows().find(row => row.kind === 'domain')
  assert.ok(original)
  const setDomain = db.prepare("UPDATE lead_enrichments SET value = ?, label = ? WHERE lead_id = ? AND kind = 'domain'")
  setDomain.run(`${original.value.split('|')[0]}|name_probe`, 'domain-basis-v1:name_probe', lead.id)
  const binding = domainReviewFor(lead, rows()).binding
  assert.ok(binding)
  assert.equal(setDomainReview(db, 'seller', lead.id, 'confirm', binding).status, 'confirmed')
  assert.equal((await readHomeOnce('reviewed website')).ready, 1)

  assert.equal(setDomainReview(db, 'seller', lead.id, 'withdraw').status, 'withdrawn')
  const after = await readHomeOnce('withdrawn review')
  assert.equal(after.ready, 0)
  assert.equal(after.companies[0]?.reason, 'company website not confirmed')

  setDomain.run(original.value, original.label, lead.id)
  const person = rows().find(row => row.kind === 'person'), email = rows().find(row => row.kind === 'email')
  assert.ok(person && email)
  db.prepare('UPDATE leads SET source_url = ? WHERE id = ?').run(original.source_url, lead.id)
  db.prepare('UPDATE scan_jobs SET enrich_finished_at = ?, run_budget = ?, icp = ? WHERE id = ?')
    .run(now - 1, markCompanyFirstBudget(null), JSON.stringify({ who: [person.value.split(', ').slice(1).join(', ')] }), id)
  addEnrichment(db, 'seller', lead.id, { connector: 'scan:actionable', kind: 'actionability', value: 'Actionable: confirmed',
    label: `${person.value} - email: ${email.value}`, source_url: email.source_url, confidence: null, source_date: recent, retrieved_at: now })
  assert.deepEqual(recordTimingProof(db, { id, user_id: 'seller' }), { proven: 1, held: 0 })
  assert.equal((await readHomeOnce('completed company-first scan')).ready, 1)
})

test('#1181 Home honors the latest matching source review before displaying a contact', async t => {
  const { db, job } = setup(t)
  const a = job(1, [1]), b = job(2, [2]), other = job(3, [3], false, 'other')
  const insert = db.prepare(`INSERT INTO source_reviews(id,tenant_id,job_id,lead_id,input_json,fetch_status,quote_match,company_named,contact_match,checked_at)
    VALUES(?,?,?,?,?,'fetched',1,1,1,?)`)
  for (const [i, owned] of [[1, a], [2, b]] as const) {
    const lead = 'lead-' + i + '-' + i, email = 'dana@clinic' + i + '.example'
    db.prepare('UPDATE leads SET contact=? WHERE id=?').run(email, lead)
    const context = (excerpt: string) => JSON.stringify({ contact_context: { excerpt, source_url: 'https://news.example/a' } })
    const hiring = context('Send your CV to ' + email), sales = context('For sales inquiries contact ' + email)
    insert.run('old-' + i, 'seller', owned, lead, i === 1 ? sales : hiring, now - 10)
    insert.run('new-' + i, 'seller', owned, lead, i === 1 ? hiring : sales, now - 5)
    insert.run('wrong-tenant-' + i, 'other', owned, lead, i === 1 ? sales : hiring, now)
    insert.run('wrong-job-' + i, 'seller', other, lead, i === 1 ? sales : hiring, now)
  }
  const result = await homeReady('seller', now)
  assert.deepEqual(result.companies.find(c => c.lead_id === 'lead-1-1')?.details?.email ?? null, null)
  assert.equal(result.companies.find(c => c.lead_id === 'lead-2-2')?.details?.email, 'dana@clinic2.example')
})
