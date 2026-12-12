// GetFoolish/dazl-qa#15: the conditions a request states (a place, a size, a kind of organisation) are checked against each lead's
// proof. The request's conditions are read once per run by rule (lib/discover/conditions.ts); the evidence judge answers them in the
// SAME request that answers the reason question (lib/discover/entail.ts); a contradicted condition holds the lead with a named
// reason, and a condition the proof does not show stays on the lead as "Not confirmed".
// Stubbed model only; companies are INVENTED. No network, no key, no credits.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { requestConditions } from '../lib/discover/conditions.ts'
import { conditionStates, meterSignalJudge, signalJudge, ENTAIL_MODEL } from '../lib/discover/entail.ts'
import { runDiscovery } from '../lib/discover/run.ts'
import { isShown } from '../lib/discover/check.ts'
import { discoverProofHold, discoverUnconfirmed } from '../lib/discover/card.ts'
import type { DiscoverResult, DiscoveredLead } from '../lib/discover/agent.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { REVIEWABLE, RESEARCH_REASONS, reviewIsActionable, uncheckableCause } from '../lib/lead-state.ts'
import { peopleSearchable } from '../lib/people/searchable-holds.ts'

const REQUEST = 'IT support for accountants in Ontario with 5 to 50 staff'
const CONDITIONS = ['in Ontario', '5 to 50 staff']

// ---- 1. the request's conditions, by rule ----
test('conditions are read from the request in its own words', () => {
  assert.deepEqual(requestConditions(REQUEST), CONDITIONS)
  assert.deepEqual(requestConditions('Independent dental clinics in Austin, TX hiring a receptionist'), ['independent', 'in Austin, TX'])
  assert.deepEqual(requestConditions('family-owned restaurants near Leeds with fewer than 20 employees'), ['family-owned', 'near Leeds', 'fewer than 20 employees'])
  assert.deepEqual(requestConditions('Privately held logistics firms across the UK with 200+ employees'), ['privately held', 'across the UK', '200+ employees'])
  assert.deepEqual(requestConditions('VC-backed startups in Berlin, a 10-50 person team'), ['VC-backed', 'in Berlin', '10-50 person'])
})

test('a request that states no condition yields none', () => {
  for (const q of [
    'q',
    'SaaS companies that raised a Series A',
    'Companies hiring an SDR in the last 30 days',
    'Local businesses opening a second location',          // a request used by the existing discovery tests
    'Toronto agencies hiring an SDR',                      // production wording (lib/discover/agent.ts): a place with no "in" is not read by rule
    'Agencies interested in IT outsourcing, hiring 5 people in March',
  ]) assert.deepEqual(requestConditions(q), [], q)
})

test('a condition the request excludes is not a condition, and the list is bounded', () => {
  assert.deepEqual(requestConditions('Law firms in Ohio, excluding firms in Columbus'), ['in Ohio'])
  assert.deepEqual(requestConditions('Clinics that are not family-owned'), [])
  const many = requestConditions('independent family-owned employee-owned founder-led bootstrapped nonprofit firms in Ohio with 5 to 50 staff')
  assert.equal(many.length, 4)
  assert.ok(requestConditions(`firms in ${'Abcdefghij '.repeat(4)}`).every(c => c.length <= 80))
})

test('a reviewed buyer profile supplies the place and size the request leaves unsaid; a carried one never does', () => {
  const profile = { where: ['Ontario'], sizes: ['11-50 employees'], industries: ['Accounting'] }
  assert.deepEqual(requestConditions('accountants hiring IT support', profile, false), ['Ontario', '11-50 employees'])
  assert.deepEqual(requestConditions('accountants hiring IT support', profile, true), [])
  // the request's own words win where it states them
  assert.deepEqual(requestConditions(REQUEST, { where: ['Quebec'], sizes: ['200+ employees'] }, false), CONDITIONS)
})

