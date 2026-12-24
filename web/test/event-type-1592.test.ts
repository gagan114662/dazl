// #1592: the event type research finds is stored on the saved lead, and a search that asks for a company event keeps companies with no
// proven one apart from its results. Invented companies and pages; the model and the web are canned.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { discoveredLead, streamDiscoveryLeadProgress } from '../lib/scan/runner.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { currentnessHeld, windowHeld } from '../lib/outreach/currentness.ts'
import { discoverStatesFromRows, discoverStatesForDb, type DiscoverLeadRow, type DiscoverStoredRow } from '../lib/discover/state-db.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { routedDomain } from './helpers/mailbox-evidence.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const ago = (days: number) => new Date(Date.now() - days * 86_400_000)
const iso = (d: Date) => d.toISOString().slice(0, 10)
const day = ago(20), printed = day.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const news = 'https://news.example/harbour-ledger', about = 'https://harbourledger.example/about'
const eventQuote = `On ${printed}, Harbour Ledger raised a seed round of $4 million.`
const aboutQuote = 'Harbour Ledger builds bookkeeping software for small shops.'
const pages: Record<string, SeenPage> = {
  [news]: { url: news, title: 'Harbour Ledger raises seed round', page_age: null, text: `${eventQuote} The company is based in London.` },
  [about]: { url: about, title: 'Harbour Ledger', page_age: null, text: `Harbour Ledger. ${aboutQuote} Dana Ruiz, Founder. dana.ruiz@harbourledger.example.` },
}
const seedAt = (url: string) => ({ company: 'Harbour Ledger', domain: null, person: null, title: null, email: null, email_source_url: null, person_source_url: null, linkedin_url: null, signal: 'Raised a seed round', signal_date: null, why: 'a new round',
  evidence_url: url, evidence_quote: null, proof: 'listed', confidence: 'medium' }) as unknown as CheckedLead
const record = { domain: 'harbourledger.example', person: 'Dana Ruiz', title: 'Founder', person_source_url: about, email: 'dana.ruiz@harbourledger.example', email_source_url: about,
  evidence_url: news, evidence_quote: eventQuote, signal: eventQuote, signal_date: iso(day), event_kind: 'funding', why: 'a new round pays for tools', competitive_relation: 'end_buyer', status: 'complete' }
const FUNDING = 'London fintech startups that just raised a seed or Series A'

async function research(brief: string, answers: Record<string, unknown>[], seed = seedAt(news), web = pages) {
  const prompts: string[] = []
  const lead = await researchBuyer(seed, { location: 'London', offer: 'Payroll software', roles: ['Founder'], brief }, {
    search: async () => [], read: async url => web[url] ?? null, mx: async () => true, publish: () => {},
    initialEvidence: Object.values(web),
    ask: async prompt => { prompts.push(prompt); return answers[Math.min(prompts.length, answers.length) - 1] },
  })
  return { lead, prompts }
}
const finish = (o: Record<string, unknown> = {}) => ({ action: 'finish', record: { ...record, ...o } })

test('the event type the research names reaches the lead as its stored signal type', async () => {
  const { lead, prompts } = await research(FUNDING, [finish()])
  assert.equal(lead.date, iso(day)); assert.equal(lead.evidence_url, news)
  assert.equal(lead.event_kind, 'funding')
  assert.equal(discoveredLead(lead, 1).signal_kind, 'raised_funding')
  assert.equal(discoveredLead({ ...lead, event_kind: 'other' }, 1).signal_kind, 'other_event', 'a new unclassified event stays typed instead of looking legacy')
  assert.match(prompts[0], /event_kind/, 'the research turn is told about the field')
})

test('a type is kept only for the sentence that proves it', async () => {
  for (const event_kind of ['none', 'Funding', 'merger', null, 7]) assert.equal((await research(FUNDING, [finish({ event_kind })])).lead.event_kind, undefined, String(event_kind))
  const invented = 'Harbour Ledger raised a second round of $90 million last week.'
  const { lead } = await research(FUNDING, [finish({ evidence_quote: invented, signal: invented })])
  assert.equal(lead.event_kind, undefined, 'the quoted sentence is not on the page')
  const merelyVerbatim = await research('Bookkeeping software companies in London', [finish({ evidence_url: about, evidence_quote: aboutQuote, signal: aboutQuote, signal_date: null, event_kind: 'funding' })], seedAt(about))
  assert.equal(merelyVerbatim.lead.event_kind, undefined, 'a verbatim non-event sentence does not retain a proposed event type')
})

