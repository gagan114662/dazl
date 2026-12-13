// A lead's dated reason on the stored lead: the reason in words is its signal, the page that shows it is its source link, the words
// of that page are its excerpt, and the day goes in with the proof that established it. The lead stays ONE row through the search:
// shown early on the page it was found on, then updated when its research ends, whichever of the two addresses a later save names.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { widenStoredCheck } from '../lib/db/widen-check.ts'
import * as runner from '../lib/scan/runner.ts'
import type { CheckedLead, DatedReason } from '../lib/discover/check.ts'

const stream = (runner as unknown as Record<string, (...a: unknown[]) => void>).streamDiscoveryLeadProgress
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
const REASON: DatedReason = { text: 'Opened a second warehouse to shorten delivery times.', quote: 'Northfield Supply has opened a second warehouse to shorten delivery times for its customers.', source_url: 'https://northfield.example/news/a-second-warehouse/', date: day(20), proof: 'page_structured', note: 'the page\'s own typed BlogPosting.datePublished states the day' }
const LEAD = { company: 'Northfield Supply', domain: 'northfield.example', person: null, title: null, person_source_url: null, email: null, email_source_url: null, linkedin_url: null, signal: 'Northfield Supply distributes packaging to shops across the county.', signal_date: null, why: 'Runs a warehouse that needs regular cleaning.', evidence_url: 'https://northfield.example/about', evidence_quote: 'Northfield Supply distributes packaging to shops across the county.', confidence: 'medium', proof: 'confirmed', proof_read_by: 'dazl', signal_seen: true, quote_on_page: true, claim_lacks: [], date: null, date_source: null, date_on_page: false, page_age: null } as unknown as CheckedLead
const RESEARCHED = { reason: 'no_verified_buying_role_person', pages_read: 3, team_pages_read: 1, linkedin_match: false }
const seed = () => {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts,query) VALUES('job-a','owner-a','Buyer search','offices','Oakville','running',1,'offices Oakville')").run()
  return { db, job: { id: 'job-a', user_id: 'owner-a', attempts: 1, query: 'offices Oakville', icp: null, csv_domain: null } }
}
const rows = (db: Database.Database) => db.prepare('SELECT id, name, company, signal, source_url, evidence_excerpt, event_date, date_status, event_date_proof, event_date_proof_note, timing_note FROM leads ORDER BY company').all() as Record<string, string | null>[]

test('a verified dated reason is the stored lead\'s signal, source link, excerpt and day', () => {
  const stored = runner.discoveredLead({ ...LEAD, dated_reason: REASON }, 1)
  assert.deepEqual([stored.signal, stored.source_url, stored.excerpt, stored.event_date, stored.date_status, stored.event_date_proof, stored.event_date_proof_note, stored.timing_note],
    [REASON.text, REASON.source_url, REASON.quote, REASON.date, 'verified', 'page_structured', REASON.note, null])
  assert.equal(stored.why, LEAD.why, 'why the company fits is kept apart from the reason')
  const printed = runner.discoveredLead({ ...LEAD, dated_reason: { ...REASON, proof: 'page_bound', note: 'the date is printed on the page beside the quote' } }, 1)
  assert.deepEqual([printed.date_status, printed.event_date_proof], ['verified', 'page_bound'])
})

test('an item whose day the page does not establish is kept as the signal with no date, and never displaces a day the lead already proved', () => {
  const item = { ...REASON, date: null, proof: null, note: null }
  const undated = runner.discoveredLead({ ...LEAD, dated_reason: item }, 1)
  assert.deepEqual([undated.signal, undated.source_url, undated.excerpt, undated.event_date, undated.date_status, undated.event_date_proof], [REASON.text, REASON.source_url, REASON.quote, null, 'undated', null])
  const own = runner.discoveredLead({ ...LEAD, date: day(5), date_source: 'page', date_on_page: true, dated_reason: item }, 1)
  assert.deepEqual([own.source_url, own.event_date, own.date_status, own.event_date_proof], [LEAD.evidence_url, day(5), 'verified', 'page_bound'])
  // a dated reason that is newer than the day the lead's own proof page proved stands in its place
  const both = runner.discoveredLead({ ...LEAD, date: day(200), date_source: 'page', date_on_page: true, dated_reason: REASON }, 1)
  assert.deepEqual([both.source_url, both.event_date], [REASON.source_url, REASON.date])
  // ...and one that is older does not: the stored lead keeps the most recent day that is proved, with its own page and words
  const newer = runner.discoveredLead({ ...LEAD, date: day(5), date_source: 'page', date_on_page: true, dated_reason: REASON }, 1)
  assert.deepEqual([newer.signal, newer.source_url, newer.event_date, newer.date_status, newer.event_date_proof], [LEAD.signal, LEAD.evidence_url, day(5), 'verified', 'page_bound'])
  // a day the lead only claims (not found on its page) is no rival to a checked reason
  const claimed = runner.discoveredLead({ ...LEAD, date: day(5), date_source: 'index', date_on_page: false, dated_reason: REASON }, 1)
  assert.deepEqual([claimed.source_url, claimed.event_date, claimed.date_status], [REASON.source_url, REASON.date, 'verified'])
})

test('a lead whose proof is not confirmed stores no reason at all', () => {
  for (const proof of ['unseen', 'listed', 'company_not_on_page', 'gone'] as const) {
    const stored = runner.discoveredLead({ ...LEAD, proof, dated_reason: REASON }, 1)
    assert.deepEqual([stored.signal, stored.source_url, stored.event_date, stored.date_status], [LEAD.signal, LEAD.evidence_url, null, 'undated'], proof)
  }
})

