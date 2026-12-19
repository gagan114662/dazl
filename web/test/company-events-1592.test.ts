// #1592: a company event (funding, an expansion or new location, a launch, a contract won) is a lead with its own kind, the event's
// own date and a plain why-now line. The loop names the kind; the stored lead carries it as its signal type, so Home and the Leads
// page count it under that type. Invented companies and pages; no network (the loop is a canned answer).
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { createHash, randomBytes } from 'node:crypto'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { claimKeyedJob, discoveredLead, runJob } from '../lib/scan/runner.ts'
import { checkLead, type CheckedLead } from '../lib/discover/check.ts'
import { discoverLeads, parseLeads, type DiscoverResult, type DiscoveredLead } from '../lib/discover/agent.ts'
import { companyEventPlan, requestAsksForCompanyEvent } from '../lib/discover/company-event-plan.ts'
import { hiringRolePlan, HIRING_CONTACT_RULE } from '../lib/discover/hiring-role-plan.ts'
import { newLeaderPlan } from '../lib/discover/new-leader-plan.ts'
import { signalLabel } from '../lib/outreach/signal-label.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

const base = {
  company: 'Northwind Dental', domain: 'northwind-dental.example', signal: 'Raised a seed round',
  signal_date: '2026-10-14', evidence_url: 'https://news.example/northwind-seed', evidence_quote: 'Northwind Dental has raised a seed round',
  person: 'Dana Ruiz', title: 'Founder', person_source_url: 'https://northwind-dental.example/team', linkedin_url: null,
  email: null, email_source_url: null, confidence: 'high' as const, why: 'a first round pays for the fit-out this seller quotes',
}
const parsed = (o: Record<string, unknown> = {}): DiscoveredLead => parseLeads(JSON.stringify({ leads: [{ ...base, ...o }] }), 1).leads[0]
const checked = (l: DiscoveredLead): CheckedLead => ({ ...l, date: l.signal_date, date_source: 'page', date_on_page: true, proof: 'confirmed',
  proof_read_by: 'reader', page_age: null, quote_on_page: true, signal_seen: true, claim_lacks: [] })
const never = (() => { throw new Error('must not be fetched') }) as unknown as typeof fetch

// The instructions on main at aa5edcd93fd7add808c18f8f46ee04ecccfe84be, before this change: their length and SHA-256.
const MAIN_DISCOVERY = { length: 6939, sha256: '5ee0304224945ba98d6724e562188880c42fabaae60c3cba193f83928e868bbf' }
const fingerprint = (text: string) => ({ length: text.length, sha256: createHash('sha256').update(text).digest('hex') })
async function systemText(query: string, reviewedSignals?: string[]): Promise<string> {
  const systems: string[] = []
  await discoverLeads({ query, reviewedSignals, maxSearches: 2, maxFetches: 3, today: new Date('2026-12-19T00:00:00Z') }, {
    apiKey: 'synthetic-test-key',
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { model: string; system: { text: string }[] }
      systems.push(request.system.map(block => block.text).join('\n'))
      return sseResponse(sseEvents({ id: 'msg_company_event_fixture', model: request.model, stop_reason: 'end_turn',
        content: [{ type: 'text', text: '<json>{"leads":[]}</json>' }],
        usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } } }))
    },
  })
  assert.equal(systems.length, 1)
  return systems[0]
}
// Two of the issue's own fixed production searches ask for a company event; the other two do not.
const EVENT_REQUESTS = ['Dental clinics in Toronto opening a new location or expanding', 'London fintech startups that just raised a seed or Series A', 'Firms that won a contract', 'Studios that launched a new product']
const OTHER_REQUESTS = ['Marketing agencies in Toronto looking to win more clients', 'Independent publishers with a team of ten', 'Bakeries that use online ordering', 'Law firms with more than fifty staff', 'Agencies that have not raised funding']
const HIRING_REQUEST = 'B2B SaaS founders in the US and Canada hiring their first SDR or salesperson'

test('#1592 a request that asks for a company event is read by the targeting compiler; any other request is not', () => {
  for (const query of EVENT_REQUESTS) assert.equal(requestAsksForCompanyEvent(query), true, query)
  for (const query of [...OTHER_REQUESTS, HIRING_REQUEST, '', null]) assert.equal(requestAsksForCompanyEvent(query), false, String(query))
  assert.equal(requestAsksForCompanyEvent('Agencies in Leeds', ['opened a second office']), true, 'a reviewed signal that asks for an event counts as the request')
  assert.equal(requestAsksForCompanyEvent('Agencies in Leeds', ['hiring a bookkeeper']), false)
})

test('#1592 a request that is not about a company event is asked exactly what main asked, byte for byte', async () => {
  for (const query of OTHER_REQUESTS) assert.deepEqual(fingerprint(await systemText(query)), MAIN_DISCOVERY, query)
  assert.deepEqual(fingerprint(await systemText('Agencies in Leeds', ['uses online booking'])), MAIN_DISCOVERY)
  const newLeader = await systemText('Startups that hired a new VP of Sales')
  assert.doesNotMatch(newLeader, /event_kind|company event/, 'a request for a new person in a role gets its own lines (#1590) and nothing about company events')
  assert.equal(newLeader.includes(newLeaderPlan()), true)
  const hiring = await systemText(HIRING_REQUEST)
  assert.doesNotMatch(hiring, /event_kind|company event/, 'a hiring request gets the hiring lines (#1589) and nothing about company events')
  assert.equal(hiring.includes(hiringRolePlan()), true)
})

