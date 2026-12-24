// One company's research when the search runs out of budget (lib/search/buyer-research-agent.ts). A company the research had
// already proven ends there with what was proven; an unproven one is passed on as not checked; any other refusal still stops the
// research as it always did; and one search reaching its limit does not rest the people lookup of every other search.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { isShown } from '../lib/discover/check.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const { researchBuyer, peopleLookupResting, restPeopleLookup } = await import('../lib/search/buyer-research-agent.ts')
const { budgetRefusal } = await import('../lib/search/hermes-search.ts')

const url = 'https://buyer.example/team'
const quote = 'Buyer Offices operates an Oakville office for forty staff.'
const page = { url, title: 'Buyer Offices team', page_age: null as string | null, text: 'Buyer Offices. ' + quote }
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead
// A record that proves the company and names nobody: the research goes on to look for a person.
const proven = { company: 'Buyer Offices', domain: 'buyer.example', person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: url, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }
const context = { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }
const base = { search: async () => [], read: async (u: string) => u === url ? page : null, mx: async () => true }

// The subscription gateway can lose a follow-up after the company and person have already been verified.
const unavailable = () => Object.assign(new Error('buyer_completion_unavailable'), { name: 'CompletionRejected', status: 502, gatewayError: 'flat_plan_failed' })
const owner = { person: 'Dana Ruiz', title: 'Founder', person_source_url: url }
const buyer = { ...context, roles: ['Founder'], brief: 'Founders and CEOs of small B2B companies that sell to other businesses and do their own outbound prospecting.' }
const day = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10)
const event = `Buyer Offices opened a new office on ${day}.`
const readOwner = async (u: string) => u === url ? { ...page, text: event + ' Dana Ruiz, Founder. ' + quote } : null
const verified = { ...proven, ...owner, evidence_quote: event, signal: event, signal_date: day }

test('#2250 #2251 a failed contact follow-up saves only the verified person and dated company proof, once', async () => {
  const published: CheckedLead[] = []
  let turns = 0, searches = 0
  const lead = await researchBuyer(seed, buyer, { ...base, read: readOwner, publish: l => { published.push(l) },
    qualify: async () => ({ verdict: 'MATCH', score: 88, deciding_quote: quote }),
    search: async () => { searches++; return [] },
    ask: async () => { if (++turns === 1) return { action: 'finish', record: verified }; throw unavailable() } })
  assert.equal(turns, 2)
  assert.equal(searches, 0, 'no further lookups after the gateway stopped')
  assert.deepEqual(published, [lead])
  assert.ok(isShown(lead))
  assert.equal(lead.proof, 'confirmed')
  assert.equal(lead.qualification?.score, 88)
  assert.equal(lead.evidence_quote, event)
  assert.equal(lead.date, day)
  assert.equal(lead.date_on_page, true)
  assert.equal(lead.person, owner.person)
  assert.equal(lead.person_source_url, url)
  assert.equal(lead.email ?? null, null)
  assert.equal(lead.linkedin_url ?? null, null)
  assert.equal(lead.contact_research?.reason, 'verification_unavailable')
})

test('#2250 #2251 a verified person without company proof, cancellation and uncertain accounting never publish on an interruption', async () => {
  for (const cause of ['unproven', 'cancelled', 'accounting_uncertain']) {
    const ac = new AbortController(), published: CheckedLead[] = []
    const failure = cause === 'accounting_uncertain' ? new Error(cause) : unavailable()
    const record = cause === 'unproven' ? { ...verified, signal_date: null, evidence_quote: 'Buyer Offices just moved to another country.', signal: 'Buyer Offices just moved to another country.' } : verified
    let turns = 0
    await assert.rejects(researchBuyer(seed, buyer, { ...base, signal: ac.signal, read: readOwner, publish: l => { published.push(l) },
      ask: async () => { if (++turns === 1) return { action: 'finish', record }; if (cause === 'cancelled') ac.abort(); throw failure } }),
    e => e === failure || (cause === 'cancelled' && e === ac.signal.reason))
    assert.equal(turns, 2)
    assert.deepEqual(published, [], cause)
  }
})

