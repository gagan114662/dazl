// Seeds a throwaway SQLite file for test/ui/leads-rows-1038.ui.mjs: every app migration, a signed-in user A and ONE finished
// discovery search of 38 leads. The mix is the one a real finished search on production returned (December 2026): 28 profile
// fits to decide, 10 research only (4 with a published company contact, 6 without, 2 of them held for a source review), none
// with a dated proof, 20 with a company main line, 15 with a company inbox, 8 with a LinkedIn profile, and a folded list of
// 192 matching companies. Names, sites, people and numbers are stand-ins; the enrichment values and labels are the ones the
// search engine writes.
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { audit, auditTryReserve } from '../../lib/connectors/store.ts'
import { claimKeysFor, type LeadRow } from '../../lib/enrich/index.ts'

const [dbPath, token, job] = process.argv.slice(2)
const db = new Database(dbPath)
migrateAllSqlite(db)
db.prepare("INSERT INTO users (id, email, password_hash, salt, email_verified_at) VALUES ('A', 'a@example.test', 'x', 'y', 1)").run()
db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').run(createHash('sha256').update(token).digest('hex'), 'A', Math.floor(Date.now() / 1000) + 3600)
const now = Math.floor(Date.now() / 1000), day = new Date().toISOString().slice(0, 10)
// The schema only accepts leads while a search runs; it finishes below.
db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, attempts, candidates, created_at, claimed_at) VALUES (?, 'A', 'x', '(from request)', '-', 'Dental clinics in Lakeside', 'running', 1, 40, ?, ?)").run(job, now - 900, now - 890)

const NAMED = 'Named person found, but no verified email or LinkedIn match'
const LINKEDIN = 'Named buyer’s LinkedIn verified; no work email found'
const NOBODY = 'No named buying-role person could be verified'
const WEAK = 'Proof weak: the source names the company, but no sentence passed the check'
// q: graded a profile fit. p: a named person with a title; u: a person whose role is not confirmed. d: own website, identity
// checked. ph: company main line. ib: company inbox (role mailbox, the inbox email and its mail check). li: LinkedIn profile.
// x: a contact rejected for its place. cl: words missing from the cited evidence. nd: no website confirmed.
const MIX: [count: number, kinds: string, research: string, review?: string][] = [
  [9, 'q p d ph ib', NAMED], [3, 'q p', NAMED], [2, 'q', NOBODY], [2, 'q p d ph', NAMED], [2, 'q p d', NAMED],
  [2, 'q p x', NAMED], [2, 'q p d ib li', LINKEDIN], [2, 'q d ph', NOBODY], [1, 'q p d ph li', LINKEDIN],
  [1, 'q u d ph ib li', LINKEDIN], [1, 'q d ph ib', NOBODY], [1, 'q p', NOBODY],
  [1, 'p li', LINKEDIN], [1, 'p d ph ib', NAMED], [1, 'p d ph', NAMED], [1, 'u d ph ib li', LINKEDIN], [1, 'p d ph li', LINKEDIN],
  [1, 'p nd', NAMED], [1, 'x', WEAK], [1, 'p', NAMED], [1, 'p li cl', WEAK, 'source_review_required'], [1, 'cl', WEAK, 'source_review_required'],
]
const NAMES = ['Lakeside North Dentistry', 'Harbour Family Dental Care', 'Dentistry on Main Street', 'Lakeside Children’s Dental Centre',
  'Trafalgar Heights Dental', 'Glen Abbey Orthodontics', 'Bronte Village Dental Office', 'Maple Grove Dental Centre']
