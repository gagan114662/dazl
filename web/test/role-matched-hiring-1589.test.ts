// #1589: hiring is a sign only when the advertised role matches, and the person to contact is the one the role reports to, never the
// person who posted the job. Both are instructions to the one discovery loop (lib/discover) and its contact pass, given ONLY when the
// request itself asks for hiring (read by the targeting compiler, lib/scan/targeting.ts); any other request keeps the
// base instructions. Nothing here reads a feed, and no code decides whether a lead is kept. The first request is one of the issue's own
// fixed production searches, word for word; the companies are invented and the model is stubbed, so no network is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverLeads, userMessage, type DiscoveredLead } from '../lib/discover/agent.ts'
import { enrichLeads } from '../lib/discover/enrich.ts'
import { runDiscovery } from '../lib/discover/run.ts'
import { hiringRolePlan, HIRING_CONTACT_RULE, HIRING_POSTING_FIELDS, requestAsksForHiring } from '../lib/discover/hiring-role-plan.ts'
import { companyEventPlan } from '../lib/discover/company-event-plan.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'
import { BASE_DISCOVERY_FINGERPRINT, fingerprint } from './helpers/discovery-prompt-fingerprint.ts'

const ISSUE_SEARCH = 'B2B SaaS founders in the US and Canada hiring their first SDR or salesperson'
const NOT_HIRING = 'Independent publishers opening an office in Lisbon'
const MAIN_CONTACT = { length: 1913, sha256: '291aa8f3aa459667a2be6d4332dbc57ad7522469d64bb77492e16d9d8f2b3106' }
// #1592: two of the requests below ask for a company event (an office opening, an expansion), so they now also get that one rule and
// its answer field (test/company-events-1592.test.ts). Hiring's own claim is unchanged: with that block taken out, only the base instructions remain.
const withoutCompanyEvent = (text: string) => text.replace(companyEventPlan() + '\n', '').replace('"event_kind":null,', '')
// The two fields a job posting's lead answers beside its quote (the posting's stated gap and named tools), in the answer shape.
const POSTING_SHAPE = '"evidence_quote":null,"stated_gap":null,"named_tools":[],"alternate_evidence":null,'
const usage = { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } }

type DiscoveryRequest = { system: { text: string }[]; messages: { content: string }[]; tools: { name: string; max_uses: number }[] }
async function discoveryRequest(query: string, offer?: string, reviewedSignals?: string[]): Promise<DiscoveryRequest & { text: string }> {
  const requests: DiscoveryRequest[] = []
  await discoverLeads({ query, offer, reviewedSignals, maxSearches: 2, maxFetches: 3, today: new Date('2026-12-19T00:00:00Z') }, {
    apiKey: 'synthetic-test-key',
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as DiscoveryRequest & { model: string }
      requests.push(request)
      return sseResponse(sseEvents({ id: 'msg_role_match_fixture', model: request.model, stop_reason: 'end_turn', content: [{ type: 'text', text: '<json>{"leads":[]}</json>' }], usage }))
    },
  })
  assert.equal(requests.length, 1)
  return { ...requests[0], text: requests[0].system.map(block => block.text).join('\n') }
}
const posting = { company: 'Fixture Works', domain: null, signal: 'Job posting for a field coordinator', signal_date: '2026-12-01', evidence_url: 'https://fixture-works.example/careers/field-coordinator', evidence_quote: 'Field Coordinator', person: null, title: null, email: null, linkedin_url: null } as DiscoveredLead
async function contactSystem(hiring?: boolean): Promise<string> {
  const systems: string[] = []
  const blank = { domain: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null }
  await enrichLeads([posting], hiring === undefined ? {} : { hiring }, { apiKey: 'fixture-only', fetch: async (_u, init) => {
    systems.push(String(JSON.parse(String(init?.body)).system))
    return sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(blank) }], usage }))
  } })
  assert.equal(systems.length, 1)
  return systems[0]
}

test('#1589 a request that asks for hiring is read by the targeting compiler; any other request is not', () => {
  for (const query of [ISSUE_SEARCH, 'Logistics firms that are hiring', 'Clinics that posted a job for a receptionist', 'Firms recruiting for payroll managers'])
    assert.equal(requestAsksForHiring(query), true, query)
  // the issue's three other fixed searches, a team that is growing, a hire already made, and a request that rules hiring out
  for (const query of ['Dental clinics in Toronto opening a new location or expanding', 'London fintech startups that just raised a seed or Series A', 'Marketing agencies in Toronto looking to win more clients',
    'Companies expanding their team', 'Startups that hired a new VP of Sales', 'Agencies not hiring an SDR', NOT_HIRING, '', null])
    assert.equal(requestAsksForHiring(query), false, String(query))
  assert.equal(requestAsksForHiring('Agencies in Leeds', ['hiring a bookkeeper']), true, 'a reviewed signal that asks for hiring counts as the request')
  assert.equal(requestAsksForHiring('Agencies in Leeds', ['opened a second office']), false)
})

