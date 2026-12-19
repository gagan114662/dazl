import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT, gatewayEnv } from './helpers/search-budget-world.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'

gatewayEnv()
process.env.DAZL_SEARCH_QUERIES = '3'
process.env.DAZL_BUYER_QUALIFY = '0'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

// The Toronto expansion brief from the paired benchmark. All identities are fixtures.
const query = 'Dental clinics in Toronto opening a new location or expanding'
const offer = 'Dental clinic fit-out and renovation contractor'
const context = { location: 'Toronto', offer, roles: ['Office Manager'], brief: query }
const home = 'https://northwind.example/', team = home + 'team'
const quote = 'Northwind Dental is opening a new dental clinic in Toronto.'
const seed = { company: 'Northwind Dental', domain: null, person: null, title: null, email: null,
  signal: quote, why: quote, evidence_url: home, proof: 'listed', confidence: 'medium' } as CheckedLead
const contact = { domain: 'northwind.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: team,
  evidence_url: home, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }
const pages = (staff: string) => [
  { url: home, title: seed.company, text: quote, navigation_links: [team], page_age: null },
  { url: team, title: 'Northwind Dental team', text: 'Northwind Dental. ' + staff, page_age: null },
]

test('the first turn may cite automatically read proof and team pages without another read or MX action', async () => {
  const email = 'dana.ruiz@northwind.example'
  const sources = pages('Dana Ruiz, Office Manager. ' + email)
  const reads: string[] = [], prompts: string[] = []
  const lead = await researchBuyer(seed, context, {
    read: async url => { reads.push(url); return sources.find(p => p.url === url) ?? null },
    search: async () => [], mx: async () => assert.fail('published addresses need no MX lookup'), publish: () => {},
    ask: async prompt => {
      prompts.push(prompt)
      return { action: 'finish', record: { ...contact, email, email_source_url: team } }
    },
  })
  assert.deepEqual(reads, [home, team])
  assert.equal(prompts.length, 1)
  const ledger = JSON.parse(prompts[0].split('SOURCES READ OR OBSERVED: ')[1].split('\n')[0])
  assert.equal(ledger[0].text, quote)
  assert.ok(ledger[1].text.includes(email))
  assert.match(prompts[0], /already read.{0,60}cite/i)
  assert.doesNotMatch(prompts[0], /one you opened with read|action:'mx'|search email patterns and check MX/i)
  assert.equal(lead.proof, 'confirmed')
  assert.equal(lead.evidence_quote, quote)
  assert.equal(lead.email, email)
  assert.equal(lead.email_source_url, team)
})

test('local organisations can finish on their own homepage from an internal page, keeping the verified person and source', async () => {
  const service = home + 'services'
  const company = { ...seed, evidence_url: service }
  const local = { ...context, brief: 'Dental clinics in Toronto' }
  const email = 'dana.ruiz@northwind.example'
  const sources = [...pages('Dana Ruiz, Office Manager. ' + email), {
    url: service, title: seed.company, text: 'See our services.', navigation_links: [team], page_age: null,
  }]
  const reads: string[] = [], published: CheckedLead[] = []
  const lead = await researchBuyer(company, local, {
    localCompanies: true, read: async url => { reads.push(url); return sources.find(s => s.url === url) ?? null },
    search: async () => assert.fail('all proof already read'), mx: async () => false, publish: row => { published.push(row) },
    ask: async prompt => {
      assert.match(prompt, /finish now with the official domain/)
      assert.ok(prompt.includes(quote))
      return { action:'finish', record:{...contact, area:'in_named_place', located_in:local.location, email, email_source_url:team} }
    },
  })
  assert.deepEqual(reads,[service,home,team])
  assert.deepEqual(published,[lead])
  assert.equal(lead.proof,'confirmed')
  assert.equal(lead.domain,contact.domain)
  assert.equal(lead.evidence_url,home)
  assert.equal(lead.email,email)
  assert.equal(lead.email_source_url,team)
})