// Review of this branch: places or kinds the request joins with "or" / "and" are ONE condition in the request's own words. Read as
// separate conditions, a lead in the second place contradicts the first and is held, though it is exactly what was asked for.
test('alternatives the request joins with "or" or "and" are one condition, never several that must all hold', () => {
  assert.deepEqual(requestConditions('Manufacturing companies announcing a new plant or country office in Mexico or Brazil'), ['in Mexico or Brazil'])
  assert.deepEqual(requestConditions('Agencies hiring in Europe and Asia with a 3-person team'), ['in Europe and Asia', '3-person'])
  assert.deepEqual(requestConditions('Clinics in Ohio or in Texas'), ['in Ohio or in Texas'])
  assert.deepEqual(requestConditions('independent or family-owned bakeries near Leeds'), ['independent or family-owned', 'near Leeds'])
  // a time after "and" is still not a place
  assert.deepEqual(requestConditions('Startups in Berlin and Series A funded'), ['in Berlin'])
})

test('a reviewed profile that lists several places or sizes gives one condition for each list, and one too long to keep whole is not checked', () => {
  assert.deepEqual(requestConditions('accountants hiring IT support', { where: ['Ontario', 'Quebec'], sizes: ['11-50 employees', '51-200 employees'] }, false),
    ['Ontario or Quebec', '11-50 employees or 51-200 employees'])
  // cut short, the list would lose places the person chose, and a lead there would read as contradicting it
  assert.deepEqual(requestConditions('accountants hiring IT support', { where: Array.from({ length: 12 }, (_, i) => `Province Number ${i}`), sizes: [] }, false), [])
})

test('a capitalised word is read as a place only whole: part of a longer word is never a condition', () => {
  assert.deepEqual(requestConditions('B2B companies in SaaS hiring SDRs'), [])
  assert.deepEqual(requestConditions('Car dealers in McAllen hiring'), ['in McAllen'])
})

test('the judge is told that a condition listing alternatives holds when any one of them does', async () => {
  const { bodies, judge } = judgeStub('YES\nS')
  await judge.ask('Announced a new plant', 'Maple Ledger Accounting', SAID, undefined, ['in Mexico or Brazil'])
  assert.match(bodies[0].system, /alternatives[^.]*any one of them/)
})

// ---- 2. the judge: one request answers the reason and the conditions ----
// The system prompt as it was before this change, byte for byte.
const SYSTEM_BEFORE = `You check evidence for a sales lead. You are given TEXT copied from one web page, a COMPANY and a CLAIM about that company.
Answer YES only when the TEXT itself states the event in the CLAIM: for example that the company is hiring that role, is opening that location, raised that round, or appointed that person.
Details the CLAIM adds that the TEXT lacks do not matter: a street address, a count, a salary, how long ago something was posted, where it was read.
Answer NO when the TEXT is only routine information (contact details, an address, opening hours, a description of the company, reviews) or is about something else, even if it shares words with the CLAIM.
Reply with one word: YES or NO.`
type Body = { system: string; max_tokens: number; model: string; messages: { role: string; content: string }[] }
const judgeStub = (reply: string | ((b: Body) => string), o: { stop_reason?: string } = {}) => {
  const bodies: Body[] = []
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Body
    bodies.push(body)
    return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: ENTAIL_MODEL, content: [{ type: 'text', text: typeof reply === 'string' ? reply : reply(body) }], stop_reason: o.stop_reason ?? 'end_turn', usage: { input_tokens: 400, output_tokens: 6 } })
  }
  return { bodies, judge: signalJudge({ apiKey: 'synthetic-fixture', fetch: fetchImpl }) }
}
const SAID = ['Maple Ledger Accounting, a 12-person firm in Guelph, Ontario, is hiring an IT support technician.']

