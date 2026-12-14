// docs/SPEC.md rule 3: "Fixed numeric caps scale with the number of companies found, or live in config. None silently drop leads."
// The ordinary people pass (lib/people/people-search.ts) used to search a fixed 5 companies and keep 3 people each, and never said
// what it left out. These tests prove it now searches every company found, keeps the per-company count and time limit as settings,
// and counts the companies it did not reach. TEST-ONLY fixtures: invented company names, TinyFish stubbed, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { findPeople, peopleCompanyCeiling, peopleDeadlineMs, peoplePerCompany, peopleStatsDetail, peopleTraceMessage, DEADLINE_MS, DEADLINE_MAX_MS, PEOPLE_PER_COMPANY, type PeopleStats } from '../lib/people/people-search.ts'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateTinyfish, resetTinyfishState } from '../lib/search/tinyfish.ts'
import { confirmDomain, domainOf } from './helpers/people-held-fixture.ts'

const ICP = { summary: 's', who: ['Head of Sales'], industries: [], sizes: [], where: [], signals: [], exclude: [], country: 'US', language: 'en' }
const env = { TINYFISH_API_KEY: 'k', TINYFISH_ENABLED: '1', TINYFISH_TENANT_DAILY: '500', TINYFISH_PER_MINUTE: '500' }
const name = (i: number) => `Company${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))} Labs`
function setup(n: number) {
  const db = new Database(':memory:'); migrateScan(db); migrateConnectors(db); migrateTinyfish(db); resetTinyfishState()
  const job = createJob(db, 'A', { business_name: 'Seller', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running', icp = ? WHERE id = ?").run(JSON.stringify(ICP), job)
  const ins = db.prepare('INSERT INTO leads (id,scan_job_id,company,contact,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,?,?,?,?,?,?,?)')
  for (let i = 0; i < n; i++) { ins.run(`L${i}`, job, name(i), null, 's', `https://news.example.test/${i}`, 'e', 90, 100 - i); confirmDomain(db, `L${i}`, domainOf(name(i))) }
  return { db, job }
}
// Answers each profile search with `per` matching people for the company named in the query.
function stub(per = 1) {
  const queries: string[] = []
  const f = (async (u: string) => {
    const q = new URL(u).searchParams.get('query') ?? ''; queries.push(q)
    const company = /"([^"]+)"/.exec(q)?.[1] ?? 'x'
    const results = Array.from({ length: per }, (_, k) => ({ url: `https://www.linkedin.com/in/person-${queries.length}-${k}`, title: `${['Ann', 'Bea', 'Cal', 'Dov', 'Eli', 'Fay'][k]} ${name(queries.length - 1).replace(/ Labs$/, '').replace('Company', 'Lee')} - Head of Sales - ${company} | LinkedIn`, snippet: `Head of Sales · ${domainOf(company)}` }))
    return new Response(JSON.stringify({ results }))
  }) as unknown as typeof fetch
  return { f, queries }
}
const newStats = (): PeopleStats => ({ eligible: 0, held: 0, already_named: 0, searched: 0, results: 0, profiles: 0, refused: {}, failed: {} })
const people = (db: Database.Database) => db.prepare("SELECT lead_id FROM lead_enrichments WHERE connector = 'search:people' AND kind = 'person'").all() as { lead_id: string }[]

test('40 companies found: the ordinary pass searches all 40 (more than the old fixed 5) and reports nothing left out', async () => {
  const { db, job } = setup(40); const s = stub(); const stats = newStats()
  await findPeople(db, 'A', job, { env, fetchImpl: s.f, stats })
  assert.equal(s.queries.length, 40)
  assert.equal(new Set(people(db).map(p => p.lead_id)).size, 40, 'every company got its person')
  assert.equal(stats.searched, 40); assert.equal(stats.not_searched, undefined)
  assert.equal(peopleStatsDetail(stats).not_searched, undefined)
})

test('an operator ceiling bounds the pass; the companies it leaves are counted and said, never dropped silently', async () => {
  const { db, job } = setup(40); const s = stub(); const stats = newStats()
  const n = await findPeople(db, 'A', job, { env: { ...env, PEOPLE_SEARCH_MAX_COMPANIES: '15' }, fetchImpl: s.f, stats })
  assert.equal(s.queries.length, 15); assert.equal(stats.not_searched, 25)
  assert.equal(peopleStatsDetail(stats).not_searched, 25)
  assert.match(peopleTraceMessage(n, null, stats) ?? '', /25 more companies not searched for people yet/)
  // the tenant's daily count still binds: with room for 10 searches, 10 run and 30 are counted as not reached
  { const { db, job } = setup(40); const s = stub(); const stats = newStats()
    await findPeople(db, 'A', job, { env: { ...env, TINYFISH_TENANT_DAILY: '10' }, fetchImpl: s.f, stats })
    assert.equal(s.queries.length, 10, 'the account daily count is shared and still enforced') }
})

test('a stop part way (the time limit) leaves the rest counted as not searched', async () => {
  const { db, job } = setup(12); const stats = newStats(); let calls = 0
  const slow = (async (u: string) => { calls++; await new Promise(r => setTimeout(r, 30)); return stub().f(u) }) as unknown as typeof fetch
  const n = await findPeople(db, 'A', job, { env, fetchImpl: slow, stats, deadlineMs: 70 })
  assert.ok(calls < 12, `stopped early: ${calls}`)
  assert.equal(stats.not_searched, 12 - stats.searched)
  assert.match(peopleTraceMessage(n, 'deadline', stats) ?? '', /more compan(y|ies) not searched for people yet/)
})

test('people kept per company is a setting (default 3)', async () => {
  assert.equal(peoplePerCompany({}), PEOPLE_PER_COMPANY); assert.equal(PEOPLE_PER_COMPANY, 3)
  assert.equal(peoplePerCompany({ PEOPLE_SEARCH_PEOPLE_PER_COMPANY: '5' }), 5)
  for (const bad of ['0', '-1', 'x', '1.5', '']) assert.equal(peoplePerCompany({ PEOPLE_SEARCH_PEOPLE_PER_COMPANY: bad }), PEOPLE_PER_COMPANY, bad)
  { const { db, job } = setup(2); const s = stub(6); await findPeople(db, 'A', job, { env, fetchImpl: s.f }); assert.equal(people(db).length, 6, '3 each by default') }
  { const { db, job } = setup(2); const s = stub(6); await findPeople(db, 'A', job, { env: { ...env, PEOPLE_SEARCH_PEOPLE_PER_COMPANY: '5' }, fetchImpl: s.f }); assert.equal(people(db).length, 10, '5 each when set') }
})

test('the time limit grows with the companies found and stops at its ceiling (or the operator setting)', () => {
  assert.equal(peopleDeadlineMs(1, {}), DEADLINE_MS)
  assert.equal(peopleDeadlineMs(5, {}), DEADLINE_MS)
  assert.ok(peopleDeadlineMs(20, {}) > DEADLINE_MS)
  assert.equal(peopleDeadlineMs(10_000, {}), DEADLINE_MAX_MS)
  assert.equal(peopleDeadlineMs(10_000, { PEOPLE_SEARCH_DEADLINE_MS: '60000' }), 60_000)
  assert.equal(peopleCompanyCeiling({}), null)
  assert.equal(peopleCompanyCeiling({ PEOPLE_SEARCH_MAX_COMPANIES: '8' }), 8)
  assert.equal(peopleCompanyCeiling({ PEOPLE_SEARCH_MAX_COMPANIES: 'lots' }), null)
})