test('shown early, then researched: the same row takes the reason, its link and its day, and later saves find it by either address', () => {
  const { db, job } = seed()
  stream(db, job, LEAD)
  const early = rows(db)
  assert.deepEqual([early.length, early[0].source_url, early[0].event_date, early[0].date_status], [1, LEAD.evidence_url, null, 'undated'])
  const done = { ...LEAD, contact_research: RESEARCHED, dated_reason: REASON }
  stream(db, job, done)
  const after = rows(db)
  assert.equal(after.length, 1)
  assert.equal(after[0].id, early[0].id, 'the lead shown early is the lead that is updated')
  assert.deepEqual([after[0].signal, after[0].source_url, after[0].evidence_excerpt, after[0].event_date, after[0].date_status, after[0].event_date_proof, after[0].event_date_proof_note],
    [REASON.text, REASON.source_url, REASON.quote, REASON.date, 'verified', 'page_structured', REASON.note])
  // the same lead saved again, and then again with the person its research found, is still that one row
  stream(db, job, done)
  stream(db, job, { ...done, person: 'Dana Ruiz', title: 'Operations Manager', person_source_url: 'https://northfield.example/team' })
  const last = rows(db)
  assert.deepEqual([last.length, last[0].id, last[0].name, last[0].source_url, last[0].event_date], [1, early[0].id, 'Dana Ruiz', REASON.source_url, REASON.date])
  assert.equal(db.prepare("SELECT count(*) FROM lead_enrichments WHERE lead_id=? AND connector='discover' AND kind='person'").pluck().get(early[0].id), 1)
  db.close()
})

test('a reason found on the very page the lead was first shown on still dates the stored row', () => {
  const { db, job } = seed()
  stream(db, job, LEAD)
  stream(db, job, { ...LEAD, contact_research: RESEARCHED, dated_reason: { ...REASON, source_url: LEAD.evidence_url, proof: 'page_bound', note: 'the date is printed on the page beside the quote' } })
  const [row] = rows(db)
  assert.deepEqual([rows(db).length, row.signal, row.source_url, row.event_date, row.date_status, row.event_date_proof], [1, REASON.text, LEAD.evidence_url, REASON.date, 'verified', 'page_bound'])
  db.close()
})

test('research that ends with no reason leaves the stored source link and date fields as they were', () => {
  const { db, job } = seed()
  stream(db, job, LEAD)
  stream(db, job, { ...LEAD, contact_research: RESEARCHED })
  const [row] = rows(db)
  assert.deepEqual([row.source_url, row.event_date, row.date_status, row.event_date_proof], [LEAD.evidence_url, null, 'undated', null])
  db.close()
})

test('an item kept without a date updates the signal and its link, and the lead stays undated', () => {
  const { db, job } = seed()
  stream(db, job, LEAD)
  stream(db, job, { ...LEAD, contact_research: RESEARCHED, dated_reason: { ...REASON, date: null, proof: null, note: null } })
  const [row] = rows(db)
  assert.deepEqual([row.signal, row.source_url, row.evidence_excerpt, row.event_date, row.date_status, row.event_date_proof], [REASON.text, REASON.source_url, REASON.quote, null, 'undated', null])
  db.close()
})

test('two organisations that cite the same public page are two leads', () => {
  const { db, job } = seed()
  stream(db, job, { ...LEAD, contact_research: RESEARCHED, dated_reason: REASON })
  stream(db, job, { ...LEAD, company: 'Harbour Lane Dental', domain: 'harbourlane.example', evidence_url: 'https://harbourlane.example/about', contact_research: RESEARCHED, dated_reason: REASON })
  assert.deepEqual(rows(db).map(r => [r.company, r.source_url]), [['Harbour Lane Dental', REASON.source_url], ['Northfield Supply', REASON.source_url]])
  db.close()
})

test('a day the proof page declares in its own typed markup is saved, not silently dropped by the stored CHECK', () => {
  const { db, job } = seed()
  stream(db, job, { ...LEAD, date: day(5), date_source: 'page', date_on_page: true, date_on_page_field: 'Article.datePublished' })
  const [row] = rows(db)
  assert.deepEqual([row?.event_date, row?.date_status, row?.event_date_proof], [day(5), 'verified', 'page_structured'])
  db.close()
})

test('a database made with the two-kind CHECK is widened in place: it then takes page_structured, keeps every row and still refuses an unknown kind', () => {
  const { db, job } = seed()
  stream(db, job, LEAD)
  const WIDE = "event_date_proof IN ('page_bound','ats_structured','page_structured'))", OLD = "event_date_proof IN ('page_bound','ats_structured'))"
  assert.equal(widenStoredCheck(db, 'leads', WIDE, OLD), true, 'the fixture is a table as older databases have it')
  assert.throws(() => db.prepare("UPDATE leads SET event_date_proof='page_structured'").run(), /CHECK/i, 'the old CHECK is real')
  const before = rows(db)
  migrateAllSqlite(db)
  assert.deepEqual(rows(db), before, 'no row changes')
  assert.equal(db.prepare("UPDATE leads SET event_date_proof='page_structured'").run().changes, 1)
  assert.throws(() => db.prepare("UPDATE leads SET event_date_proof='model_said_so'").run(), /CHECK/i)
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='leads'").pluck().get()
  migrateAllSqlite(db)
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name='leads'").pluck().get(), sql, 'a second run changes nothing')
  assert.equal(widenStoredCheck(db, 'leads', 'a text the table does not contain', 'x'), false)
  db.close()
})