test('with no conditions the judge request is byte-identical to before, and YES / NO read as before', async () => {
  for (const [reply, want] of [['YES', true], ['yes.', true], [' Yes, it does', true], ['NO', false], ['', false], ['Maybe', false], ['YESTERDAY', false]] as const) {
    for (const conditions of [undefined, []]) {
      const { bodies, judge } = judgeStub(reply)
      assert.equal(await judge.ask('Hiring an IT support technician', 'Maple Ledger Accounting', SAID, undefined, conditions), want, JSON.stringify(reply))
      assert.equal(bodies.length, 1)
      assert.equal(bodies[0].system, SYSTEM_BEFORE)
      assert.equal(bodies[0].max_tokens, 8)
      assert.deepEqual(bodies[0].messages, [{ role: 'user', content: `COMPANY: Maple Ledger Accounting\nCLAIM: Hiring an IT support technician\nTEXT:\n- ${SAID[0]}` }])
    }
  }
  const refused = judgeStub('YES', { stop_reason: 'refusal' })
  assert.equal(await refused.judge.ask('Hiring', 'Maple Ledger Accounting', SAID), 'unavailable')
  const none = judgeStub('YES')
  assert.equal(await none.judge.ask('Hiring', 'Maple Ledger Accounting', []), false)
  assert.equal(none.bodies.length, 0, 'no statements: no request, as before')
})

test('with conditions the same single request also carries them, and the answer is read line by line', async () => {
  const ask = async (reply: string) => {
    const { bodies, judge } = judgeStub(reply)
    const answer = await judge.ask('Hiring an IT support technician', 'Maple Ledger Accounting', SAID, undefined, CONDITIONS)
    assert.equal(bodies.length, 1, 'exactly one request')
    assert.equal(judge.usage.requests, 1)
    return { answer, body: bodies[0] }
  }
  const all = await ask('YES\nS S')
  assert.deepEqual(all.answer, { yes: true, contradicted: [], unconfirmed: [] })
  // the reason question's rules are the ones every request gets
  assert.ok(all.body.system.startsWith(SYSTEM_BEFORE.slice(0, SYSTEM_BEFORE.lastIndexOf('\n') + 1)))
  assert.match(all.body.system, /CONDITIONS/)
  assert.equal(all.body.messages[0].content, `COMPANY: Maple Ledger Accounting\nCLAIM: Hiring an IT support technician\nCONDITIONS:\n1. in Ontario\n2. 5 to 50 staff\nTEXT:\n- ${SAID[0]}`)
  assert.ok(all.body.max_tokens > 8 && all.body.max_tokens <= 32, 'room for the second line, still a tiny answer')

  assert.deepEqual((await ask('YES\nS N')).answer, { yes: true, contradicted: [], unconfirmed: ['5 to 50 staff'] })
  assert.deepEqual((await ask('YES\nC S')).answer, { yes: true, contradicted: ['in Ontario'], unconfirmed: [] })
  assert.deepEqual((await ask('Yes\n1. S 2. C')).answer, { yes: true, contradicted: ['5 to 50 staff'], unconfirmed: [] })
  // malformed or missing second line: every condition is "not shown" - never contradicted, never shown
  for (const reply of ['YES', 'YES\n', 'YES\nS', 'YES\nS S S', 'YES\nmaybe, unclear', 'YES\nshown contradicted', 'YES\nC'])
    assert.deepEqual((await ask(reply)).answer, { yes: true, contradicted: [], unconfirmed: CONDITIONS }, JSON.stringify(reply))
  // the reason answer is still the first word, whatever follows
  for (const reply of ['NO\nS S', 'NO', 'NO\nC C', '', 'Maybe\nS S']) assert.equal((await ask(reply)).answer, false, JSON.stringify(reply))
})

test('the condition line is read strictly', () => {
  assert.deepEqual(conditionStates('YES\nS C N', 3), ['shown', 'contradicted', 'not_shown'])
  assert.deepEqual(conditionStates('YES S N', 2), ['shown', 'not_shown'])
  assert.deepEqual(conditionStates('YES\nS C', 3), ['not_shown', 'not_shown', 'not_shown'])
  assert.deepEqual(conditionStates('YES\ns c', 2), ['not_shown', 'not_shown'])
  assert.deepEqual(conditionStates('YES', 1), ['not_shown'])
  assert.deepEqual(conditionStates('YES', 0), [])
})

