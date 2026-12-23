import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
// Quest for the owner, 2026-12-14: a company the qualify step graded MATCH at 80 or more, with a real contact, is Ready without a dated
// reason, labeled "profile fit" and ranked below dated leads. Every other hold stays.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { discoverDateHold, discoverHeatRank, discoverProfileFit, discoverState, profileFitScore, PROFILE_FIT_BAR } from '../lib/discover/card.ts'
import { currentnessHeld, currentnessHeldFromRow, currentnessRowsForJob } from '../lib/outreach/currentness.ts'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { seedOffers } from './helpers/seed-offer.ts'

const person = { connector: 'discover', kind: 'person', value: 'Dana Ruiz, Practice Owner', label: 'named on a public page', source_url: 'https://northwind-dental.example/team' }
const email = { connector: 'discover', kind: 'email', value: 'dana@northwind-dental.example', label: 'email verified on source page', source_url: 'https://northwind-dental.example/contact' }
const graded = (v: string) => ({ connector: 'discover', kind: 'qualification', value: v, label: 'Qualified against your customer profile', source_url: 'https://northwind-dental.example/' })
const recent = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10)
const future = new Date(Date.now() + 400 * 86_400_000).toISOString().slice(0, 10)
type Enr = { connector: string; kind: string; value: string; label: string | null; source_url: string; retrieved_at?: number }
const lead = (enrichments: Enr[], o: Record<string, unknown> = {}) => ({ id: 'a'.repeat(24), company: 'Northwind Dental', name: 'Dana Ruiz', signal: 'Runs three dental clinics in Auckland', source_url: 'https://northwind-dental.example/', evidence_excerpt: 'Northwind Dental runs three clinics', event_date: null, date_status: null, review_reason: null, fit: 4, intent: 3, why: 'Runs three clinics and books patients online.', icp_match: null, company_domain: 'northwind-dental.example', contact: null, confidence: 80, source_kind: 'discover', enrichments: enrichments.includes(email) ? [...enrichments, acceptedMailbox(email.value)] : enrichments, ...o })

test('the qualify grade is read only as MATCH with a score out of 100', () => {
  assert.equal(profileFitScore({ enrichments: [graded('MATCH 85/100: we run three clinics')] }), 85)
  assert.equal(profileFitScore({ qualification: 'MATCH 92/100: x' }), 92)
  for (const v of ['UNSURE 95/100: x', 'NO 99/100: x', 'MATCH 185/100: x', 'match 90/100', 'score 90']) assert.equal(profileFitScore({ enrichments: [graded(v)] }), null, v)
  // another connector's row of the same kind is not the qualify step's
  assert.equal(profileFitScore({ enrichments: [{ ...graded('MATCH 90/100: x'), connector: 'apollo' }] }), null)
  assert.equal(PROFILE_FIT_BAR, 80)
})

test('an undated lead graded MATCH 80+ with a real contact is Ready, as a profile fit', () => {
  const undated = lead([person, email])
  assert.match(discoverDateHold(undated)!, /has no date/)
  assert.equal(discoverState(undated as never), 'research')
  const fit = lead([person, email, graded('MATCH 84/100: three clinics')])
  assert.equal(discoverDateHold(fit), null)
  assert.equal(discoverState(fit as never), 'ready_email')
  assert.equal(discoverProfileFit(fit), true)
  // the bar is 80, and a grade under it lifts nothing
  assert.equal(discoverState(lead([person, email, graded('MATCH 79/100: x')]) as never), 'research')
  assert.equal(discoverState(lead([person, email, graded('MATCH 80/100: x')]) as never), 'ready_email')
  // no real contact: still not Ready
  assert.notEqual(discoverState(lead([graded('MATCH 95/100: x')], { name: null }) as never), 'ready_email')
})

test('a date in the future is still not trusted, and every other hold stays', () => {
  const g = graded('MATCH 95/100: x')
  assert.match(discoverDateHold(lead([person, email, g], { event_date: future }))!, /in the future/)
  assert.equal(discoverState(lead([person, email, g], { fit: 1 }) as never), 'research')
  assert.equal(discoverState(lead([person, email, g], { quarantined_at: 1 }) as never), 'rejected')
  assert.equal(discoverState(lead([person, email, g], { gate_held: true }) as never), 'research')
})

test('a dated lead is not a profile fit, and profile fits rank after dated Ready leads', () => {
  const dated = lead([person, email, graded('MATCH 90/100: x')], { event_date: recent, date_status: 'verified' })
  assert.equal(discoverProfileFit(dated), false)
  const fit = lead([person, email, graded('MATCH 90/100: x')])
  const r = discoverHeatRank(fit as never)
  assert.ok(r > 1 && r < 2, `profile fit rank ${r} sits after dated Ready (1) and public requests (1.5), before everything else (2)`)
  assert.equal(discoverState(dated as never), 'ready_email')
  assert.ok(discoverHeatRank(dated as never) <= 1)
})

test('the draft and approve gate read the same grade from the server row', () => {
  const row = { source_kind: 'discover', timing_note: null, human_confirmed_at: null, human_confirmed_from: null, review_reason: null, confidence: 80, event_date: null, icp: null, query: null, run_budget: null }
  assert.equal(currentnessHeldFromRow(row, new Date(), () => false, () => false), true)
  assert.equal(currentnessHeldFromRow({ ...row, qualification: 'MATCH 88/100: x' }, new Date(), () => false, () => false), false)
  assert.equal(currentnessHeldFromRow({ ...row, qualification: 'UNSURE 88/100: x' }, new Date(), () => false, () => false), true)

})