test('#1592 a request for a company event is told its kind, its own day, why it matters now, who owns it, and not a namesake', async () => {
  for (const query of EVENT_REQUESTS) {
    const system = await systemText(query)
    assert.equal(system.includes(companyEventPlan()), true, query)
    assert.match(system, /"signal_date":null,"event_kind":null,"evidence_url"/, 'the answer shape carries the field')
    assert.equal(system.replace(companyEventPlan() + '\n', '').replace('"event_kind":null,', ''), await systemText(OTHER_REQUESTS[0]), 'and nothing else differs from what main asked')
  }
  const rule = companyEventPlan()
  assert.match(rule, /set event_kind to "funding", "expansion", "launch" or "contract"/)
  assert.match(rule, /the day the event itself happened or was announced/)
  assert.match(rule, /why this event creates a need now for what the seller sells/)
  assert.match(rule, /the person who owns what the event created/)
  assert.match(rule, /only shares the name/)
  const both = await systemText('Logistics firms that raised a Series B and are hiring drivers')
  assert.equal(both.includes(companyEventPlan()) && both.includes(hiringRolePlan()) && both.includes(HIRING_CONTACT_RULE), true, 'a request for both gets both, from the one builder')
  const all = await systemText('Logistics firms that raised a Series B, appointed a new head of operations and are hiring drivers')
  assert.equal(all.includes(companyEventPlan()) && all.includes(hiringRolePlan()) && all.includes(newLeaderPlan()), true, 'and a request for all three gets all three')
})

test('#1592 parseLeads keeps an event kind only as one of the five words; a record without one is exactly what it was', () => {
  for (const kind of ['funding', 'expansion', 'launch', 'contract', 'other']) assert.equal(parsed({ event_kind: kind }).event_kind, kind)
  const plain = parsed()
  assert.equal('event_kind' in plain, false)
  for (const bad of ['garbage', 'Funding', '', null, 7, ['funding']]) assert.deepEqual(parsed({ event_kind: bad }), plain, `${JSON.stringify(bad)} is not a kind`)
  assert.deepEqual(parsed({ event_kind: 'funding' }), { ...plain, event_kind: 'funding' }, 'the kind changes nothing else on the record')
})

test('#1592 the stored lead carries the event kind as its signal type; hiring and kind-less leads are unchanged', () => {
  const kindOf = (o: Record<string, unknown>) => discoveredLead(checked(parsed(o)), 1_800_000_000).signal_kind
  assert.equal(kindOf({ event_kind: 'funding' }), 'raised_funding')
  assert.equal(kindOf({ event_kind: 'expansion' }), 'expansion')
  assert.equal(kindOf({ event_kind: 'launch' }), 'product_launch')
  assert.equal(kindOf({ event_kind: 'contract' }), 'customer_win')
  assert.equal(kindOf({ event_kind: 'other' }), undefined, 'no signal type says "some other event": it stays ungraded')
  assert.equal(kindOf({}), undefined)
  assert.equal(kindOf({ event_kind: 'expansion', signal: 'Hiring a dental hygienist for its new clinic' }), undefined, 'a hiring lead stays a hiring lead')
  const plain = discoveredLead(checked(parsed()), 1_800_000_000)
  assert.equal('signal_kind' in plain, false)
  const withKind: Record<string, unknown> = { ...discoveredLead(checked(parsed({ event_kind: 'funding' })), 1_800_000_000) }
  delete withKind.signal_kind
  assert.deepEqual(withKind, plain, 'date, proof, score and why-now are the same with or without a kind')
  assert.equal(plain.why, base.why, 'the why-now line is stored as the lead\'s why')
  for (const id of ['raised_funding', 'expansion', 'product_launch', 'customer_win']) assert.match(signalLabel(id), /^[A-Z][a-z]+(?: [a-z]+)*$/, 'shown in plain words')
})