test('#1589 a request that is not about hiring receives the base discovery prompt byte for byte', async () => {
  for (const [query, offer] of [[NOT_HIRING, 'Translation services'], ['Companies expanding their team', 'Office furniture'], ['Marketing agencies in Toronto looking to win more clients', undefined]] as const) {
    const request = await discoveryRequest(query, offer)
    assert.deepEqual(fingerprint(withoutCompanyEvent(request.text)), BASE_DISCOVERY_FINGERPRINT, query)
    assert.equal(request.messages[0].content, userMessage({ query, offer }, '2026-12-19', 10))
    assert.deepEqual(request.tools.map(tool => [tool.name, tool.max_uses]), [['web_search', 2], ['web_fetch', 3]])
  }
  assert.equal((await discoveryRequest(NOT_HIRING, 'Translation services')).messages[0].content, ['Today is 2026-12-19.', 'The seller sells: Translation services', `Find: ${NOT_HIRING}`, 'Return up to 10 leads.'].join('\n'))
  assert.deepEqual(fingerprint(await contactSystem()), MAIN_CONTACT, 'the contact pass with no hiring request')
  assert.deepEqual(fingerprint(await contactSystem(false)), MAIN_CONTACT)
})

test('#1589 a hiring request adds the role rule, the posting fields and the contact rule, and nothing else changes', async () => {
  const request = await discoveryRequest(ISSUE_SEARCH, 'Outbound sales training for founders')
  assert.match(request.text, /A job posting is a sign only when the role it advertises matches/)
  assert.match(request.text, /When the request names the role, only that role counts/)
  assert.match(request.text, /work the seller's offer does, supports or replaces/)
  assert.match(request.text, /hiring for any other role is hiring, not a sign that it needs what the seller sells: leave it out/i)
  assert.match(request.text, /In why, say which role is advertised and how it ties to what the seller sells/)
  assert.ok(request.text.includes(HIRING_CONTACT_RULE))
  assert.ok(request.text.includes(hiringRolePlan() + '\n' + HIRING_POSTING_FIELDS + '\n'), 'the posting fields follow the role rule')
  assert.ok(request.text.includes(POSTING_SHAPE), 'the answer shape carries the two fields beside the quote')
  // with the three added lines and the two fields taken out, it is main's text
  assert.deepEqual(fingerprint(request.text.replace(hiringRolePlan() + '\n', '').replace(HIRING_POSTING_FIELDS + '\n', '').replace(HIRING_CONTACT_RULE + '\n', '')
    .replace(POSTING_SHAPE, '"evidence_quote":null,"alternate_evidence":null,')), BASE_DISCOVERY_FINGERPRINT)
  assert.equal(request.messages[0].content, userMessage({ query: ISSUE_SEARCH, offer: 'Outbound sales training for founders' }, '2026-12-19', 10))
  assert.ok((await discoveryRequest('Agencies in Leeds', undefined, ['hiring a bookkeeper'])).text.includes(hiringRolePlan()), 'a reviewed hiring signal adds them too')

  const contact = await contactSystem(true)
  assert.ok(contact.includes(HIRING_CONTACT_RULE))
  assert.deepEqual(fingerprint(contact.replace(HIRING_CONTACT_RULE + '\n', '')), MAIN_CONTACT)
})

test('#1589 the run tells the contact pass whether the request asked for hiring', async () => {
  const lead = (company: string): DiscoveredLead => ({ company, domain: null, signal: 'opening a new site', signal_date: '2026-10-14', evidence_url: `https://news.example/${company.toLowerCase().replace(/\W+/g, '-')}`, evidence_quote: `${company} said it is opening a new site`, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '' })
  const leads = ['A Co', 'B Co', 'C Co', 'D Co', 'E Co'].map(lead)
  const zero = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }
  const judge: typeof fetch = async () => Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
  const asked: (boolean | undefined)[] = []
  for (const query of [ISSUE_SEARCH, NOT_HIRING]) {
    await runDiscovery({ query }, { maxUsd: 1 }, { apiKey: 'fixture-only', fetch: judge,
      discover: async () => ({ leads, seen: leads.map(l => ({ url: l.evidence_url, title: l.company, page_age: null, text: `On 14 October 2026 ${l.company} said it is opening a new site.` })), usage: { ...zero, searches: 5, requests: 1, usd: 0.3 }, stop: 'end_turn', model: 'm', note: null }),
      enrich: async (todo, o) => { asked.push(o.hiring); return { leads: todo, usage: { ...zero, searches: 0, requests: 0, usd: 0 }, seen: [], enriched: 0 } } })
  }
  assert.deepEqual(asked, [true, false])
})

test('#1589 the contact rule looks on the posting first, leaves the person empty when no page names one, and names no title', () => {
  assert.match(HIRING_CONTACT_RULE, /the one the posting says the role reports to, or who leads the team or the business the role joins/)
  assert.match(HIRING_CONTACT_RULE, /Look on the posting first, then on the company's own team or about page/)
  assert.match(HIRING_CONTACT_RULE, /The person who posted the job or handles its applications is not that person, unless the seller sells to the people who do the hiring/)
  assert.match(HIRING_CONTACT_RULE, /When no page names such a person, leave the person empty rather than guess one/)
  const added = hiringRolePlan() + '\n' + HIRING_POSTING_FIELDS + '\n' + HIRING_CONTACT_RULE
  assert.doesNotMatch(added, /\b(?:recruiter|hr|human resources|talent|manager|director|sales|sdr|marketing|engineer|dental|clinic|agency|saas|fintech|toronto|london)\b/i)
})
