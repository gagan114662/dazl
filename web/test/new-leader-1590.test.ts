// #1590: a company that just put a new person in the role that buys the seller's offer shows a dated sign, and that person is the
// contact. The finding rules are instructions to the one discovery loop (lib/discover) and its contact pass: no code decides whether
// a lead is kept. The card says "New in role since <date>" only for a dated appointment under 90 days old, and always that it is a
// timing clue, not proof of budget. The first request is one of the issue's own fixed production searches, word for word; the
// companies and people are invented and the model is stubbed, so no network is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverLeads, userMessage, type DiscoveredLead } from '../lib/discover/agent.ts'
import { enrichLeads } from '../lib/discover/enrich.ts'
import { newLeaderPlan, NEW_LEADER_SIGN_RULE, NEW_LEADER_CONTACT_RULE } from '../lib/discover/new-leader-plan.ts'
import { newLeaderTimingLine, isNewLeaderSignal, NEW_LEADER_NOT_BUDGET } from '../lib/signals/new-leader-timing-line.ts'
import { hiringTimingLine } from '../lib/signals/hiring-timing-line.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

const ISSUE_SEARCH = 'London fintech startups that just raised a seed or Series A'
const usage = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } }
const NOW = new Date('2026-12-19T12:00:00Z')

type DiscoveryRequest = { system: { text: string }[]; messages: { content: string }[]; tools: { name: string; max_uses: number }[] }
async function discoveryRequest(query: string, offer?: string): Promise<DiscoveryRequest> {
  const requests: DiscoveryRequest[] = []
  await discoverLeads({ query, offer, maxSearches: 2, maxFetches: 3, today: new Date('2026-12-19T00:00:00Z') }, {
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

test('#1590 discovery counts a new person in a role only when that role buys what the seller sells, on a page that names and dates it', async () => {
  const system = (await discoveryRequest(ISSUE_SEARCH, 'Compliance reporting software')).system.map(block => block.text).join('\n')
  assert.ok(system.includes(NEW_LEADER_SIGN_RULE), 'the discovery loop is given the rule')
  assert.match(system, /A person newly in a role \(a new hire, a promotion, an appointment\) is a sign only when that role is the one that buys what the seller sells/)
  assert.match(system, /When the request names the role, only that role counts/)
  assert.match(system, /A new person in any other role is not a sign: leave the company out/)
  assert.match(system, /The proof page must name the person and their new role and state the appointment/)
  assert.match(system, /signal_date is the announcement date or the start date that page prints/)
  assert.match(system, /how long someone has been in a role[^.]*is not a date: find a dated page about the appointment, or set signal_date to null/)
  assert.match(system, /In why, say which role the person took up and how that role is responsible for what the seller sells/)
})

test('#1590 discovery and the contact pass both name the new person as the contact', async () => {
  const system = (await discoveryRequest(ISSUE_SEARCH)).system.map(block => block.text).join('\n')
  assert.ok(system.includes(NEW_LEADER_CONTACT_RULE), 'the discovery loop is told who to contact')
  assert.match(NEW_LEADER_CONTACT_RULE, /When the sign is a person newly in a role, that person is the person to contact/)
  assert.match(NEW_LEADER_CONTACT_RULE, /as the proof page prints them/)
  assert.match(NEW_LEADER_CONTACT_RULE, /Do not put another person at the company in their place/)

  const systems: string[] = []
  const lead = { company: 'Fixture Works', domain: null, signal: 'Fixture Works appointed a new head of operations', signal_date: '2026-12-01', evidence_url: 'https://fixture-works.example/news/new-head-of-operations', evidence_quote: 'Fixture Works has appointed a new head of operations', person: null, title: null, email: null, linkedin_url: null } as DiscoveredLead
  const blank = { domain: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null }
  await enrichLeads([lead], {}, { apiKey: 'fixture-only', fetch: async (_u, init) => {
    systems.push(String(JSON.parse(String(init?.body)).system))
    return sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(blank) }], usage }))
  } })
  assert.equal(systems.length, 1)
  assert.ok(systems[0].includes(NEW_LEADER_CONTACT_RULE), 'the contact pass is told the same, in the same words')
  assert.match(systems[0], /prefer the role its own pages show running it or buying for it/, 'the existing contact rule stays')
})

