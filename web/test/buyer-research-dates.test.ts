import assert from 'node:assert/strict'
import test from 'node:test'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'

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
