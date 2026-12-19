// #1590: a company that just put a new person in the role that buys the seller's offer shows a dated sign, and that person is the
// contact. The finding rules are instructions to the one discovery loop (lib/discover) and its contact pass, given only when the
// request itself asks for a completed hire or appointment; any other request is asked exactly what main asked. No code decides
// whether a lead is kept. The card says "New in role since <date>" only for a dated appointment under 90 days old, and always that
// it is a timing clue, not proof of budget. The four fixed searches are the issue's own, word for word; the companies and people
// are invented and the model is stubbed, so no network is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { discoverLeads, userMessage, type DiscoveredLead } from '../lib/discover/agent.ts'
import { enrichLeads } from '../lib/discover/enrich.ts'
import { newLeaderPlan, requestAsksForNewLeader, NEW_LEADER_SIGN_RULE, NEW_LEADER_CONTACT_RULE } from '../lib/discover/new-leader-plan.ts'
import { newLeaderTimingLine, isNewLeaderSignal, NEW_LEADER_NOT_BUDGET } from '../lib/signals/new-leader-timing-line.ts'
import { hiringTimingLine } from '../lib/signals/hiring-timing-line.ts'
import { hiringRolePlan, requestAsksForHiring, HIRING_CONTACT_RULE } from '../lib/discover/hiring-role-plan.ts'
import { companyEventPlan } from '../lib/discover/company-event-plan.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

const ISSUE_SEARCHES = ['B2B SaaS founders in the US and Canada hiring their first SDR or salesperson', 'Dental clinics in Toronto opening a new location or expanding',
  'London fintech startups that just raised a seed or Series A', 'Marketing agencies in Toronto looking to win more clients']
const NEW_LEADER_SEARCH = 'Logistics companies that appointed a new head of operations in the last 90 days'
// The instructions on main at aa5edcd93fd7add808c18f8f46ee04ecccfe84be, before this change: their length and SHA-256.
const MAIN_DISCOVERY = { length: 6939, sha256: '5ee0304224945ba98d6724e562188880c42fabaae60c3cba193f83928e868bbf' }
const MAIN_CONTACT = { length: 1913, sha256: '291aa8f3aa459667a2be6d4332dbc57ad7522469d64bb77492e16d9d8f2b3106' }
// #1592: three of the requests below ask for a company event (a new location, a funding round, an office opening), so they now also
// get that one rule and its answer field (test/company-events-1592.test.ts). This issue's own claim is unchanged: with that block
// taken out, the text is main's.
const withoutCompanyEvent = (text: string) => text.replace(companyEventPlan() + '\n', '').replace('"event_kind":null,', '')
const fingerprint = (text: string) => ({ length: text.length, sha256: createHash('sha256').update(text).digest('hex') })
const usage = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } }
const NOW = new Date('2026-12-19T12:00:00Z')

type DiscoveryRequest = { system: { text: string }[]; messages: { content: string }[]; tools: { name: string; max_uses: number }[] }
async function discoveryRequest(query: string, offer?: string, reviewedSignals?: string[]): Promise<DiscoveryRequest> {
  const requests: DiscoveryRequest[] = []
  await discoverLeads({ query, offer, reviewedSignals, maxSearches: 2, maxFetches: 3, today: new Date('2026-12-19T00:00:00Z') }, {
    apiKey: 'synthetic-test-key',
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as DiscoveryRequest & { model: string }
      requests.push(request)
      return sseResponse(sseEvents({ id: 'msg_new_leader_fixture', model: request.model, stop_reason: 'end_turn', content: [{ type: 'text', text: '<json>{"leads":[]}</json>' }], usage }))
    },
  })
  assert.equal(requests.length, 1)
  return requests[0]
}
const systemOf = (request: DiscoveryRequest): string => request.system.map(block => block.text).join('\n')
const appointment = { company: 'Fixture Works', domain: null, signal: 'Fixture Works appointed a new head of operations', signal_date: '2026-12-01', evidence_url: 'https://fixture-works.example/news/new-head-of-operations', evidence_quote: 'Fixture Works has appointed a new head of operations', person: null, title: null, email: null, linkedin_url: null } as DiscoveredLead
async function contactSystem(newLeader?: boolean, hiring?: boolean): Promise<string> {
  const systems: string[] = []
  const blank = { domain: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null }
  await enrichLeads([appointment], newLeader === undefined ? {} : { newLeader, hiring }, { apiKey: 'fixture-only', fetch: async (_u, init) => {
    systems.push(String(JSON.parse(String(init?.body)).system))
    return sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(blank) }], usage }))
  } })
  assert.equal(systems.length, 1)
  return systems[0]
}

