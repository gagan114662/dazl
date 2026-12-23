import assert from 'node:assert/strict'
import test from 'node:test'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const anchor = Date.now()
const day = (ago: number) => new Date(anchor - ago * 86_400_000).toISOString().slice(0, 10)
const domain = 'buyer.example', company = 'Buyer Offices'
const news = 'https://buyer.example/news', team = 'https://buyer.example/team'
const opening = `Buyer Offices opened a new office on ${day(2)}.`
const general = 'Buyer Offices operates an Oakville office for forty staff.'
const seed = { company, domain: null, person: null, title: null, email: null, signal: general, why: general,
  evidence_url: news, proof: 'listed', confidence: 'medium' } as CheckedLead

// The first answer proves an event. The next turn repairs only the contact, citing the company's team page.
async function research(options: { site?: string; firstDay?: string; firstQuote?: string; nextDay?: string; nextQuote?: string; relation?: string } = {}) {
  const site = options.site ?? domain, source = `https://${site}/team`, quote = options.nextQuote ?? general
  const contact = { person: 'Dana Ruiz', title: 'Office Manager', person_source_url: source,
    email: 'dana.ruiz@' + site, email_source_url: source }
  const firstQuote = options.firstQuote ?? opening
  const record = { domain, evidence_quote: firstQuote, signal: firstQuote, signal_date: options.firstDay ?? day(2), why: 'New office.',
    evidence_url: news, competitive_relation: 'end_buyer', status: 'complete' }
  const staff = { url: source, title: company, text: quote + ' Dana Ruiz, Office Manager. ' + contact.email, page_age: null }
  const published: CheckedLead[] = []
  let turns = 0
  const lead = await researchBuyer(seed, { location: 'Oakville', offer: 'Office catering', roles: ['Office Manager'] }, {
    initialEvidence: [staff],
    read: async url => url === news ? { url, title: company, text: firstQuote, page_age: null } : null,
    search: async () => [], mx: async () => false,
    ask: async () => ({ action: 'finish', record: ++turns === 1 ? record : {
      ...record, ...contact, competitive_relation: options.relation ?? 'end_buyer', domain: site, evidence_url: source,
      evidence_quote: quote, signal: quote, signal_date: options.nextDay ?? null, why: 'Office staff.', status: 'not_publicly_found',
    } }),
    publish: l => { published.push(l) },
  })
  assert.equal(turns, 2)
  assert.deepEqual(published, [lead])
  return lead
}

test.beforeEach(t => {
  assert.ok('mock' in t)
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
})

test('#2250 a requested opening deep in the source survives the handoff to research', async () => {
  const target = 'Buyer Offices advertised a studio coordinator vacancy on ' + day(3) + '.'
  const text = 'Company history. '.repeat(100) + 'Other department manager. ' + 'Department pages. '.repeat(140) + target + ' Footer.'.repeat(60)
  const prompts: string[] = []
  await researchBuyer(seed, { location: '', offer: null, roles: [] }, {
    vacancyPatterns: [/studio coordinator/i],
    initialEvidence: [{ url: news, title: company, text, page_age: null }],
    read: async () => null, search: async () => [], mx: async () => false,
    ask: async prompt => { prompts.push(prompt); return null }, publish: async () => {},
  })
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].includes(target))
})

test('#2250 adding many secondary pages cannot evict the original proof from a research turn', async () => {
  const prompts: string[] = []
  const extras = Array.from({ length: 25 }, (_, i) => ({
    url: 'https://buyer.example/team/' + i, title: company, text: 'Staff directory. '.repeat(200), page_age: null,
  }))
  await researchBuyer(seed, { location: '', offer: null, roles: [] }, {
    initialEvidence: [{ url: news, title: company, text: opening, page_age: null }, ...extras],
    read: async () => null, search: async () => [], mx: async () => false,
    ask: async prompt => { prompts.push(prompt); return null }, publish: async () => {},
  })
  assert.equal(prompts.length, 1)
  assert.ok(Buffer.byteLength(prompts[0]) <= 31000)
  assert.ok(prompts[0].includes(opening))
})

test('contact repair preserves the complete verified event and keeps the new contact on its own source', async () => {
  const lead = await research()
  assert.equal(lead.evidence_url, news)
  assert.equal(lead.evidence_quote, opening)
  assert.equal(lead.signal, opening)
  assert.equal(lead.why, 'New office.')
  assert.equal(lead.date, day(2))
  assert.equal(lead.date_on_page, true)
  assert.equal(lead.date_source, 'page')
  assert.equal(lead.person, 'Dana Ruiz')
  assert.equal(lead.email, 'dana.ruiz@buyer.example')
  assert.equal(lead.person_source_url, team)
  assert.equal(lead.email_source_url, team)
})

test('a namesake, an unverified first date or a conflicting later claim cannot inherit a verified day', async () => {
  for (const options of [{ site: 'namesake.example' }, { firstDay: day(7) }, { nextDay: day(3) },
    { firstDay: day(-1), firstQuote: `Buyer Offices opened a new office on ${day(-1)}.` },
    { nextQuote: 'Buyer Offices opened another office in 2002.' }]) {
    const lead = await research(options)
    assert.equal(lead.date, null)
    assert.equal(lead.date_on_page, false)
    assert.notEqual(lead.evidence_url, news)
  }
})