test('the money held for one judgement is what it was: a run with conditions still fits the same room', async () => {
  const { bodies, judge } = judgeStub('YES\nS S')
  const tight = meterSignalJudge(judge, () => 0.0019, CONDITIONS)
  assert.equal(await tight.ask('Hiring', 'Maple Ledger Accounting', SAID), 'spend_cap')
  const room = meterSignalJudge(judge, () => 0.002, CONDITIONS)
  assert.deepEqual(await room.ask('Hiring', 'Maple Ledger Accounting', SAID), { yes: true, contradicted: [], unconfirmed: [] })
  assert.equal(bodies.length, 1)
  // the largest request the judge can now send, priced at a pessimistic one token per byte, stays inside the reservation
  const worst = bodies[0].system.length + 4 * (150 + 600 + 4 * 600 + 4 * 80) + 200
  assert.ok(worst * 0.1 / 1e6 + 32 * 0.5 / 1e6 < 0.002, `worst case ${worst} tokens`)
})

// ---- 3. the run ----
const SIGNAL = 'Hiring an IT support technician'
const FIRMS: Record<string, { text: string; reply: string }> = {
  'Maple Ledger Accounting': { text: 'Maple Ledger Accounting, a 12-person firm in Guelph, Ontario, is hiring an IT support technician.', reply: 'YES\nS S' },
  'Lone Star Ledger Group': { text: 'Lone Star Ledger Group, a 400-person firm in Dallas, Texas, is hiring an IT support technician.', reply: 'YES\nC C' },
  'Birchfield Bookkeeping': { text: 'Birchfield Bookkeeping of Ontario is hiring an IT support technician.', reply: 'YES\nS N' },
  'Quillstone Accountants': { text: 'Quillstone Accountants is hiring an IT support technician.', reply: 'YES' },
}
const lead = (company: string): DiscoveredLead => ({ company, domain: null, signal: SIGNAL, signal_date: null, evidence_url: `https://news.example/${company.toLowerCase().replace(/\W+/g, '-')}`, evidence_quote: FIRMS[company].text, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'fits' })
const found = (): DiscoverResult => { const leads = Object.keys(FIRMS).map(lead); return { leads, seen: leads.map(l => ({ url: l.evidence_url, title: l.company, page_age: null, text: FIRMS[l.company].text })), usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 5, requests: 1, usd: 0.3 }, stop: 'end_turn', model: 'm', note: null } }
// The stubbed small model: answers from the COMPANY line of the request it was sent, and keeps every request.
const model = (answer: (company: string) => string = c => FIRMS[c].reply) => {
  const judged: Body[] = []
  const fetchImpl: typeof fetch = async (url, init) => {
    if (!String(url).includes('api.anthropic.com')) return new Response(null, { status: 403 })
    const body = JSON.parse(String(init?.body)) as Body
    if (!body.system?.startsWith('You check evidence for a sales lead')) return new Response(null, { status: 403 })
    judged.push(body)
    const company = /^COMPANY: (.*)$/m.exec(body.messages[0].content)?.[1] ?? ''
    return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', model: ENTAIL_MODEL, content: [{ type: 'text', text: answer(company) }], stop_reason: 'end_turn', usage: { input_tokens: 400, output_tokens: 6 } })
  }
  return { judged, fetchImpl }
}
const run = async (query: string, m = model()) => ({ m, out: await runDiscovery({ query }, { maxUsd: 1, wantShown: 0 }, { apiKey: 'k', fetch: m.fetchImpl, discover: async () => found(), enrich: null }) })
const by = (leads: Awaited<ReturnType<typeof runDiscovery>>['leads'], company: string) => leads.find(l => l.company === company)!

