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
type Enr = { connector: string; kind: string; value: string; label: string; source_url: string }
const lead = (enrichments: Enr[], o: Record<string, unknown> = {}) => ({ id: 'a'.repeat(24), company: 'Northwind Dental', name: 'Dana Ruiz', signal: 'Runs three dental clinics in Auckland', source_url: 'https://northwind-dental.example/', evidence_excerpt: 'Northwind Dental runs three clinics', event_date: null, date_status: null, review_reason: null, fit: 4, intent: 3, why: 'Runs three clinics and books patients online.', icp_match: null, company_domain: 'northwind-dental.example', contact: null, confidence: 80, source_kind: 'discover', enrichments, ...o })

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
  if (discoverState(dated as never) === 'ready_email') assert.ok(discoverHeatRank(dated as never) <= 1)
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