test('a lead cited to an about page is sent back once to the page that states the event', async () => {
  const general = finish({ evidence_url: about, evidence_quote: aboutQuote, signal: aboutQuote, signal_date: null, event_kind: 'none' })
  const fixed = await research(FUNDING, [general, finish()], seedAt(about))
  assert.equal(fixed.prompts.length, 2)
  const feedback = fixed.prompts[1].split('LAST TOOL/VALIDATION RESULT: ')[1]
  assert.ok(feedback.includes(news) && feedback.includes('raised a seed round'), 'the page and its sentence are named')
  assert.deepEqual([fixed.lead.evidence_url, fixed.lead.date, fixed.lead.event_kind, fixed.lead.email], [news, iso(day), 'funding', record.email])
  // asked once: the same answer again ends the research, undated, with nothing invented
  const kept = await research(FUNDING, [general], seedAt(about))
  assert.equal(kept.prompts.length, 2)
  assert.deepEqual([kept.lead.evidence_url, kept.lead.date, kept.lead.event_kind], [about, null, undefined])
  // no page states the event, or the request asks for none: no extra turn
  assert.equal((await research(FUNDING, [general], seedAt(about), { [about]: pages[about] })).prompts.length, 1)
  assert.equal((await research('Bookkeeping software companies in London', [general], seedAt(about))).prompts.length, 1)
  // another company's event is not this company's
  const other = { ...pages, [news]: { ...pages[news], title: 'Funding news', text: `On ${printed}, Quill Bank raised a seed round of $4 million.` } }
  assert.equal((await research(FUNDING, [general], seedAt(about), other)).prompts.length, 1)
})

const rowOf = (db: Database.Database, id: string) => db.prepare('SELECT id, signal_kind, event_date, event_date_proof, source_url FROM leads WHERE scan_job_id = ?').all(id) as { id: string; signal_kind: string | null; event_date: string | null; event_date_proof: string | null }[]
function running(query: string) {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  const id = createQueryJob(db, 'T', { query, seller: 'Payroll software' })
  db.prepare("UPDATE scan_jobs SET status='running', attempts=1 WHERE id=?").run(id)
  return { db, id, job: db.prepare('SELECT * FROM scan_jobs WHERE id=?').get(id) as never }
}

test('a company shown before its research gets the type when the research ends, and loses it with the sentence', async () => {
  const { db, id, job } = running(FUNDING)
  const { lead } = await research(FUNDING, [finish()])
  const early = { ...lead }
  delete early.contact_research
  delete early.event_kind
  streamDiscoveryLeadProgress(db, job, { ...early, date: null, date_source: null, date_on_page: false, person: null, email: null } as CheckedLead)
  assert.deepEqual(rowOf(db, id).map(r => r.signal_kind), [null])
  streamDiscoveryLeadProgress(db, job, lead)
  assert.deepEqual(rowOf(db, id).map(r => [r.signal_kind, r.event_date]), [['raised_funding', iso(day)]])
  streamDiscoveryLeadProgress(db, job, { ...lead, event_kind: undefined, date: null, date_source: null, date_on_page: false })
  assert.deepEqual(rowOf(db, id).map(r => [r.signal_kind, r.event_date]), [[null, null]])
})

const stored: DiscoverStoredRow[] = [
  ...[
    { kind: 'person', value: 'Dana Ruiz, Founder', label: 'named on a public page', source_url: about },
    { kind: 'email', value: 'dana@harbourledger.example', label: 'email verified on source page', source_url: about },
    { kind: 'qualification', value: `MATCH 92/100: ${aboutQuote}`, label: 'Qualified against your customer profile', source_url: about },
  ].map(r => ({ lead_id: 'L', connector: 'discover', ...r })),
  // Hold routing constant so a missing event is the reason a buyer stays out of Ready.
  { lead_id: 'L', ...routedDomain('harbourledger.example') },
]
const base = { id: 'L', scan_job_id: 'J', name: 'Dana Ruiz', company_domain: 'harbourledger.example', review_reason: null, human_confirmed_from: null, timing_note: null, fit: 4, intent: 3, quarantined_at: null,
  source_kind: 'discover', why: 'A new round pays for new payroll tools.', signal: aboutQuote, source_url: about, event_date: null, event_date_proof: null, signal_kind: null, icp: null, run_budget: null }
const event = { event_date: iso(day), event_date_proof: 'page_bound', signal: eventQuote, source_url: news }
const state = (query: string, o: Record<string, unknown> = {}) => discoverStatesFromRows([{ ...base, query, ...o } as DiscoverLeadRow], stored).get('J')?.get('L')

