// #2609 with #2575's reading: a search that asked for an open role, in any language, notes each lead whose records hold no job posting.
// Whether a request asks for one is the search planner's reading (lib/discover/request-reading.ts), kept in the search's run report for
// the lead card. The readings are the planner's recorded signal_kinds answers (fixtures/request-reading/planner-answers.json); the
// English grammar reads none of these requests as hiring. No network: the search runs in the shared search world.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { requestAsksForHiring } from '../lib/discover/hiring-role-plan.ts'
import { modelReading } from '../lib/discover/request-reading.ts'
import { HIRING_UNPROVEN, plannerReadHiring, whyNow, type WhyNowLead } from '../lib/scan/why-now.ts'
import { costing, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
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

// The shared world's search, with the planner answering its plan question with the recorded signal_kinds answer.
async function search(answerId: string | null) {
  const w = world({ companies: 2, onModel: call => call.kind === 'buyer_company_plan' && answerId
    ? Response.json({ text: JSON.stringify({ seller_category: 'bread supplier', buyer_types: ['offices'], buyer_contacts: ['Office Manager'], location: 'Oakville', search_queries: ['office teams Oakville'], signal_kinds: answer(answerId).signal_kinds }),
      model: 'claude-sonnet-4-6', usage: { ...costing(0.003), cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }) : undefined })
  const query = answerId ? answer(answerId).query : 'bakery Oakville'
  const real = globalThis.fetch
  globalThis.fetch = w.fetch
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SEARCH_RESEARCH_PARALLEL: '1' }, async () => {
      const scan = await scanOf(w, 'acct-ordinary', (db, id) => { db.prepare('UPDATE scan_jobs SET query = ? WHERE id = ?').run(query, id) })
      try {
        assert.equal(await runJob(scan.db, scan.job, scan.deps), 'done')
        const leads = scan.db.prepare('SELECT signal, source_url, event_date, score, fit, intent FROM leads WHERE scan_job_id = ?').all(scan.id) as unknown as WhyNowLead[]
        return { query, leads, status: await scan.shown() as unknown as Parameters<typeof plannerReadHiring>[0] }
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
