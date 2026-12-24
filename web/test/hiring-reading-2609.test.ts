// #2609 with #2575's reading: a search that asked for an open role, in any language, notes each lead whose records hold no job posting.
// Whether a request asks for one is the search planner's reading (lib/discover/request-reading.ts), kept beside the search's progress
// from the moment it plans, for the lead card. The readings are the planner's recorded signal_kinds answers
// (fixtures/request-reading/planner-answers.json); the English grammar reads none of these requests as hiring. No network: the search
// runs in the shared search world.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { requestAsksForHiring } from '../lib/discover/hiring-role-plan.ts'
import { modelReading } from '../lib/discover/request-reading.ts'
import { HIRING_UNPROVEN, plannerReadHiring, whyNow, type WhyNowLead } from '../lib/scan/why-now.ts'
import { readStoredReading, withCompanyList } from '../lib/scan/company-list-store.ts'
import type { CompanyList } from '../lib/search/company-base.ts'
import { costing, gatewayEnv, scanOf, withEnv, world, type Scan } from './helpers/search-budget-world.ts'
gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')

interface Answer { query: string; signal_kinds: Record<string, string | null> }
const answers = (JSON.parse(readFileSync(new URL('./fixtures/request-reading/planner-answers.json', import.meta.url), 'utf8')) as { answers: Record<string, Answer> }).answers
const answer = (id: string) => { const a = answers[id]; assert.ok(a, `recorded answer ${id}`); return a }
const HIRING = ['fr-us-seed-first-sales', 'es-pune-roofing-expanding', 'de-berlin-ecommerce-marketing-hiring']
const NOT_HIRING = ['fr-not-hiring', 'es-not-hiring', 'de-not-hiring']

const funding: WhyNowLead = { signal: 'Example Vendor raised a Series A round.', source_url: 'https://vendor.example/news/series-a', event_date: '2026-11-20', score: 65, fit: 4, intent: 3 }
// lib/signals/ats-gtm.ts postingEvidence: one posting on the company's board
const postingRow = { connector: 'signals:greenhouse-gtm', kind: 'hiring', value: 'Account Executive - posted 2026-11-28', label: 'location not stated; Greenhouse', source_url: 'https://boards.greenhouse.io/examplevendor/jobs/4012345' }
const posted: WhyNowLead = { ...funding, enrichments: [postingRow] }

test('#2609 a French, Spanish or German request the planner read as hiring notes a lead with no posting', async t => {
  for (const id of HIRING) await t.test(id, () => {
    const { query, signal_kinds } = answer(id)
    assert.equal(requestAsksForHiring(query), false, 'the English grammar does not read it as hiring')
    const read = modelReading(signal_kinds, query)?.hiring
    assert.deepEqual(whyNow(funding, query, read).missing, [HIRING_UNPROVEN])
    assert.deepEqual(whyNow(posted, query, read).missing, [], 'a posting on file lifts the note')
  })
  for (const id of NOT_HIRING) await t.test(id, () => {
    const { query, signal_kinds } = answer(id)
    assert.deepEqual(whyNow(funding, query, modelReading(signal_kinds, query)?.hiring).missing, [], 'a request that rules hiring out asks for no posting')
  })
})

// The shared world's search, with the planner answering its plan question with the recorded signal_kinds answer. plans: the recorded
// answer each plan question in turn gets, null for a plan with no reading (the last one repeats). during: runs at the first research
// turn, while the search is still running. interrupt: the company whose first research turn the research service cannot answer (its
// 502 completion_unavailable), so the search takes its research up again in a second round. retry: the status once the job has
// moved on to its next attempt, before that attempt plans.
type Status = Parameters<typeof plannerReadHiring>[0]
async function search(answerId: string | null, o: { plans?: (string | null)[]; env?: Record<string, string>; during?: (scan: Scan) => Promise<void>; interrupt?: string; retry?: boolean } = {}) {
  const plans = o.plans ?? [answerId]
  let planned = 0, scan: Scan | undefined, during = o.during
  const w = world({ companies: 2, onModel: async call => {
    if (call.kind === 'buyer_research_turn' && during && scan) { const run = during; during = undefined; await run(scan) }
    if (call.kind === 'buyer_research_turn' && call.company === o.interrupt && call.turn === 1) return Response.json({ error: 'completion_unavailable' }, { status: 502 })
    if (call.kind !== 'buyer_company_plan') return
    const id = plans[Math.min(planned++, plans.length - 1)]
    if (!id) return
    return Response.json({ text: JSON.stringify({ seller_category: 'bread supplier', buyer_types: ['offices'], buyer_contacts: ['Office Manager'], location: 'Oakville', search_queries: ['office teams Oakville'], signal_kinds: answer(id).signal_kinds }),
      model: 'claude-sonnet-4-6', usage: { ...costing(0.003), cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
  } })
  const query = answerId ? answer(answerId).query : 'bakery Oakville'
  const real = globalThis.fetch
  globalThis.fetch = w.fetch
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SEARCH_RESEARCH_PARALLEL: '1', ...o.env }, async () => {
      scan = await scanOf(w, 'acct-ordinary', (db, id) => { db.prepare('UPDATE scan_jobs SET query = ? WHERE id = ?').run(query, id) })
      try {
        assert.equal(await runJob(scan.db, scan.job, scan.deps), 'done')
        const leads = scan.db.prepare('SELECT signal, source_url, event_date, score, fit, intent FROM leads WHERE scan_job_id = ?').all(scan.id) as unknown as WhyNowLead[]
        const status = await scan.shown() as unknown as Status
        if (o.retry) scan.db.prepare('UPDATE scan_jobs SET attempts = attempts + 1 WHERE id = ?').run(scan.id)
        return { query, leads, plans: planned, status, report: scan.report(), retried: o.retry ? await scan.shown() as unknown as Status : undefined }
      } finally { scan.db.close() }
    })
  } finally { globalThis.fetch = real }
}