test('a wider service area cannot rescue an office placed outside the requested town', async () => {
  const coverage = 'Northwind Dental serves the greater metro area.'
  const lead = await researchBuyer(seed, { ...context, brief: 'Dental clinics in Toronto' }, {
    localCompanies:true, read:async url => ({url,title:seed.company,page_age:null,text:'Northwind Dental is based in Elsewhere. ' + coverage}),
    search:async () => [], mx:async () => false, publish:() => {},
    fitCheck:async prompt => prompt.includes('Decide two things')
      ? {record:{competitive_relation:'end_buyer',area:'elsewhere',located_in:'Elsewhere'}}
      : {record:{area:'in_named_place',located_in:'greater metro area',primary_business_quote:coverage}},
    ask:async () => assert.fail('no contact work on an excluded location'),
  })
  assert.equal(lead.contact_research?.reason,'outside_service_area')
  assert.notEqual(lead.proof,'confirmed')
})

test('a local lookup keeps the business objective after reading a page and still checks the named buyer’s route', async () => {
  const location = 'Toronto', local = { ...context, brief: 'Dental clinics in ' + location }
  const text = 'Northwind Dental operates a clinic in Toronto.'
  const proof = { ...seed, signal: text, why: text }
  const prompts: string[] = [], searches: string[][] = []
  const profile = 'https://ca.linkedin.com/in/dana-ruiz'
  const lead = await researchBuyer(proof, local, {
    localCompanies: true,
    read: async url => url === home ? { url, title: seed.company, text, page_age: null } :
      { url, title: seed.company, text: 'Northwind Dental. Dana Ruiz, Office Manager.', page_age: null },
    search: async queries => {
      searches.push(queries)
      return [{ url: profile, title: 'Dana Ruiz - Office Manager - Northwind Dental | LinkedIn',
        search_snippet: 'Office Manager at Northwind Dental · Toronto', text: null, page_age: null }]
    },
    mx: async () => false, publish: () => {},
    ask: async prompt => {
      prompts.push(prompt)
      if (prompts.length === 1) return { action: 'read', url: team }
      return { action: 'finish', record: { ...contact, area: 'in_named_place', located_in: location,
        evidence_quote: text, signal: text, why: text } }
    },
  })
  assert.equal(prompts.length, 2)
  for (const prompt of prompts) {
    assert.match(prompt.split('\nBUYER: ')[0], /finish now with the official domain/)
    assert.doesNotMatch(prompt, /Follow team\/about\/contact navigation and public LinkedIn/)
  }
  assert.equal(searches.length, 1)
  assert.match(searches[0].join(' '), /Dana Ruiz/)
  assert.equal(lead.proof, 'confirmed')
  assert.equal(lead.evidence_quote, text)
  assert.equal(lead.person, contact.person)
  assert.equal(lead.title, contact.title)
  assert.equal(lead.linkedin_url, profile)
  assert.equal(lead.email ?? null, null)
})

test('finishing an in-town company still recovers a uniquely printed buyer mailbox, never a shared inbox as a person', async () => {
  const text = 'Northwind Dental operates a clinic in Toronto.'
  const email = 'dana.ruiz@northwind.example'
  for (const named of [true, false]) {
    const sources = pages(named ? 'Dana Ruiz, Office Manager. ' + email : 'Contact us at info@northwind.example.')
    sources[0].text = text
    let calls = 0
    const lead = await researchBuyer({ ...seed, signal: text, why: text }, { ...context, brief: 'Dental clinics in Toronto' }, {
      localCompanies: true, read: async url => sources.find(p => p.url === url) ?? null,
      search: async () => [], mx: async () => false, publish: () => {},
      ask: async () => {
        calls++
        return { action: 'finish', record: { ...contact, area: 'in_named_place', located_in: context.location,
          evidence_quote: text, signal: text, why: text, ...(!named ? { person: null, title: null, person_source_url: null } : {}) } }
      },
    })
    assert.equal(calls, 1)
    assert.equal(lead.proof, 'confirmed')
    assert.equal(lead.person, named ? contact.person : null)
    assert.equal(lead.email ?? null, named ? email : null)
    assert.equal(lead.email_source_url ?? null, named ? team : null)
  }
})