test('the card says "profile fit" so nobody reads it as timely', () => {
  const src = readFileSync(new URL('../app/app/leads/lead-heat-badge.tsx', import.meta.url), 'utf8')
  assert.ok(src.includes("heat==='READY'&&discoverProfileFit(lead)"))
  assert.ok(src.includes('{PROFILE_FIT_LABEL}'))
})

test('the server reads take the best grade from the enrichment store, and an unreadable store keeps the hold', () => {
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); seedOffers(db); migrateConnectors(db)
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'roofing', location: 'Toronto' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  db.prepare("INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, source_kind) VALUES ('L1', ?, 'Northside', 'pat@northside.example', 'Undated', 'https://northside.example', 'discover')").run(job)
  const grade = (id: string, v: string) => db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, source_url, source_date, retrieved_at, confidence) VALUES (?, 'L1', 'A', 'discover', 'qualification', ?, 'q', 'https://northside.example', '2026-12-01', '2026-12-14', 0.9)").run(id, v)
  assert.equal(currentnessHeld(db, 'A', 'L1', new Date(), () => false), true, 'no grade: the undated lead is held')
  grade('g1', 'MATCH 79/100: close'); assert.equal(currentnessHeld(db, 'A', 'L1', new Date(), () => false), true)
  grade('g2', 'MATCH 100/100: exact'); assert.equal(currentnessHeld(db, 'A', 'L1', new Date(), () => false), false, 'best grade, not text MAX')
  assert.equal(currentnessHeld(db, 'B', 'L1', new Date(), () => false), false, 'another tenant has no such lead')
  assert.equal(currentnessRowsForJob(db, 'A', job, ['L1']).get('L1')?.qualification, 'MATCH 100/100: exact')
  db.exec('DROP TABLE lead_enrichments')
  assert.equal(currentnessHeld(db, 'A', 'L1', new Date(), () => false), true, 'unreadable store: fail closed')
  assert.equal(currentnessRowsForJob(db, 'A', job, ['L1']).get('L1')?.qualification, null)
})

test('the server counts read the qualify grade, so a profile fit is Ready in the counts as on its card', async () => {
  const { discoverStoredSql, discoverStatesFromRows, DISCOVER_LEAD_COLUMNS } = await import('../lib/discover/state-db.ts')
  const db = new Database(':memory:'); migrateScan(db); migrateOutreach(db); seedOffers(db); migrateConnectors(db)
  const job = createJob(db, 'A', { business_name: 'Acme', industry: 'dental', location: 'Halifax' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const add = (id: string, name: string, domain: string) => db.prepare("INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, source_kind, company_domain, fit, intent, why) VALUES (?, ?, ?, 'Clinic', 'Undated page', ?, 'discover', ?, 4, 3, 'Founder of a privately owned clinic that books patients online.')").run(id, job, name, `https://${domain}/`, domain)
  let n = 0
  const enr = (lead: string, kind: string, value: string, label: string, url: string) => db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, source_url, source_date, retrieved_at, confidence) VALUES (?, ?, 'A', 'discover', ?, ?, ?, ?, '2026-12-15', ?, null)").run(`e${++n}`, lead, kind, value, label, url, 1797295000 + n)
  // a founder with a LinkedIn profile, and only the clinic's shared inbox published: graded MATCH 98
  add('L1', 'Catherine Moss', 'embrace.example')
  enr('L1', 'person', 'Catherine Moss, Founder', 'named on a public page', 'https://embrace.example/about/')
  enr('L1', 'linkedin', 'https://ca.linkedin.com/in/catherine-moss-1', 'linked from a public page', 'https://embrace.example/about/')
  enr('L1', 'email', 'hello@embrace.example', 'company inbox printed on its own website', 'https://embrace.example/')
  enr('L1', 'deliverability', '@embrace.example|mx_found', '', 'https://embrace.example/')
  // a named owner with their own published address: graded MATCH 84
  add('L2', 'Dana Ruiz', 'northwind.example')
  enr('L2', 'person', 'Dana Ruiz, Practice Owner', 'named on a public page', 'https://northwind.example/team')
  enr('L2', 'email', 'dana@northwind.example', 'email verified on source page', 'https://northwind.example/contact')
  enr('L2', 'deliverability', 'dana@northwind.example|accepted', '', 'https://northwind.example/contact')
  const states = () => {
    const rows = db.prepare(`SELECT l.id, l.scan_job_id, l.review_reason, l.human_confirmed_from, l.quarantined_at, ${DISCOVER_LEAD_COLUMNS} FROM leads l WHERE l.scan_job_id = ?`).all(job) as never[]
    return discoverStatesFromRows(rows, db.prepare(discoverStoredSql(1)).all('A', 'A', job) as never[]).get(job)!
  }
  assert.equal(states().get('L1'), 'research', 'ungraded and undated: held')
  assert.equal(states().get('L2'), 'research')
  enr('L1', 'qualification', 'MATCH 98/100: Privately owned and locally grown', 'Qualified against your customer profile', 'https://embrace.example/')
  enr('L2', 'qualification', 'MATCH 84/100: three clinics', 'Qualified against your customer profile', 'https://northwind.example/')
  assert.equal(states().get('L1'), 'ready_email', 'the graded clinic has a routing-checked company inbox')
  db.prepare("DELETE FROM lead_enrichments WHERE lead_id = 'L1' AND kind = 'email'").run()
  assert.equal(states().get('L1'), 'ready_linkedin')
  assert.equal(states().get('L2'), 'ready_email')
  // another workspace's grade is never read
  db.prepare("UPDATE lead_enrichments SET tenant_id = 'B' WHERE kind = 'qualification'").run()
  assert.equal(states().get('L2'), 'research')
})