test('#2609 the planner\'s reading of a search reaches its lead card through the search\'s status', async t => {
  for (const id of HIRING) await t.test(id, async () => {
    const s = await search(id)
    assert.equal(plannerReadHiring(s.status), true)
    assert.ok(s.leads.length > 0, 'the search kept leads')
    for (const lead of s.leads) assert.deepEqual(whyNow(lead, s.query, plannerReadHiring(s.status)).missing, [HIRING_UNPROVEN], lead.source_url)
  })
  await t.test('fr-not-hiring', async () => {
    const s = await search('fr-not-hiring')
    assert.equal(plannerReadHiring(s.status), false)
    for (const lead of s.leads) assert.deepEqual(whyNow(lead, s.query, plannerReadHiring(s.status)).missing, [])
  })
  await t.test('a plan without a reading leaves the request to the grammar', async () => {
    assert.equal(plannerReadHiring((await search(null)).status), null)
  })
})

// Review of #2636: the reading reached the card only through the run report written when the search ends, so a lead opened while
// the search ran, every lead of a search with the optional diagnostics off (DAZL_RUN_REPORT=0), and a search whose research was taken
// up again by a plan with no reading all fell back to the English grammar and lost the note.
test('#2609 the planner\'s reading reaches the lead card while the search runs, with diagnostics off and after resumed research', async t => {
  const [id] = HIRING
  await t.test('while the search is still running', async () => {
    let during: Status | undefined
    await search(id, { during: async scan => { during = await scan.shown() as unknown as Status } })
    assert.ok(during, 'the status was read during the research')
    assert.equal(plannerReadHiring(during), true)
  })
  await t.test('with the optional run report off', async () => {
    const s = await search(id, { env: { DAZL_RUN_REPORT: '0' } })
    assert.equal(plannerReadHiring(s.status), true)
    for (const lead of s.leads) assert.deepEqual(whyNow(lead, s.query, plannerReadHiring(s.status)).missing, [HIRING_UNPROVEN], lead.source_url)
  })
  await t.test('after resumed research whose second plan gave no reading', async () => {
    const s = await search(id, { plans: [id, null], interrupt: 'Buyer 0 Offices', env: { DAZL_RESEARCH_RESUME_MS: '60' } })
    assert.equal(s.plans, 2, 'the research was taken up again with a second plan')
    assert.equal(plannerReadHiring(s.status), true)
    assert.equal((s.report.discover?.reading as { hiring?: unknown } | undefined)?.hiring, true, 'the run report keeps the first round\'s reading')
  })
  await t.test('a later plan that reads the request as not hiring decides', async () => {
    const s = await search(id, { plans: [id, 'fr-not-hiring'], interrupt: 'Buyer 0 Offices', env: { DAZL_RESEARCH_RESUME_MS: '60' } })
    assert.equal(s.plans, 2, 'the research was taken up again with a second plan')
    assert.equal(plannerReadHiring(s.status), false)
  })
  await t.test('a retried attempt does not take the earlier attempt\'s reading', async () => {
    const s = await search(id, { retry: true })
    assert.equal(plannerReadHiring(s.status), true)
    assert.equal(plannerReadHiring(s.retried), null)
  })
})

// Review of this change: the reading shares the column (6000 characters) with the progress the search rewrites as it goes and the
// company list. The list's shape and the fullest progress record are the ones company-base-1910.test.ts stores.
test('#2609 the reading stays beside a full progress record and the company list, within the column\'s limit', () => {
  const reading = modelReading(answer(HIRING[0]).signal_kinds, answer(HIRING[0]).query)!
  const list: CompanyList = { id: 'ab'.repeat(12), release: '2026-12-16.0', total: 1389, kept: 1389, with_website: 998, with_email: 473, places: ['Hamilton, Ontario, Canada'], kinds: ['property_management'] }
  const full = { found: 40, checking: 1, confirmed: 0, companies: Array.from({ length: 40 }, (_, i) => ({ name: `${i} `.padEnd(80, 'é"'), state: 'waiting' as const })) }
  let raw = withCompanyList(withCompanyList(null, { list }), { reading: { attempt: 1, reading } })
  raw = withCompanyList(raw, { progress: full })
  assert.ok(raw.length <= 6000, `${raw.length} characters`)
  assert.deepEqual(readStoredReading(raw), { attempt: 1, reading })
  assert.deepEqual(JSON.parse(raw).list, list)
  raw = withCompanyList(raw, { list: { ...list, total: 1 } })
  assert.deepEqual(readStoredReading(raw), { attempt: 1, reading }, 'a later list keeps the reading')
})