test('a newly verified event and a later buyer exclusion each supersede the earlier claim', async () => {
  const nextQuote = `Buyer Offices opened another office on ${day(1)}.`
  const lead = await research({ nextDay: day(1), nextQuote })
  assert.equal(lead.evidence_url, team)
  assert.equal(lead.evidence_quote, nextQuote)
  assert.equal(lead.date, day(1))
  assert.equal(lead.date_on_page, true)
  const excluded = await research({ relation: 'same_category' })
  assert.equal(excluded.proof, 'unseen')
  assert.equal(excluded.contact_research?.reason, 'buyer_fit_not_established')
})

// The real founder checks surfaced product slogans on an imprint and opening
// pages. A subsequent contact lookup must not turn one into the buying event.
test('#2250 #2251 a final profile search cannot replace the verified event with the contact page slogan', async () => {
  const slogan = 'Buyer Offices is a top-rated AI search monitoring platform.'
  const profile = 'https://www.linkedin.com/in/dana-ruiz'
  const staff = { url: team, title: company, text: slogan + ' Dana Ruiz, Office Manager.', page_age: null }
  const event = { domain, evidence_url: news, signal: opening, evidence_quote: opening, signal_date: day(2),
    competitive_relation: 'end_buyer', why: 'New office.', status: 'complete' }
  let turns = 0, searches = 0
  const published: CheckedLead[] = []
  const lead = await researchBuyer(seed, { location: 'Oakville', offer: 'Office catering', roles: ['Office Manager'] }, {
    initialEvidence: [staff], mx: async () => false,
    read: async url => url === news ? { url, title: company, text: opening, page_age: null } : null,
    search: async () => {
      searches++
      return [{ url: profile, title: 'Dana Ruiz - Office Manager - Buyer Offices | LinkedIn', text: null, page_age: null }]
    },
    ask: async () => ({ action: 'finish', record: ++turns === 1 ? event : {
      ...event, evidence_url: team, signal: slogan, evidence_quote: slogan, signal_date: null,
      person: 'Dana Ruiz', title: 'Office Manager', person_source_url: team, status: 'not_publicly_found',
    } }),
    publish: item => { published.push(item) },
  })
  assert.deepEqual([turns, searches], [2, 1])
  assert.deepEqual(published, [lead])
  assert.deepEqual([lead.person, lead.title, lead.person_source_url, lead.linkedin_url], ['Dana Ruiz', 'Office Manager', team, profile])
  assert.deepEqual([lead.evidence_url, lead.signal, lead.evidence_quote, lead.date, lead.date_on_page],
    [news, opening, opening, day(2), true])
})

test('#2250 company boilerplate and staff titles cannot crowd the dated event off the proof page', async () => {
  const text = 'Buyer Offices is a top-rated AI search monitoring platform. ' +
    'Company information. '.repeat(58) + 'Director of Operations. ' + 'Other public information. '.repeat(87) + opening + ' Additional services.'.repeat(50)
  const prompts: string[] = []
  await researchBuyer(seed, { location: '', offer: null, roles: [] }, {
    initialEvidence: [{ url: news, title: company, text, page_age: null }],
    read: async () => null, search: async () => [], mx: async () => false,
    ask: async prompt => { prompts.push(prompt); return null }, publish: async () => {},
  })
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].includes(opening))
  assert.ok(Buffer.byteLength(prompts[0]) <= 31000)
})

test('#2250 a job discovered after a generic company page stays available when contact research continues', async () => {
  const role = 'Account operations coordinator'
  const target = 'Buyer Offices is looking for an ' + role + '.'
  const jobs = 'https://buyer.example/careers'
  const careerText = 'Information about our teams. '.repeat(160) + target + ' Additional services.'.repeat(50)
  const prompts: string[] = []
  await researchBuyer(seed, { location: '', offer: null, roles: [] }, {
    vacancyPatterns: [/account operations coordinator/i],
    initialEvidence: [{ url: news, title: company, text: general, page_age: null }],
    read: async url => url === jobs ? { url, title: company, text: careerText, page_age: null } : null,
    search: async () => [], mx: async () => false,
    ask: async prompt => {
      prompts.push(prompt)
      if (prompts.length === 1) return { action: 'read', url: jobs }
      if (prompts.length === 2) return { action: 'search', queries: ['Buyer Offices leadership'] }
      return null
    }, publish: async () => {},
  })
  assert.equal(prompts.length, 3)
  assert.ok(prompts[1].includes(target))
  assert.ok(prompts[2].includes(target))
  assert.match(prompts[2], /exact job title/)
  assert.ok(prompts.every(p => Buffer.byteLength(p) <= 31000))
})

test('#2251 overlapping source windows leave room for a later founder without copying a heading twice', async () => {
  const heading = 'Service manager for Europe.'
  const founder = 'Buyer Offices founder Dana Ruiz manages procurement.'
  const text = 'About the company. '.repeat(34) + heading + ' About the product.'.repeat(120) + founder + ' Other details.'.repeat(50)
  const prompts: string[] = []
  await researchBuyer(seed, { location: '', offer: null, roles: [] }, {
    initialEvidence: [{ url: news, title: company, text, page_age: null }],
    read: async () => null, search: async () => [], mx: async () => false,
    ask: async prompt => { prompts.push(prompt); return null }, publish: async () => {},
  })
  const [source] = JSON.parse(prompts[0].split('SOURCES READ OR OBSERVED: ')[1].split('\n')[0])
  assert.equal(source.text.split(heading).length - 1, 1)
  assert.ok(source.text.includes(founder))
  assert.ok(Buffer.byteLength(source.text) <= 1600)
  for (const part of source.text.split('\n[separate source excerpt]\n')) assert.ok(text.includes(part))
})