test('only first-party proof of the exact town can shorten research and a refused contact still gets a repair turn', async () => {
  for (const scenario of ['nonlocal', 'other town', 'no town in proof', 'directory', 'bad role', 'bad email', 'vacancy']) {
    const text = scenario === 'no town in proof' ? 'Northwind Dental operates a neighbourhood clinic.' :
      'Northwind Dental operates a clinic in Toronto.'
    const email = 'dana.ruiz@northwind.example'
    const sources = pages('Dana Ruiz, Office Manager. ' + email)
    sources[0].text = text
    const source = scenario === 'directory' ? 'https://listings.example/profile' : home
    sources[0].url = source
    const record = { ...contact, area: 'in_named_place', located_in: scenario === 'other town' ? 'Toronto West' : context.location,
      evidence_url: source, evidence_quote: text, signal: text, why: text }
    let calls = 0
    const lead = await researchBuyer({ ...seed, evidence_url: source, signal: text, why: text }, { ...context, brief: 'Dental clinics in Toronto' }, {
      localCompanies: scenario !== 'nonlocal', vacancyPatterns: scenario === 'vacancy' ? [/manager/i] : [],
      initialEvidence: scenario === 'directory' ? [sources[1]] : [],
      read: async url => sources.find(p => p.url === url) ?? null,
      search: async () => [], mx: async () => false, publish: () => {},
      ask: async prompt => {
        if (scenario === 'nonlocal' || scenario === 'vacancy') assert.doesNotMatch(prompt, /finish now with the official domain/)
        if (++calls === 1) return { action: 'finish', record: { ...record,
          ...(scenario === 'bad email' ? { email: 'unsupported@northwind.example', email_source_url: team } : {}),
          title: scenario === 'bad role' ? 'Invented Title' : contact.title } }
        return { action: 'finish', record: { ...record, email, email_source_url: team } }
      },
    })
    assert.equal(calls, 2, scenario)
    assert.equal(lead.person, contact.person)
    assert.equal(lead.email, email)
    assert.equal(lead.email_source_url, team)
  }
})

test('a legacy MX action and final inference share only that domain’s answer, never a verified address', async () => {
  const sources = pages('Jordan Carroll, Sales Director jordan.carroll@northwind.example. Dana Ruiz, Office Manager.')
  for (const domain of ['NORTHWIND.EXAMPLE', 'different.example']) {
    let turns = 0
    const checked: string[] = []
    const lead = await researchBuyer(seed, context, {
      read: async url => sources.find(p => p.url === url) ?? null, search: async () => [], publish: () => {},
      mx: async host => { checked.push(host.toLowerCase()); return host.toLowerCase() === domain.toLowerCase() },
      ask: async () => ++turns === 1 ? { action: 'mx', domain } :
        { action: 'finish', record: { ...contact, status: 'not_publicly_found' } },
    })
    assert.equal(lead.person, contact.person)
    assert.equal(lead.email ?? null, null)
    assert.deepEqual(checked, [...new Set([domain.toLowerCase(), contact.domain])])
    assert.equal(lead.likely_email ?? null, domain.toLowerCase() === contact.domain ? 'dana.ruiz@northwind.example' : null)
  }
})

test('the candidate batch keeps profile search evidence without fetching the profile or skipping other sites', async t => {
  const profile = { url: 'https://ca.linkedin.com/in/dana-ruiz', title: 'Dana Ruiz - Office Manager - Northwind Dental | LinkedIn', snippet: 'Northwind Dental in Toronto' }
  const clinic = { url: home, title: seed.company, snippet: 'Opening in Toronto' }
  const reads: string[] = [], seen: typeof profile[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    if (url.pathname === '/health') return Response.json(CONTRACT)
    if (url.hostname === 'search.fixture.test' && init?.method !== 'POST') return new Response('')
    const body = JSON.parse(String(init?.body))
    if (url.hostname === 'search.fixture.test') return Response.json({ [body.queries[0]]: [profile, clinic] })
    assert.equal(url.hostname, 'hermes.fixture.test')
    if (body.response_kind === 'buyer_venues') return Response.json({ text: '{"venues":[]}' })
    if (body.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({
      seller_category: 'contractor', buyer_types: ['dental clinics'], buyer_contacts: context.roles,
      location: context.location, search_queries: ['Toronto dental clinic new locations'],
    }) })
    assert.equal(body.response_kind, 'buyer_candidates')
    seen.push(...JSON.parse(body.prompt.split('EVIDENCE: ')[1]))
    return Response.json({ text: '{"candidates":[]}' })
  })
  const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query, offer }, {
    apiKey: 'fixture', readPage: async url => {
      reads.push(url)
      return { url, title: clinic.title, text: quote, page_age: null }
    },
  }))
  assert.equal(result.stop, 'end_turn', result.note ?? '')
  assert.equal(seen.find(row => row.url === profile.url)?.title, profile.title)
  assert.equal(seen.find(row => row.url === profile.url)?.snippet, profile.snippet)
  assert.equal(seen.find(row => row.url === clinic.url)?.snippet, quote)
  assert.deepEqual(reads, [home])
})