test('#2250 a newly read team page cannot bypass the location check when the next turn is unavailable', async () => {
  const directory = 'https://directory.example/listing', home = 'https://buyer.example/'
  const listing = { ...page, title: 'Directory listing', url: directory, text: event }
  const site = { ...page, url: home, navigation_links: [url] }
  for (const located_in of ['Oakville', 'Elsewhere']) {
    let turns = 0, teamRead = false
    const record = { ...proven, evidence_url: directory, evidence_quote: event, signal: event, located_in, area: 'in_named_place' }
    const lead = await researchBuyer({ ...seed, evidence_url: directory }, buyer, { ...base, publish: () => {},
      read: async u => { if (u === url) teamRead = true; return u === directory ? listing : u === home ? site : u === url ? page : null },
      ask: async () => { if (++turns === 1) return { action: 'finish', record }; throw unavailable() } })
    assert.equal(teamRead, true)
    assert.equal(isShown(lead), located_in === buyer.location)
    assert.equal(lead.person ?? null, null)
    assert.equal(turns, located_in === buyer.location ? 2 : 1)
    assert.equal(lead.contact_research?.reason, located_in === buyer.location ? 'verification_unavailable' : 'outside_service_area')
  }
})

// Every refusal that is not a spending limit of the search or the account, by the reason codes lib/scan/spend-cap.ts, lib/llm/spend-pool.ts and
// lib/llm/spend-guard.ts throw: a lost claim, accounting that is uncertain or unsettled, a price that is unknown or invalid, a provider's rejection.
const NOT_A_LIMIT = ['ownership_lost', 'scan_not_found', 'accounting_uncertain', 'accounting_unsettled', 'reservation_not_saved', 'reservation_invalid', 'ledger_unavailable',
  'price_unknown', 'price_invalid', 'units_invalid', 'cost_invalid', 'model_unpriced', 'count_failed', 'provider_rejected', 'vendor_rejected', 'account_limits_missing', 'no_spend_context', 'trial_budget_reached']

test('only four reason codes are a spending limit: the search\'s budget, the scan\'s cap, the request\'s own limit, the account\'s day or month window', () => {
  for (const reason of ['scan_spend_cap', 'over_cap', 'over_limit', 'owner_pool_limit']) assert.equal(budgetRefusal(new SpendRefused(reason)), true, reason)
  for (const reason of NOT_A_LIMIT) assert.equal(budgetRefusal(new SpendRefused(reason)), false, reason)
  assert.equal(budgetRefusal(new Error('spend_refused:scan_spend_cap')), false, 'only a refusal the spend layer threw')
  assert.equal(budgetRefusal(Object.assign(new Error('aborted'), { name: 'AbortError' })), false)
})

test('a proven company whose next turn the budget refuses ends with what was proven, published once', async () => {
  let turns = 0; const published: CheckedLead[] = []
  const lead = await researchBuyer(seed, context, { ...base, outOfBudget: budgetRefusal, publish: l => { published.push(l) },
    ask: async () => { if (++turns === 1) return { action: 'finish', record: proven }; throw new SpendRefused('scan_spend_cap') } })
  assert.equal(turns, 2, 'the refused turn was the last thing asked')
  assert.equal(lead.proof, 'confirmed'); assert.ok(isShown(lead)); assert.equal(lead.company, 'Buyer Offices')
  assert.equal(lead.contact_research?.reason, 'research_budget_stopped')
  assert.deepEqual(published.map(l => [l.company, l.proof]), [['Buyer Offices', 'confirmed']])
})

test('the same for every other spending limit that can refuse the turn: the scan\'s cap, the request\'s own limit, the account\'s day or month limit', async () => {
  for (const reason of ['over_cap', 'over_limit', 'owner_pool_limit']) {
    let turns = 0
    const lead = await researchBuyer(seed, context, { ...base, outOfBudget: budgetRefusal, publish: () => {},
      ask: async () => { if (++turns === 1) return { action: 'finish', record: proven }; throw new SpendRefused(reason) } })
    assert.equal(lead.contact_research?.reason, 'research_budget_stopped', reason); assert.equal(lead.proof, 'confirmed', reason)
  }
})

test('a company with nothing proven yet is passed on as it was: the refusal reaches the search, nothing is published', async () => {
  const published: CheckedLead[] = []
  await assert.rejects(researchBuyer(seed, context, { ...base, outOfBudget: budgetRefusal, publish: l => { published.push(l) },
    ask: async () => { throw new SpendRefused('scan_spend_cap') } }), (e: unknown) => e instanceof SpendRefused && e.reason === 'scan_spend_cap')
  assert.deepEqual(published, [])
})