test('#1590 the added guidance names no trade, place, company or job title of its own', () => {
  assert.doesNotMatch(newLeaderPlan(), /\b(?:sales|sdr|marketing|engineer|dental|clinic|agency|saas|fintech|toronto|london|chief|ceo|cto|cro|vp|director|founder|owner)\b/i)
})

test('#1590 a request is asked exactly as before: same message, same tools, every earlier rule still there in order', async () => {
  const query = 'Independent publishers opening an office in Lisbon'
  const request = await discoveryRequest(query, 'Translation services')
  assert.equal(request.messages[0].content, ['Today is 2026-12-19.', 'The seller sells: Translation services', `Find: ${query}`, 'Return up to 10 leads.'].join('\n'))
  assert.equal(request.messages[0].content, userMessage({ query, offer: 'Translation services' }, '2026-12-19', 10))
  assert.deepEqual(request.tools.map(tool => [tool.name, tool.max_uses]), [['web_search', 2], ['web_fetch', 3]])
  const system = request.system.map(block => block.text).join('\n')
  // Only lines were added: with them taken out, nothing else is missing.
  const earlier = system.replace(newLeaderPlan() + '\n', '')
  assert.equal(earlier.length, system.length - newLeaderPlan().length - 1)
  const kept = ['The sign is whatever the request asks for', 'Search for the signal first', 'For hiring, prefer a readable employer careers page', 'Prefer signals from the last 90 days', 'Every qualifier in the request is a requirement, not a hint',
    'Then find the person the seller should contact at that company', 'Give an email address only when a page prints it', 'Never invent a company, a person, a date, a quote or a URL', 'When you are done, reply with ONLY a JSON object']
  let at = -1
  for (const rule of kept) { const next = earlier.indexOf(rule); assert.ok(next > at, `kept in place: ${rule}`); at = next }
})

test('#1590 the card says "New in role since <date>" only for a dated appointment under 90 days old, and always that it is not proof of budget', () => {
  const signal = 'Fixture Works appointed Dana Ruiz as head of operations'
  assert.equal(newLeaderTimingLine(signal, null, '2026-11-20', NOW), `New in role since 2026-11-20. ${NEW_LEADER_NOT_BUDGET}`)
  assert.match(NEW_LEADER_NOT_BUDGET, /timing clue, not proof of budget/)
  // An old appointment is never shown as new; an undated or future one gets no date either. The caution still shows.
  assert.equal(newLeaderTimingLine(signal, null, '2026-09-01', NOW), NEW_LEADER_NOT_BUDGET)
  assert.equal(newLeaderTimingLine(signal, null, null, NOW), NEW_LEADER_NOT_BUDGET)
  assert.equal(newLeaderTimingLine(signal, null, '2027-01-05', NOW), NEW_LEADER_NOT_BUDGET)
  assert.equal(newLeaderTimingLine(signal, null, 'last month', NOW), NEW_LEADER_NOT_BUDGET)
  // The stored kind decides first, as it does for hiring.
  assert.equal(isNewLeaderSignal('A change at the top of the company', 'leadership_change'), true)
  assert.equal(newLeaderTimingLine('A change at the top of the company', 'leadership_change', '2026-12-10', NOW), `New in role since 2026-12-10. ${NEW_LEADER_NOT_BUDGET}`)
})

test('#1590 leads with any other signal show what they showed before: no new line, and the hiring line is unchanged', () => {
  for (const [signal, kind] of [['Fixture Works raised $4 million in seed funding', null], ['Fixture Works opened a new location in Lisbon', 'expansion'], ['Fixture Works is hiring a head of operations', 'hiring'],
    ['Fixture Works is hiring an operations director', null], ['Posted a front desk receptionist job', null], ['', null], [null, null]] as const) {
    assert.equal(newLeaderTimingLine(signal, kind, '2026-12-01', NOW), null, String(signal))
  }
  assert.equal(hiringTimingLine('Fixture Works is hiring an operations director', null), 'Hiring is a timing signal, not proof they will buy.')
  assert.equal(hiringTimingLine('Fixture Works appointed Dana Ruiz as head of operations', null), null, 'an appointment is not a job posting')
})