test('a run checks the request conditions in the one judge request each lead already had', async () => {
  const { m, out } = await run(REQUEST)
  assert.equal(m.judged.length, 4, 'exactly one judge request per lead')
  assert.deepEqual(out.conditions, CONDITIONS)

  const shown = by(out.leads, 'Maple Ledger Accounting')
  assert.equal(isShown(shown), true)
  assert.deepEqual([shown.unconfirmed_conditions, shown.contradicted_conditions], [[], undefined], 'the evidence shows every condition: nothing to say')

  const wrong = by(out.leads, 'Lone Star Ledger Group')
  assert.equal(isShown(wrong), false, 'a contradicted condition: not shown')
  assert.deepEqual(wrong.contradicted_conditions, CONDITIONS)
  assert.equal(wrong.signal_seen, true, 'the reason itself was supported; the condition is what holds it')

  const partial = by(out.leads, 'Birchfield Bookkeeping')
  assert.equal(isShown(partial), true, 'a condition the proof does not show never hides the lead')
  assert.deepEqual(partial.unconfirmed_conditions, ['5 to 50 staff'])

  const malformed = by(out.leads, 'Quillstone Accountants')
  assert.equal(isShown(malformed), true, 'an answer with no condition line never drops a lead')
  assert.deepEqual([malformed.unconfirmed_conditions, malformed.contradicted_conditions], [CONDITIONS, undefined])
})

test('a request with no conditions runs exactly as before: same requests, same leads, no new fields', async () => {
  const { m, out } = await run('q', model(() => 'YES'))
  assert.equal(m.judged.length, 4)
  for (const body of m.judged) { assert.equal(body.system, SYSTEM_BEFORE); assert.equal(body.max_tokens, 8); assert.doesNotMatch(body.messages[0].content, /CONDITIONS/) }
  assert.equal('conditions' in out, false)
  assert.equal(out.leads.every(isShown), true)
  for (const l of out.leads) assert.equal('unconfirmed_conditions' in l || 'contradicted_conditions' in l, false, l.company)
  // a reply that carries a condition line nobody asked for is still read by its first word only
  const stray = await run('q', model(() => 'YES\nC C'))
  assert.equal(stray.out.leads.every(isShown), true)
})

test('a judge that answers only YES or NO (an older or injected one) leaves every condition unconfirmed and drops nothing', async () => {
  let asks = 0
  const out = await runDiscovery({ query: REQUEST }, { maxUsd: 1, wantShown: 0 }, { apiKey: 'k', fetch: async () => new Response(null, { status: 403 }), discover: async () => found(), enrich: null,
    judge: { ask: async () => { asks++; return true }, usage: { requests: 0, usd: 0 } } })
  assert.equal(asks, 4)
  assert.equal(out.leads.every(isShown), true)
  for (const l of out.leads) assert.deepEqual(l.unconfirmed_conditions, CONDITIONS, l.company)
})

test('no money is spent looking up people for a lead whose proof contradicts the request', async () => {
  const m = model()
  let asked: string[] = []
  await runDiscovery({ query: REQUEST }, { maxUsd: 1, wantShown: 0 }, { apiKey: 'k', fetch: m.fetchImpl, discover: async () => found(),
    enrich: (async (leads: DiscoveredLead[]) => { asked = leads.map(l => l.company); return { leads: [], seen: [], enriched: 0, usage: { usd: 0, searches: 0, requests: 0 } } }) as never })
  assert.deepEqual(asked.sort(), ['Birchfield Bookkeeping', 'Maple Ledger Accounting', 'Quillstone Accountants'])
})