const PEOPLE = ['Dana Ruiz', 'Sam Lee', 'Pat Morgan', 'Alex Chen', 'Jordan Patel', 'Riley Brooks', 'Casey Nguyen', 'Morgan Diaz', 'Taylor Singh']
const addLead = db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, score, evidence_excerpt, date_status, confidence, review_reason, fit, intent, why, company_domain, source_kind, created_at)
  VALUES (?, ?, ?, ?, ?, ?, 65, ?, 'undated', 65, ?, 4, 0, ?, ?, 'discover', ?)`)
const addRow = db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, confidence, source_url, source_date, retrieved_at) VALUES (?, ?, 'A', ?, ?, ?, ?, NULL, ?, ?, ?)")
let n = 0, r = 0
for (const [count, kinds, research, review] of MIX) for (let k = 0; k < count; k++) {
  n++
  const id = n.toString(16).padStart(24, 'c'), company = `${NAMES[n % NAMES.length]} ${n}`, has = new Set(kinds.split(' '))
  const site = has.has('nd') ? null : `lakeside-dental-${n}.example.ca`, home = `https://${site ?? `listings.example/${n}`}/`
  const person = has.has('p') || has.has('u') ? PEOPLE[n % PEOPLE.length] : ''
  addLead.run(id, job, person, company, `${company} is a family dental practice welcoming new patients, with emergency, cosmetic and children’s dentistry in Lakeside.`,
    home, `Welcome to ${company}. We are a family dental practice welcoming new patients of all ages in Lakeside.`, review ?? null,
    `${company} matches a dental clinic in the place you asked for.`, site, now - 600 + n)
  const row = (connector: string, kind: string, value: string, label: string | null, page = home) => addRow.run(`e${++r}`.padStart(24, '0'), id, connector, kind, value, label, page, day, now - 300)
  row('discover', 'contact_research', research, 'Contact research result')
  if (has.has('q')) row('discover', 'qualification', 'MATCH 90/100: A family dental practice serving the Lakeside community.', 'Qualified against your customer profile')
  if (has.has('p')) row('discover', 'person', `${person}, DMD`, 'named on a public page', home + 'team')
  if (has.has('u')) row('discover', 'person', person, 'contact found, role not confirmed', home + 'team')
  if (has.has('li')) row('discover', 'linkedin', `https://www.linkedin.com/in/${person.toLowerCase().replace(' ', '-')}-${n}/`, 'linked from a public page', home + 'team')
  if (has.has('d')) {
    row('sitecrawl', 'domain', `${site}|evidence_own_domain`, 'domain-basis-v1:evidence_own_domain')
    row('sitecrawl', 'domain_check', `${site}|identity_checked`, 'identity-check-v2: homepage names the company and the place or address agrees')
  }
  if (has.has('ph')) row('sitecrawl', 'company_phone', `(905) 555-${String(100 + n).padStart(4, '0')}`, 'Company main line', home + 'contact')
  if (has.has('ib')) {
    row('sitecrawl', 'company_route', `info@${site}`, "the company's own published role mailbox: a company contact route, not the buyer's email", home + 'contact')
    row('discover', 'email', `info@${site}`, 'company inbox printed on its own website', home + 'contact')
    row('scan:deliverability', 'deliverability', `@${site}|mx_found`, null)
  }
  if (has.has('x')) row('sitecrawl', 'contact_rejected', 'contact rejected: location mismatch another place vs lakeside', 'contact_location_mismatch')
  if (has.has('cl')) row('discover', 'claim_lacks', 'family, own, practice', 'Words missing from the cited evidence')
  if (has.has('nd')) row('sitecrawl', 'domain_unresolved', 'No company website confirmed', 'domain-unresolved-v1:not_confirmed')
}
db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status) VALUES (?, 'A', ?, ?, ?, ?, 'draft')")
  .run('b'.repeat(24), 'c'.repeat(23) + '1', 'buyer@fixture.example', 'A question about your practice', 'Would you be open to a short conversation about your practice?')
const list = { id: 'f'.repeat(24), release: '2026-12-16.0', total: 192, kept: 192, with_website: 149, with_email: 101, places: ['Lakeside, Ontario, Canada'], kinds: ['dental_clinic'] }
db.prepare("UPDATE scan_jobs SET status = 'done', finished_at = ?, verified = 36, needs_review = 2, dropped = 2, drop_reasons = ?, live_progress = ? WHERE id = ?")
  .run(now - 60, JSON.stringify({ ruled_out_by_research: 2 }), JSON.stringify({ list }), job)
const interruptedLead = db.prepare('SELECT id, company, company_domain FROM leads WHERE scan_job_id = ? AND company_domain IS NOT NULL ORDER BY id LIMIT 1').get(job) as LeadRow
const lookup = claimKeysFor(interruptedLead).stepPeople
auditTryReserve(db, { tenantId: 'A', connector: 'enrich:apollo', jobId: job, lookup, status: 'reserved', results: 0 })
db.prepare('UPDATE connector_claims SET claimed_at = ? WHERE scan_job_id = ? AND lookup = ?').run(now - 16 * 60, job, lookup)
audit(db, { tenantId: 'A', connector: 'enrich:apollo', jobId: job, lookup, status: 'rate_limited', results: 0 })
db.prepare('UPDATE scan_jobs SET created_at = ?, enrich_started_at = ? WHERE id = ?').run(now - 30 * 60, now - 11 * 60, job)
db.prepare("INSERT INTO scan_source_runs (job_id, attempt, collector, status, candidate_count, inserted_count) VALUES (?, 1, 'search:claude_discover', 'partial:1_of_3', 40, ?)").run(job, n)
db.close()