test('a refusal that is not a spending limit of the search or the account stops a proven company\'s research exactly as before', async () => {
  for (const reason of NOT_A_LIMIT) {
    let turns = 0; const published: CheckedLead[] = []
    await assert.rejects(researchBuyer(seed, context, { ...base, outOfBudget: budgetRefusal, publish: l => { published.push(l) },
      ask: async () => { if (++turns === 1) return { action: 'finish', record: proven }; throw new SpendRefused(reason) } }), (e: unknown) => e instanceof SpendRefused && e.reason === reason, reason)
    assert.deepEqual(published, [], reason)
  }
  // and a caller that does not say what its budget's refusal looks like gets every refusal back, the budget's too
  let turns = 0
  await assert.rejects(researchBuyer(seed, context, { ...base, publish: () => {},
    ask: async () => { if (++turns === 1) return { action: 'finish', record: proven }; throw new SpendRefused('scan_spend_cap') } }), (e: unknown) => e instanceof SpendRefused)
})

test('the budget refusing the question behind the people lookup leaves the lead as it was and does not rest the lookup for other searches', async () => {
  restPeopleLookup(Date.now(), 0)
  const news = 'https://news.example/buyer-offices-award'
  const article = { url: news, title: 'Buyer Offices wins award', page_age: null as string | null, text: 'Buyer Offices won the service award on Friday. Dana Ruiz, Office Manager at Buyer Offices, accepted it.' }
  const profile = { url: 'https://www.linkedin.com/in/dana-ruiz', title: 'Dana Ruiz - Buyer Offices | LinkedIn', search_title: 'Dana Ruiz - Buyer Offices | LinkedIn', search_snippet: 'Office manager · Buyer Offices', text: null, page_age: null }
  let roleAsked = 0, turns = 0
  try {
    const lead = await researchBuyer(seed, context, { outOfBudget: budgetRefusal, publish: () => {}, mx: async () => true,
      read: async u => u === url ? page : u === news ? article : null,
      search: async qs => qs[0].startsWith('site:linkedin.com/in "Buyer Offices"') ? [profile] : /^"Dana Ruiz" "Buyer Offices"$/.test(qs[0]) ? [{ url: news, title: article.title, search_title: article.title, search_snippet: 'Dana Ruiz of Buyer Offices', text: null, page_age: null }] : [],
      // the first look at the company is answered; the question about the person's role is the one the budget refuses
      fitCheck: async p => { if (/current job title/.test(p)) { roleAsked++; throw new SpendRefused('scan_spend_cap') } return { action: 'finish', record: { competitive_relation: 'end_buyer', located_in: null, area: 'not_stated', primary_business_quote: null } } },
      ask: async () => { if (++turns === 1) return { action: 'finish', record: proven }; throw new SpendRefused('scan_spend_cap') } })
    assert.equal(roleAsked, 1, 'the lookup got as far as its question')
    assert.equal(lead.proof, 'confirmed'); assert.equal(lead.person ?? null, null); assert.equal(lead.contact_research?.reason, 'research_budget_stopped')
    assert.equal(peopleLookupResting(), false, 'a search out of budget is not the search service being slow')
    // a refusal that is not the budget's is not proof the service is well either: that one rests the lookup as before
    roleAsked = 0; turns = 0
    await researchBuyer(seed, context, { outOfBudget: budgetRefusal, publish: () => {}, mx: async () => true,
      read: async u => u === url ? page : u === news ? article : null,
      search: async qs => qs[0].startsWith('site:linkedin.com/in "Buyer Offices"') ? [profile] : /^"Dana Ruiz" "Buyer Offices"$/.test(qs[0]) ? [{ url: news, title: article.title, search_title: article.title, search_snippet: 'Dana Ruiz of Buyer Offices', text: null, page_age: null }] : [],
      fitCheck: async p => { if (/current job title/.test(p)) { roleAsked++; throw new TypeError('fetch failed') } return { action: 'finish', record: { competitive_relation: 'end_buyer', located_in: null, area: 'not_stated', primary_business_quote: null } } },
      ask: async () => { if (++turns === 1) return { action: 'finish', record: proven }; return { action: 'finish', record: { ...proven, status: 'not_publicly_found' } } } })
    assert.equal(roleAsked, 1); assert.equal(peopleLookupResting(), true)
  } finally { restPeopleLookup(Date.now(), 0) }
})