// ---- 4. the saved scan: the named reason, the funnel, and what the Leads API returns ----
test('a scan saves the contradicted lead under its own reason, counts it, and returns the unconfirmed conditions with the lead', async () => {
  const db = new Database(':memory:')
  try {
    const master = randomBytes(32)
    migrateAllSqlite(db)
    saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
    const jobId = createQueryJob(db, 'T', { query: REQUEST })
    const job = claimKeyedJob(db, jobId)
    assert.ok(job)
    const m = model()
    let searched = false
    const result = await runJob(db, job, { master, discover: true, enrichImpl: null, fetchImpl: m.fetchImpl,
      discoverImpl: async () => { const r = found(); if (searched) return { ...r, leads: [], seen: [] }; searched = true; return r } })
    assert.equal(result, 'done')
    assert.equal(m.judged.length, 4, 'exactly one judge request per lead')
    const rows = db.prepare('SELECT id, company, review_reason FROM leads WHERE scan_job_id = ?').all(jobId) as { id: string; company: string; review_reason: string | null }[]
    assert.deepEqual(Object.fromEntries(rows.map(r => [r.company, r.review_reason])), {
      'Maple Ledger Accounting': null, 'Birchfield Bookkeeping': null, 'Quillstone Accountants': null, 'Lone Star Ledger Group': 'condition_contradicted' })
    // what GET /api/leads returns for each lead (lib/db/leads-read.ts): its enrichment rows
    const stored = enrichmentsForLeads(db, 'T', rows.map(r => r.id))
    const card = (company: string) => { const row = rows.find(r => r.company === company)!; return { source_kind: 'discover', enrichments: stored[row.id] ?? [] } }
    assert.equal(discoverUnconfirmed(card('Maple Ledger Accounting')), null)
    assert.equal(discoverUnconfirmed(card('Birchfield Bookkeeping')), 'Not confirmed: 5 to 50 staff')
    assert.equal(discoverUnconfirmed(card('Quillstone Accountants')), 'Not confirmed: in Ontario; 5 to 50 staff')
    assert.equal(discoverUnconfirmed(card('Lone Star Ledger Group')), 'The evidence appears to contradict: in Ontario; 5 to 50 staff')
    const unconfirmed = card('Birchfield Bookkeeping').enrichments.filter(e => e.kind === 'condition_unconfirmed')
    assert.deepEqual(unconfirmed.map(e => [e.connector, e.value, e.source_url]), [['discover', '5 to 50 staff', 'https://news.example/birchfield-bookkeeping']])
    // counted: the job's own numbers, and the run report's funnel that the status API reads
    const counts = db.prepare('SELECT verified, needs_review FROM scan_jobs WHERE id = ?').get(jobId) as { verified: number; needs_review: number }
    assert.deepEqual(counts, { verified: 3, needs_review: 1 })
    const report = JSON.parse((db.prepare('SELECT report FROM scan_run_report WHERE job_id = ?').get(jobId) as { report: string }).report)
    assert.deepEqual(report.funnel.review_reasons, { condition_contradicted: 1 })
    assert.deepEqual(report.discover.conditions, CONDITIONS)
    assert.deepEqual(outcomeInputs(report, [{ collector: 'search:claude_discover', status: 'ok' }], 'done').reject_reasons, { 'review:condition_contradicted': 1 })
  } finally { db.close() }
})

test('the new reason is reviewable: the judge can be wrong, so the person sees the lead in review and can accept it; no people search before that', () => {
  assert.equal(REVIEWABLE.has('condition_contradicted'), true)
  assert.equal(RESEARCH_REASONS.has('condition_contradicted'), false)
  assert.equal(uncheckableCause('condition_contradicted'), null)
  assert.equal(reviewIsActionable({ review_reason: 'condition_contradicted' }), true)
  // a dated lead: with no date the date is what holds it, and the card says that instead (GetFoolish/dazl-qa#41)
  assert.match(discoverProofHold({ review_reason: 'condition_contradicted', event_date: new Date().toISOString().slice(0, 10), fit: 4, intent: 4 } as never) ?? '', /appears to contradict a condition in your request/)
  assert.equal(peopleSearchable('condition_contradicted'), false)
})

test('the card line: unconfirmed conditions only on a discovery lead, in the order stored', () => {
  const rows = [{ connector: 'discover', kind: 'condition_unconfirmed', value: 'in Ontario' }, { connector: 'discover', kind: 'person', value: 'Dana Ruiz, Partner' }, { connector: 'discover', kind: 'condition_unconfirmed', value: '5 to 50 staff' }]
  assert.equal(discoverUnconfirmed({ source_kind: 'discover', enrichments: rows }), 'Not confirmed: in Ontario; 5 to 50 staff')
  assert.equal(discoverUnconfirmed({ source_kind: 'discover', enrichments: [rows[1]] }), null)
  assert.equal(discoverUnconfirmed({ source_kind: 'hiring_feed', enrichments: rows }), null)
  assert.equal(discoverUnconfirmed({ source_kind: 'discover' }), null)
})