test('#1590 the request is read by the plan the person is shown: a completed hire or appointment asks for a new person in a role, nothing else does', () => {
  assert.equal(requestAsksForNewLeader(NEW_LEADER_SEARCH), true)
  assert.equal(requestAsksForNewLeader('Manufacturers that hired a new operations director'), true)
  assert.equal(requestAsksForNewLeader('Independent publishers in Lisbon', ['named a new chief executive']), true, 'a reviewed signal counts as the request does')
  assert.equal(requestAsksForNewLeader('Firms that have not appointed a new finance director'), false, 'a negated one does not')
  for (const query of [...ISSUE_SEARCHES, 'Independent publishers opening an office in Lisbon', '', null]) assert.equal(requestAsksForNewLeader(query), false, String(query))
})

test('#1590 a request for a new person in a role is told which role counts and what the proof page must show', async () => {
  const system = systemOf(await discoveryRequest(NEW_LEADER_SEARCH, 'Route planning software'))
  assert.ok(system.includes(NEW_LEADER_SIGN_RULE), 'the discovery loop is given the rule')
  assert.match(system, /A person newly in a role \(a new hire, a promotion, an appointment\) is a sign only when that role is the one that buys what the seller sells/)
  assert.match(system, /When the request names the role, only that role counts/)
  assert.match(system, /A new person in any other role is not a sign: leave the company out/)
  assert.match(system, /The proof page must state the appointment and the new role/)
  assert.match(system, /signal_date is the announcement date or the start date that page prints/)
  assert.match(system, /how long someone has been in a role is not a date: find a dated page about the appointment, or set signal_date to null/)
  assert.match(system, /In why, say which role was taken up and how that role is responsible for what the seller sells/)
  // With the added lines taken out, it is main's text.
  assert.deepEqual(fingerprint(system.replace(newLeaderPlan() + '\n', '')), MAIN_DISCOVERY)
  assert.ok(system.indexOf(newLeaderPlan()) < system.indexOf('- Then find the person the seller should contact'), 'placed with the contact rule, before the reply format')
})

test('#1590 the new person is the contact in both passes, and is left empty, never guessed, when no page names them', async () => {
  const system = systemOf(await discoveryRequest(NEW_LEADER_SEARCH))
  assert.ok(system.includes(NEW_LEADER_CONTACT_RULE), 'the discovery loop is told who to contact')
  assert.match(NEW_LEADER_CONTACT_RULE, /When the sign is a person newly in a role, that person is the person to contact/)
  assert.match(NEW_LEADER_CONTACT_RULE, /as a page prints them/)
  assert.match(NEW_LEADER_CONTACT_RULE, /When no page names that person, leave the person fields null: never guess a name, and do not put another person at the company in their place/)

  const contact = await contactSystem(true)
  assert.ok(contact.includes(NEW_LEADER_CONTACT_RULE), 'the contact pass is told the same, in the same words')
  assert.deepEqual(fingerprint(contact.replace(NEW_LEADER_CONTACT_RULE + '\n', '')), MAIN_CONTACT)
  assert.ok(contact.indexOf(NEW_LEADER_CONTACT_RULE) < contact.indexOf('Reply with ONLY a JSON object'), 'before the reply format')
})

test('#1590 the added guidance names no trade, place, company or job title of its own', () => {
  assert.doesNotMatch(newLeaderPlan(), /\b(?:sales|sdr|marketing|engineer|dental|clinic|agency|saas|fintech|logistics|toronto|london|chief|ceo|cto|cro|vp|head|director|manager|founder|owner|months?)\b/i)
})

test('#1590 a request that is not about a new person in a role is asked exactly what main asked, byte for byte', async () => {
  for (const query of [...ISSUE_SEARCHES, 'Independent publishers opening an office in Lisbon']) {
    const request = await discoveryRequest(query, 'Translation services')
    // The first fixed search asks for hiring, so it carries #1589's two lines (pinned in that issue's own test); nothing of #1590's.
    const system = systemOf(request), ownLines = requestAsksForHiring(query) ? system.replace(hiringRolePlan() + '\n', '').replace(HIRING_CONTACT_RULE + '\n', '') : system
    assert.equal(requestAsksForHiring(query), query === ISSUE_SEARCHES[0], query)
    assert.deepEqual(fingerprint(withoutCompanyEvent(ownLines)), MAIN_DISCOVERY, query)
    assert.equal(request.messages[0].content, userMessage({ query, offer: 'Translation services' }, '2026-12-19', 10))
    assert.equal(request.messages[0].content, ['Today is 2026-12-19.', 'The seller sells: Translation services', `Find: ${query}`, 'Return up to 10 leads.'].join('\n'))
    assert.deepEqual(request.tools.map(tool => [tool.name, tool.max_uses]), [['web_search', 2], ['web_fetch', 3]])
  }
  assert.deepEqual(fingerprint(await contactSystem()), MAIN_CONTACT, 'the contact pass, when nothing says the request asked')
  assert.deepEqual(fingerprint(await contactSystem(false)), MAIN_CONTACT, 'the contact pass, for a request that did not ask')
  // The request for a new person changes only the instructions: its message and tools are built as before.
  const asked = await discoveryRequest(NEW_LEADER_SEARCH, 'Translation services')
  assert.equal(asked.messages[0].content, userMessage({ query: NEW_LEADER_SEARCH, offer: 'Translation services' }, '2026-12-19', 10))
  assert.deepEqual(asked.tools.map(tool => [tool.name, tool.max_uses]), [['web_search', 2], ['web_fetch', 3]])
})

