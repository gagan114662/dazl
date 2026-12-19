// #1589: hiring is a sign only when the advertised role matches, and the person to contact is the one the role reports to, never the
// recruiter. Both are instructions to the one discovery loop (lib/discover) and its contact pass: nothing here reads a feed, and no
// code decides whether a lead is kept. The first request is one of the issue's own fixed production searches, word for word; the
// companies are invented and the model is stubbed, so no network is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverLeads, userMessage, type DiscoveredLead } from '../lib/discover/agent.ts'
import { enrichLeads } from '../lib/discover/enrich.ts'
import { hiringRolePlan, HIRING_CONTACT_RULE } from '../lib/discover/hiring-role-plan.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

const ISSUE_SEARCH = 'B2B SaaS founders in the US and Canada hiring their first SDR or salesperson'
const usage = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } }

type DiscoveryRequest = { system: { text: string }[]; messages: { content: string }[]; tools: { name: string; max_uses: number }[] }
async function discoveryRequest(query: string, offer?: string): Promise<DiscoveryRequest> {
  const requests: DiscoveryRequest[] = []
  await discoverLeads({ query, offer, maxSearches: 2, maxFetches: 3, today: new Date('2026-12-19T00:00:00Z') }, {
    apiKey: 'synthetic-test-key',
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as DiscoveryRequest & { model: string }
      requests.push(request)
      return sseResponse(sseEvents({ id: 'msg_role_match_fixture', model: request.model, stop_reason: 'end_turn', content: [{ type: 'text', text: '<json>{"leads":[]}</json>' }], usage }))
    },
  })
  assert.equal(requests.length, 1)
  return requests[0]
}

test('#1589 discovery counts a job posting only for the role the request names or the seller\'s offer serves', async () => {
  const system = (await discoveryRequest(ISSUE_SEARCH, 'Outbound sales training for founders')).system.map(block => block.text).join('\n')
  assert.match(system, /A job posting is a sign only when the role it advertises matches/)
  assert.match(system, /When the request names the role, only that role counts/)
  assert.match(system, /work the seller's offer does, supports or replaces/)
  assert.match(system, /hiring for any other role is hiring, not a sign that it needs what the seller sells: leave it out/i)
  assert.match(system, /In why, say which role is advertised and how it ties to what the seller sells/)
})

test('#1589 discovery and the contact pass both name the person the role reports to, not the recruiter', async () => {
  const system = (await discoveryRequest(ISSUE_SEARCH)).system.map(block => block.text).join('\n')
  assert.ok(system.includes(HIRING_CONTACT_RULE), 'the discovery loop is told who to contact for a job posting')
  assert.match(HIRING_CONTACT_RULE, /the person the advertised role reports to or who leads the team it joins/)
  assert.match(HIRING_CONTACT_RULE, /recruiter or the hiring or HR contact who handles the vacancy is not that person/)
  assert.match(HIRING_CONTACT_RULE, /unless the seller sells to the people who do the hiring/)

  const systems: string[] = []
  const lead = { company: 'Fixture Works', domain: null, signal: 'Job posting for a field coordinator', signal_date: '2026-12-01', evidence_url: 'https://fixture-works.example/careers/field-coordinator', evidence_quote: 'Field Coordinator', person: null, title: null, email: null, linkedin_url: null } as DiscoveredLead
  const blank = { domain: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null }
  await enrichLeads([lead], {}, { apiKey: 'fixture-only', fetch: async (_u, init) => {
    systems.push(String(JSON.parse(String(init?.body)).system))
    return sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(blank) }], usage }))
  } })
  assert.equal(systems.length, 1)
  assert.ok(systems[0].includes(HIRING_CONTACT_RULE), 'the contact pass is told the same')
  assert.match(systems[0], /prefer the role its own pages show running it or buying for it/, 'the existing contact rule stays')
})

test('#1589 the added guidance names no trade, place, company or job title of its own', () => {
  const added = hiringRolePlan() + '\n' + HIRING_CONTACT_RULE
  assert.doesNotMatch(added, /\b(?:sales|sdr|marketing|engineer|dental|clinic|agency|saas|fintech|toronto|london)\b/i)
})

test('#1589 a request that is not about hiring is asked exactly as before: same message, same tools, same earlier rules', async () => {
  const query = 'Independent publishers opening an office in Lisbon'
  const request = await discoveryRequest(query, 'Translation services')
  assert.equal(request.messages[0].content, ['Today is 2026-12-19.', 'The seller sells: Translation services', `Find: ${query}`, 'Return up to 10 leads.'].join('\n'))
  assert.equal(request.messages[0].content, userMessage({ query, offer: 'Translation services' }, '2026-12-19', 10))
  assert.deepEqual(request.tools.map(tool => [tool.name, tool.max_uses]), [['web_search', 2], ['web_fetch', 3]])
  const system = request.system.map(block => block.text).join('\n')
  // Only lines were added: with them taken out, every earlier rule is still there, in order.
  const earlier = system.replace(hiringRolePlan() + '\n', '').replace(HIRING_CONTACT_RULE + '\n', '')
  assert.equal(earlier.length, system.length - hiringRolePlan().length - HIRING_CONTACT_RULE.length - 2)
  const kept = ['The sign is whatever the request asks for', 'Search for the signal first', 'For hiring, prefer a readable employer careers page', 'Every qualifier in the request is a requirement, not a hint',
    'Then find the person the seller should contact at that company', 'Give an email address only when a page prints it', 'Never invent a company, a person, a date, a quote or a URL', 'When you are done, reply with ONLY a JSON object']
  let at = -1
  for (const rule of kept) { const next = earlier.indexOf(rule); assert.ok(next > at, `kept in place: ${rule}`); at = next }
})