test('a requested vacancy with a date gets a read before generic profiles can fill every slot', async t => {
  const profiles = Array.from({length: 7}, (_, i) => ({
    url: 'https://ca.linkedin.com/in/member-' + i, title: 'Profile ' + i, snippet: 'Member of the team',
  }))
  const posting = {url:'https://example.org/careers/front', title:'Dental receptionist', snippet: 'Dental receptionist posted on ' + new Date().toISOString().slice(0,10)}
  const batches: string[][] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const u = new URL(input)
    if (u.pathname === '/health') return Response.json(CONTRACT)
    if (u.hostname === 'search.fixture.test' && init?.method !== 'POST') return new Response('')
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json({[body.queries[0]]:[...profiles, posting]})
    assert.equal(u.hostname, 'hermes.fixture.test')
    if (body.response_kind === 'buyer_venues') return Response.json({text:'{"venues":[]}'})
    if (body.response_kind === 'buyer_company_plan') return Response.json({text:JSON.stringify({
      seller_category:'contractor',buyer_types:['dental clinics'],buyer_contacts:context.roles,
      location:context.location,search_queries:['Toronto dental receptionist openings'],
    })})
    assert.equal(body.response_kind, 'buyer_candidates')
    batches.push(JSON.parse(body.prompt.split('EVIDENCE: ')[1]).map((r:{url:string})=>r.url))
    return Response.json({text:'{"candidates":[]}'})
  })
  const outcome = await runWithoutAccountSpend('test',()=> runHermesDiscovery({query:'Dental clinics in Toronto hiring a dental receptionist',offer}, {
    apiKey:'fixture',readPage:async () => null,
  }))
  assert.equal(outcome.stop,'end_turn')
  assert.equal(batches[0].length,6)
  assert.ok(batches[0].includes(posting.url))
  assert.deepEqual(batches.flat().sort(), [...profiles,posting].map(r=>r.url).sort())
  assert.deepEqual(outcome.leads, [], 'a date in a search snippet grants no proof')
})

test('a full search response keeps the team page without spending another turn to read it again', async () => {
  const email = 'dana.ruiz@northwind.example'
  const sources = pages('Dana Ruiz, Office Manager. ' + email + '. ' + 'More about the team. '.repeat(55))
  const title = 'Northwind Dental team and new clinic information'
  const hits = Array.from({length: 18}, (_, i) => ({
    url: (i < 8 ? 'https://ca.linkedin.com/in/manager-' : 'https://business.example/listings/office-') + i,
    title, search_title: title,
    search_snippet: 'Read about local businesses in your community. '.repeat(8), text: null, page_age: null,
  }))
  const prompts: string[] = []
  const result = await researchBuyer(seed, context, {
    read: async url => sources.find(p => p.url === url) ?? null,
    search: async () => hits, mx: async () => false, publish: () => {},
    ask: async prompt => {
      prompts.push(prompt)
      if (prompts.length === 1) return { action: 'search', queries: ['Northwind Dental clinic expansion', 'Northwind Dental management'] }
      if (prompts.length === 2 && !prompt.includes(email)) return { action: 'read', url: team }
      return { action: 'finish', record: { ...contact, email, email_source_url: team } }
    },
  })
  assert.equal(result.email, email)
  assert.equal(result.email_source_url, team)
  assert.ok(prompts.every(prompt => Buffer.byteLength(prompt) <= 31000))
  assert.ok(prompts[1].includes(quote))
  assert.ok(hits.every(hit => prompts[1].includes('"'+hit.url+'"')))
  assert.equal(prompts.length, 2)
})