test('#1590 with #1589: a request that asks for both gets both sets of lines, each once, and nothing else changes', async () => {
  const both = 'Logistics companies hiring a dispatcher that appointed a new head of operations'
  assert.equal(requestAsksForHiring(both), true)
  assert.equal(requestAsksForNewLeader(both), true)
  const system = systemOf(await discoveryRequest(both))
  for (const lines of [hiringRolePlan(), HIRING_CONTACT_RULE, NEW_LEADER_SIGN_RULE, NEW_LEADER_CONTACT_RULE]) assert.equal(system.split(lines).length, 2, lines.slice(0, 40))
  assert.deepEqual(fingerprint(system.replace(hiringRolePlan() + '\n', '').replace(HIRING_CONTACT_RULE + '\n', '').replace(newLeaderPlan() + '\n', '')), MAIN_DISCOVERY)
  const contact = await contactSystem(true, true)
  assert.deepEqual(fingerprint(contact.replace(HIRING_CONTACT_RULE + '\n', '').replace(NEW_LEADER_CONTACT_RULE + '\n', '')), MAIN_CONTACT)
  // Each request reading stands alone: a new-person request gets no hiring lines, a hiring request no new-person lines.
  assert.equal(systemOf(await discoveryRequest(NEW_LEADER_SEARCH)).includes(HIRING_CONTACT_RULE), false)
  assert.equal(systemOf(await discoveryRequest(ISSUE_SEARCHES[0])).includes(NEW_LEADER_CONTACT_RULE), false)
  assert.equal((await contactSystem(false, true)).includes(NEW_LEADER_CONTACT_RULE), false)
  assert.equal((await contactSystem(true, false)).includes(HIRING_CONTACT_RULE), false)
})

const card = (signal: string | null, signal_kind: string | null, event_date: string | null, day_verified?: boolean) => newLeaderTimingLine({ signal, signal_kind, event_date, day_verified }, NOW)

test('#1590 the card says "New in role since <date>" only for a machine-verified appointment date under 90 days old, and always that it is not proof of budget', () => {
  const signal = 'Fixture Works appointed Dana Ruiz as head of operations'
  assert.equal(card(signal, null, '2026-11-20', true), `New in role since 2026-11-20. ${NEW_LEADER_NOT_BUDGET}`)
  assert.match(NEW_LEADER_NOT_BUDGET, /timing clue, not proof of budget/)
  // A date nothing proved (the model's own claim) is never shown as the day the person started: no flag fails closed.
  assert.equal(card(signal, null, '2026-11-20', false), NEW_LEADER_NOT_BUDGET)
  assert.equal(card(signal, null, '2026-11-20'), NEW_LEADER_NOT_BUDGET)
  assert.equal(newLeaderTimingLine({ signal, signal_kind: null, event_date: '2026-11-20', day_verified: 'yes' as unknown as boolean }, NOW), NEW_LEADER_NOT_BUDGET)
  // An old appointment is never shown as new; an undated or future one gets no date either. The caution still shows.
  assert.equal(card(signal, null, '2026-09-01', true), NEW_LEADER_NOT_BUDGET)
  assert.equal(card(signal, null, null, true), NEW_LEADER_NOT_BUDGET)
  assert.equal(card(signal, null, '2027-01-05', true), NEW_LEADER_NOT_BUDGET)
  assert.equal(card(signal, null, 'last month', true), NEW_LEADER_NOT_BUDGET)
  // The stored kind decides first, as it does for hiring.
  assert.equal(isNewLeaderSignal('A change at the top of the company', 'leadership_change'), true)
  assert.equal(card('A change at the top of the company', 'leadership_change', '2026-12-10', true), `New in role since 2026-12-10. ${NEW_LEADER_NOT_BUDGET}`)
})

test('#1590 leads with any other signal show what they showed before: no new line, and the hiring line is unchanged', () => {
  for (const [signal, kind] of [['Fixture Works raised $4 million in seed funding', null], ['Fixture Works opened a new location in Lisbon', 'expansion'], ['Fixture Works is hiring a head of operations', 'hiring'],
    ['Fixture Works is hiring an operations director', null], ['Posted a front desk receptionist job', null], ['', null], [null, null]] as const) {
    assert.equal(card(signal, kind, '2026-12-01', true), null, String(signal))
  }
  assert.equal(hiringTimingLine('Fixture Works is hiring an operations director', null), 'Hiring is a timing signal, not proof they will buy.')
  assert.equal(hiringTimingLine('Fixture Works appointed Dana Ruiz as head of operations', null), null, 'an appointment is not a job posting')
})