test('#1592 a scan through the lane stores an event lead under its kind; every other row is the same with or without it', async () => {
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const usage = { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 }
  const judgeYes: typeof fetch = async input => String(input) !== 'https://api.anthropic.com/v1/messages' ? new Response(null, { status: 403 })
    : Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
  // The same scan twice: once as the loop answers today (no kinds), once with a kind on the funding lead and on the hiring lead.
  const scan = async (kinds: boolean) => {
    const db = new Database(':memory:')
    migrateAllSqlite(db)
    saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
    const id = createQueryJob(db, 'T', { query: 'Dental clinics that just raised money or are opening a new location', seller: 'Clinic fit-out contractor' })
    const job = claimKeyedJob(db, id)
    assert.ok(job)
    const canned: DiscoverResult = {
      leads: [
        parsed(kinds ? { event_kind: 'funding' } : {}),
        parsed({ company: 'Harbour Smiles', domain: 'harboursmiles.example', signal: 'Opening a second clinic', evidence_url: 'https://news.example/harbour', evidence_quote: 'Harbour Smiles will open its second clinic', person: 'Lee Okafor', person_source_url: 'https://harboursmiles.example/team', why: 'a second clinic needs fitting out' }),
        parsed({ company: 'Lakeside Dental', domain: 'lakeside-dental.example', signal: 'Hiring a dental hygienist for its new clinic', evidence_url: 'https://lakeside-dental.example/careers/hygienist', evidence_quote: 'Dental Hygienist', person: null, title: null, person_source_url: null, why: 'staffing a new clinic', ...(kinds ? { event_kind: 'expansion' } : {}) }),
        parsed({ company: 'Ghost Dental', evidence_url: 'https://nowhere.example/ghost', ...(kinds ? { event_kind: 'launch' } : {}) }),
      ],
      seen: [
        { url: base.evidence_url, title: 'Northwind Dental', page_age: null, text: 'On 14 October 2026 Northwind Dental has raised a seed round to fit out a second clinic.' },
        { url: 'https://news.example/harbour', title: 'Harbour Smiles', page_age: null, text: 'On 14 October 2026 Harbour Smiles will open its second clinic downtown.' },
        { url: 'https://lakeside-dental.example/careers/hygienist', title: 'Lakeside Dental', page_age: null, text: 'Lakeside Dental. Dental Hygienist. Posted on 14 October 2026. Join our new clinic.' },
      ],
      usage, stop: 'end_turn', model: 'claude-opus-5-5', note: null,
    }
    let runs = 0
    const result = await runJob(db, job!, { master, fetchImpl: judgeYes, discover: true, enrichImpl: null,
      discoverImpl: async () => runs++ ? { ...canned, leads: [], seen: [] } : canned })
    assert.equal(result, 'done')
    // every stored column of every row of the scan, shown or held, except the row's random id and its clock
    const rows = (db.prepare('SELECT * FROM leads WHERE scan_job_id = ? ORDER BY company').all(id) as Record<string, unknown>[])
      .map(row => Object.fromEntries(Object.entries(row).filter(([column]) => !['id', 'scan_job_id', 'created_at', 'retrieved_at'].includes(column))))
    db.close()
    return rows
  }
  const before = await scan(false), after = await scan(true)
  assert.deepEqual(after.map(r => r.company), ['Ghost Dental', 'Harbour Smiles', 'Lakeside Dental', 'Northwind Dental'])
  assert.deepEqual(before.map(r => r.signal_kind), [null, null, null, null], 'with no kind from the loop, no row has one: what main stores')
  const event = after[3]
  assert.deepEqual([event.source_kind, event.signal_kind, event.event_date, event.event_date_proof, event.why], ['discover', 'raised_funding', '2026-10-14', 'page_bound', base.why])
  assert.deepEqual({ ...event, signal_kind: null }, before[3], 'the event lead differs in its signal type only')
  assert.deepEqual(after.slice(0, 3), before.slice(0, 3), 'a lead with no kind, a hiring lead and a lead held for review are stored exactly as before')
})

// Already true on main, pinned here because the issue names it (#377): a page's publication day is never passed off as the event's day,
// and an old event never arrives as a fresh dated one. The kind changes none of it.
test('#1592 #377 an article published now about an old event gets no event date, with or without a kind', async () => {
  const now = new Date('2026-11-26T00:00:00Z')
  for (const kind of [{}, { event_kind: 'funding' }]) {
    const old = await checkLead(parsed({ ...kind, signal: 'Raised a seed round in 2019', evidence_quote: 'Northwind Dental raised a seed round of US$4.2 million in March 2019', signal_date: '2026-11-26' }),
      [{ url: base.evidence_url, title: 't', page_age: null, text: 'Published 26 November 2026. Northwind Dental raised a seed round of US$4.2 million in March 2019, the company said.' }], never, undefined, now)
    assert.deepEqual([old.proof, old.date, old.date_on_page], ['confirmed', null, false], 'the lead stands; the publication day is not its date')
    const other = await checkLead(parsed({ ...kind, signal_date: '2026-11-26' }),
      [{ url: base.evidence_url, title: 't', page_age: null, text: 'Published 26 November 2026. Northwind Dental has raised a seed round, the company announced on 12 May 2019.' }], never, undefined, now)
    assert.deepEqual([other.proof, other.date, other.date_on_page], ['confirmed', null, false], 'the page dates the event to another day than the one supplied')
    const stated = await checkLead(parsed({ ...kind, evidence_quote: 'On 14 October 2026 Northwind Dental has raised a seed round' }),
      [{ url: base.evidence_url, title: 't', page_age: null, text: 'On 14 October 2026 Northwind Dental has raised a seed round to fit out a second clinic.' }], never, undefined, now)
    assert.deepEqual([stated.proof, stated.date, stated.date_on_page], ['confirmed', '2026-10-14', true], 'a day the page states for the event itself is kept')
  }
})
