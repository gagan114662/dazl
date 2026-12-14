// docs/SPEC.md rule: "No special cases. No city, country, industry, company, or example names in product code or prompts. Places
// resolve through one generic geocoder. Buyer roles are derived per search." These tests pin the generic replacements of #2198 on
// varied kinds of business and places. Generic fixtures only: invented companies, stubbed model, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { enrichLeads, roleMailbox, verifyContact } from '../lib/discover/enrich.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { expandBuyerQueries } from '../lib/search/free-buyer-lanes.ts'
import { zeroResultReason } from '../lib/zero-result-reason.ts'
import { skipNote } from '../lib/scan/progress.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

const lead = (company: string): DiscoveredLead => ({ company, domain: null, signal: 'opening a second site', signal_date: '2026-10-14', evidence_url: 'https://news.example/x', evidence_quote: `${company} is opening a second site`, person: null, title: null, email: null, linkedin_url: null } as DiscoveredLead)
const blank = { domain: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null }

test('the contact lookup prompt names no kind of business: the role comes from the business\'s own pages', async () => {
  const systems: string[] = []
  const fetch: typeof globalThis.fetch = async (_u, init) => {
    systems.push(String(JSON.parse(String(init?.body)).system))
    return sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(blank) }],
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } } }))
  }
  await enrichLeads([lead('Fixture Works')], {}, { apiKey: 'fixture-only', fetch })
  assert.equal(systems.length, 1)
  assert.doesNotMatch(systems[0], /clinic|dentist|practice manager|doctor/i)
  assert.match(systems[0], /prefer the role its own pages show running it or buying for it/)
})

test('a role or desk mailbox is refused alike in every trade; one word of the person\'s own title is a role inbox', () => {
  for (const [mailbox, title] of [['chef', 'Head Chef'], ['principal', 'School Principal'], ['dentist', 'Dentist'], ['broker', 'Managing Broker'], ['architects', 'Lead Architect'], ['customers', null], ['patients', null], ['members', null], ['support', null]] as const)
    assert.equal(roleMailbox(mailbox, title), true, `${mailbox} / ${title}`)
  for (const [mailbox, title] of [['dana', 'Head Chef'], ['druiz', 'Dentist'], ['mlee', 'Managing Broker'], ['alex.kim', null]] as const)
    assert.equal(roleMailbox(mailbox.replace(/[._-]/g, ''), title), false, `${mailbox} / ${title}`)
})

test('an honorific-led address binds to its person in any trade, unless the page prints another holder with that surname', () => {
  const team = 'https://fixture-labs.example/team'
  const seen = (text: string) => new Map([[team, { url: team, title: 'Team', page_age: null, text }]])
  const ask = (title: string, email: string, text: string) => verifyContact({ ...lead('Fixture Labs'), domain: 'fixture-labs.example' }, { domain: 'fixture-labs.example', person: 'Dana Ruiz', title, person_source_url: team, linkedin_url: null, email, email_source_url: team }, seen(text))
  // the role check alone (verifyContact) keeps a name-bound address printed beside the person, whatever the trade
  assert.equal(ask('Research Director', 'dana.ruiz@fixture-labs.example', 'Dana Ruiz, Research Director. dana.ruiz@fixture-labs.example').email, 'dana.ruiz@fixture-labs.example')
  // a desk named for the clientele is refused even beside the name
  assert.equal(ask('Research Director', 'clients@fixture-labs.example', 'Dana Ruiz, Research Director. clients@fixture-labs.example').email, null)
})

test('buyer search lanes use the plan\'s own roles; with none derived they stay role-neutral', () => {
  const withRoles = expandBuyerQueries([], ['logistics firms'], 'Riverton', ['Fleet Manager', 'Head of Operations'])
  assert.ok(withRoles.some(q => q.includes('(Fleet Manager OR Head of Operations)')))
  const none = expandBuyerQueries([], ['architecture studios'], 'Lakeside', [])
  assert.ok(none.some(q => q.includes('site:linkedin.com/in (leadership OR team)')))
  assert.ok(none.every(q => !/office manager|owner|\bHR\b/i.test(q)), JSON.stringify(none))
})

test('no-result copy names no country, city or example industry', () => {
  const region = zeroResultReason({ stop: 'unsupported_region', query: 'q', searchesUsed: 1, searchAllowance: 5, candidates: 0, rejected: 0 })
  const offer = zeroResultReason({ stop: null, query: 'q', offer: 'just for fun', searchesUsed: 1, searchAllowance: 5, candidates: 0, rejected: 0 })
  for (const r of [region, offer]) assert.doesNotMatch(`${r.reason} ${r.nextStep}`, /\b(?:US|USA|Canada|Ohio|dentists?)\b/)
})

test('job-board place advice shows the shape with the person\'s own words, never an example city', () => {
  for (const [raw, place] of [['skipped_no_place:region:Andes', 'Andes'], ['skipped_no_place:country:Freedonia', 'Freedonia'], ['skipped_no_place:province:Northland', 'Northland'], ['skipped_no_place:ambiguous:Springvale', 'Springvale'], ['skipped_no_place:city:Lakeside', 'Lakeside']] as const) {
    const note = skipNote(raw)!
    assert.ok(note.includes(`'${place}'`), note)
    const words = note.replace(new RegExp(place, 'g'), '').match(/\b[A-Z][a-z]+\b/g) ?? []
    assert.deepEqual(words.filter(w => !['Job', 'Add'].includes(w)), [], `${raw}: ${note}`)
  }
  assert.doesNotMatch(skipNote('skipped_no_place')!, /Austin|TX/)
})

test('an own-address line binds for a business of any trade: its premises word or its own name, never a third party', async () => {
  const { placeAgreement } = await import('../lib/scan/place-agreement.ts')
  const v = (company: string, line: string) => placeAgreement(`${company} news. ${line}: 1 Old Street, London EC1V 9HX. We serve Manchester, UK customers too.`, ['London, United Kingdom'], company)
  assert.equal(v('Fixture Bakes', 'Our workshop'), 'agrees')
  assert.equal(v('Fixture Tutors', 'Our school'), 'agrees')
  assert.equal(v('Fixture Dental', 'Our dental practice'), 'agrees', 'the company\'s own word')
  assert.equal(v('Fixture Bakes', 'Our dental practice'), 'mismatch', 'another trade\'s word is not this company describing itself')
  assert.equal(v('Fixture Bakes', 'Our partner'), 'mismatch', 'a third party\'s address stays unbound')
})

test('a hiring subject described by any place or trade is still the lead; another company named in front is not', async () => {
  const { quoteNamesSalesHiring } = await import('../lib/scan/sales-hiring-gate.ts')
  for (const t of ['Fixture Loop raised a seed round. The Riverton startup is now hiring sales reps.', 'Fixture Loop raised a seed round. The Lakeside logistics company is hiring account executives.', 'Fixture Loop raised a seed round in Riverton, which is hiring sales reps.'])
    assert.equal(quoteNamesSalesHiring(t, null, 'Fixture Loop Ltd'), true, t)
  for (const t of ['Fixture Loop raised a seed round and partners with Othercorp, which is hiring sales staff.', 'Fixture Loop raised a seed round. Othercorp is hiring sales reps.'])
    assert.equal(quoteNamesSalesHiring(t, null, 'Fixture Loop Ltd'), false, t)
})