test('a request for an event does not list a good-fit company with no proven event as ready', () => {
  assert.equal(state('Fintech companies in London'), 'ready_email', 'a request for no event keeps its profile fits')
  assert.equal(state('Companies hiring a payroll manager'), 'ready_email', 'a hiring request is not a company-event request')
  assert.equal(state('Agencies that have not raised funding'), 'ready_email', 'an event the request rules out is not asked for')
  assert.equal(state(FUNDING), 'research')
  assert.equal(state(FUNDING, { ...event, signal_kind: 'raised_funding' }), 'ready_email')
  assert.equal(state(FUNDING, event), 'ready_email', 'a proven dated event saved before types were stored still counts')
  assert.equal(state(FUNDING, { ...event, event_date_proof: null, signal_kind: 'raised_funding', timing_note: 'The page prints no date. This is the day the search index dates the page.' }), 'research', 'the day a search index gives is not the day of the event')
  assert.equal(state(FUNDING, { ...event, signal_kind: 'customer_win' }), 'research', 'another kind of event is not the one asked for')
  assert.equal(state(FUNDING, { ...event, signal_kind: 'other_event' }), 'research', 'a new unclassified event is not mistaken for a legacy untyped lead')
  assert.equal(state(FUNDING, { ...event, event_date_proof: 'ats_structured', signal: 'Hiring a payroll manager' }), 'research', 'a job posting is not a funding round')
  assert.equal(state('Startups that raised funding or are hiring a payroll manager', { ...event, event_date_proof: 'ats_structured', signal: 'Hiring a payroll manager' }), 'ready_email', 'either sign answers this request')
  assert.equal(state('Clinics opening a new location or expanding', { ...event, signal_kind: 'product_launch' }), 'ready_email', 'a launch and an opening are one family')
  assert.equal(state('Firms that recently merged', { ...event, signal_kind: 'expansion' }), 'ready_email', 'an event with no type of its own accepts any')
  assert.equal(state('Firms that recently merged', { ...event, signal_kind: 'other_event' }), 'ready_email', 'the unclassified event marker answers a generic event request')
})

test('the draft gate, the counts and the page agree on it, and only discovery leads are read this way', async () => {
  const { db, id } = running(FUNDING)
  db.prepare("INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, source_kind, fit, intent, why, confidence) VALUES ('L', ?, 'Dana Ruiz', 'Harbour Ledger', 'harbourledger.example', ?, ?, 'discover', 4, 3, ?, 85)").run(id, aboutQuote, about, base.why)
  stored.forEach((r, i) => db.prepare('INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, source_url, source_date, retrieved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)').run(`e${i}`, 'L', 'T', r.connector, r.kind, r.value, r.label, r.source_url, iso(day)))
  const both = async () => [currentnessHeld(db, 'T', 'L'), (await discoverStatesForDb(sqliteDb(db), 'T', [id])).get(id)?.get('L')]
  assert.deepEqual(await both(), [true, 'research'])
  db.prepare("UPDATE leads SET event_date=?, event_date_proof='page_bound', signal=?, source_url=?, signal_kind='raised_funding' WHERE id='L'").run(iso(day), eventQuote, news)
  assert.deepEqual(await both(), [false, 'ready_email'])
  db.prepare("UPDATE leads SET signal_kind='customer_win' WHERE id='L'").run()
  assert.deepEqual(await both(), [true, 'research'])
  assert.equal(windowHeld({ event_date: null, icp: null, query: FUNDING, source_kind: 'news' }, new Date()), false)
})

test('the Leads page lists those companies under their own heading, in plain words', async () => {
  const { splitNoEvent } = await import('../lib/scan/leads-view.ts')
  const { discoverDateHold } = await import('../lib/discover/card.ts')
  const rows = [{ id: 'a', event_missing: true }, { id: 'b' }, { id: 'c', event_missing: true, quarantined_at: 5 }, { id: 'd', event_missing: false }]
  const { noEvent, other } = splitNoEvent(rows)
  assert.deepEqual([noEvent.map(r => r.id), other.map(r => r.id)], [['a'], ['b', 'c', 'd']])
  assert.match(discoverDateHold({ window_held: true, event_missing: true, event_date: null })!, /^No event found\./)
  assert.match(discoverDateHold({ window_held: true, event_date: null })!, /time window/, 'a missed window keeps its own words')
})
