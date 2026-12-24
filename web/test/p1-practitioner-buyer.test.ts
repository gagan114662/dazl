import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifyContact, profileRole } from '../lib/discover/enrich.ts'
import { discoverState } from '../lib/discover/card.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// Owner decision 2026-12-13: at a small practice or firm the practitioner who owns it (owner, partner, principal, or the person
// the business is named after) is the buyer, and is ready to contact once there is a work email or a LinkedIn profile.
const page = { url: 'https://fixturepractice.example/our-team', title: 'Our team | Fixture Practice', text: 'Fixture Practice has cared for families since 2004.\n\nMeet the team\n\nJordan Fixture, Principal Practitioner. Jordan founded Fixture Practice in 2004.\n\nSam Helper, Receptionist.' }
const lead = { company: 'Fixture Practice', person: null, title: null, domain: null, evidence_url: page.url } as unknown as Parameters<typeof verifyContact>[0]
const proposed = (title: string) => ({ domain: 'fixturepractice.example', person: 'Jordan Fixture', title, person_source_url: page.url, email: null, email_source_url: null, linkedin_url: null }) as unknown as Parameters<typeof verifyContact>[1]

test('a practitioner named with their own title on the practice\'s own page is a verified person', () => {
  const got = verifyContact(lead, proposed('Principal Practitioner'), new Map([[page.url, page]]) as never)
  assert.equal(got.person, 'Jordan Fixture'); assert.equal(got.title, 'Principal Practitioner'); assert.equal(got.domain, 'fixturepractice.example')
})

test('a title the page does not print beside the name is still refused', () => {
  const got = verifyContact(lead, proposed('Owner'), new Map([[page.url, page]]) as never)
  assert.equal(got.person, null)
})

test('such a person with a LinkedIn profile is ready to contact; without a route they are not', () => {
  // #2198 (owner decision): Ready needs a dated reason, so a fixture meant to be ready carries a recent page date
  const base = { event_date: new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10), id: 'a'.repeat(24), source_kind: 'discover', name: 'Jordan Fixture', company: 'Fixture Practice', company_domain: 'fixturepractice.example', signal: 'Fixture Practice has cared for families since 2004.', source_url: page.url, fit: 4, quarantined_at: null, review_reason: null }
  const person = { connector: 'discover', kind: 'person', value: 'Jordan Fixture, Principal Practitioner', label: 'named on a public page', source_url: page.url }
  const profile = { connector: 'discover', kind: 'linkedin', value: 'https://www.linkedin.com/in/jordan-fixture', label: 'linked from a public page', source_url: 'https://www.linkedin.com/in/jordan-fixture' }
  assert.equal(discoverState({ ...base, enrichments: [person, profile] } as never), 'ready_linkedin')
  assert.equal(discoverState({ ...base, enrichments: [person] } as never), 'no_contact')
})

test('the research brief states the rule for any business, naming no profession, town or country', () => {
  const src = readFileSync(new URL('../lib/search/buyer-research-agent.ts', import.meta.url), 'utf8')
  const rule = /At a small practice, firm or owner-run business[^`]*?Do not finish without a person when a page you read names one of these\./.exec(src)?.[0] ?? ''
  assert.ok(rule.length > 100, 'the rule is in the brief')
  assert.match(rule, /owner, founder, partner or principal, or whose own name is the name of the business/)
  assert.match(rule, /an employed practitioner who is none of these is not the decision-maker/)
  assert.doesNotMatch(rule, /dentist|dental|doctor|physician|accountant|\bcpa\b|lawyer|veterinar/i)
})

// A person named with a title on a page ABOUT the company (a directory profile, a member page) is the company's person, though
// the company's name is not printed beside the name again. A page about something else still needs the name beside them.
test('a page on another website whose title opens with the company is a page about that company', () => {
  const filler = 'Members of the chamber enjoy many benefits throughout the year. '.repeat(8)
  const profile = { url: 'https://chamber.example/members/fixture-practice', title: 'Fixture Practice | Fixtureville Chamber member directory', text: 'Member profile.\n' + filler + '\nKey contact: Jordan Fixture, Managing Partner. Phone 555 0100.' }
  const got = verifyContact(lead, { ...proposed('Managing Partner'), domain: null, person_source_url: profile.url } as never, new Map([[profile.url, profile]]) as never)
  assert.equal(got.person, 'Jordan Fixture'); assert.equal(got.title, 'Managing Partner')
  const list = { ...profile, url: 'https://chamber.example/members', title: 'Member directory | Fixtureville Chamber' }
  assert.equal(verifyContact(lead, { ...proposed('Managing Partner'), domain: null, person_source_url: list.url } as never, new Map([[list.url, list]]) as never).person, null, 'a list of many organisations is not a page about this one')
  const social = { ...profile, url: 'https://www.facebook.com/fixturepractice' }
  assert.equal(verifyContact(lead, { ...proposed('Managing Partner'), domain: null, person_source_url: social.url } as never, new Map([[social.url, social]]) as never).person, null, 'a social page is never such a page')
  const oneWord = { ...profile, url: 'https://chamber.example/members/brightwell', title: 'Brightwell | member directory' }
  assert.equal(verifyContact({ ...lead, company: 'Brightwell' } as never, { ...proposed('Managing Partner'), domain: null, person_source_url: oneWord.url } as never, new Map([[oneWord.url, oneWord]]) as never).person, null, 'a one-word name opening a title proves too little')
})

// A contact we can already reach, whose role no page printed: the role their own LinkedIn result states is read, never guessed.
test('the role is read from the one LinkedIn result that names the person and the company', () => {
  const result = (url: string, search_title: string, search_snippet = '') => [url, { url, title: search_title, search_title, search_snippet }] as const
  const seen = (...rows: ReturnType<typeof result>[]) => new Map(rows) as never
  const one = 'https://www.linkedin.com/in/jordan-fixture'
  assert.deepEqual(profileRole('Jordan Fixture', ['Fixture Practice'], seen(result(one, 'Jordan Fixture - Managing Partner - Fixture Practice | LinkedIn'))), { title: 'Managing Partner', url: one })
  assert.deepEqual(profileRole('Jordan Fixture', ['Fixture Practice'], seen(result(one, 'Jordan Fixture - Owner at Fixture Practice | LinkedIn'))), { title: 'Owner', url: one })
  assert.equal(profileRole('Jordan Fixture', ['Fixture Practice'], seen(result(one, 'Jordan Fixture - Fixture Practice | LinkedIn'))), null, 'no role stated')
  assert.equal(profileRole('Jordan Fixture', ['Fixture Practice'], seen(result(one, 'Jordan Fixture - Owner - Another Firm | LinkedIn'))), null, 'another employer')
  assert.equal(profileRole('Jordan Fixture', ['Fixture Practice'], seen(result(one, 'Jordan Fixture - Owner - Fixture Practice | LinkedIn', 'Former owner of Fixture Practice.'))), null, 'a job that is over')
  assert.equal(profileRole('Jordan Fixture', ['Fixture Practice'], seen(result(one, 'Sam Other - Owner - Fixture Practice | LinkedIn'))), null, 'another person')
  const two = 'https://www.linkedin.com/in/jordan-fixture-2'
  assert.equal(profileRole('Jordan Fixture', ['Fixture Practice'], seen(result(one, 'Jordan Fixture - Owner - Fixture Practice | LinkedIn'), result(two, 'Jordan Fixture - Manager - Fixture Practice | LinkedIn'))), null, 'two profiles: no way to tell which')
  // and the usual check accepts exactly that role from that result
  const got = verifyContact(lead, { ...proposed('Managing Partner'), domain: null, person_source_url: one, linkedin_url: one } as never, seen(result(one, 'Jordan Fixture - Managing Partner - Fixture Practice | LinkedIn')))
  assert.equal(got.person, 'Jordan Fixture'); assert.equal(got.title, 'Managing Partner')
})

// The model words a role its own way; the person's LinkedIn result prints it another way. The printed role is the one kept.
test('a role worded differently from the person\'s own LinkedIn result is replaced by the role that result prints', async () => {
  const { verifyBuyerEvidence } = await import('../lib/search/hermes-verify.ts')
  const site = { url: 'https://fixturepractice.example/', title: 'Fixture Practice', text: 'Fixture Practice has cared for families in Fixtureville since 2004.' }
  const one = 'https://www.linkedin.com/in/jordan-fixture'
  const result = { url: one, title: 'Jordan Fixture - Founder & Principal - Fixture Practice | LinkedIn', search_title: 'Jordan Fixture - Founder & Principal - Fixture Practice | LinkedIn', search_snippet: 'Fixtureville' }
  const first = { company: 'Fixture Practice', domain: null, person: null, title: null, email: null, signal: site.text, why: site.text, evidence_url: site.url, proof: 'listed', confidence: 'medium' }
  const record = (title: string) => ({ domain: 'fixturepractice.example', person: 'Jordan Fixture', title, person_source_url: one, linkedin_url: one, email: null, email_source_url: null, evidence_url: site.url, evidence_quote: site.text, signal: site.text, why: 'x', competitive_relation: 'end_buyer', status: 'complete' })
  const got = await verifyBuyerEvidence(first as never, [site, result] as never, record('Owner'), undefined, { narrowQuote: true })
  assert.equal(got.person, 'Jordan Fixture'); assert.equal(got.title, 'Founder & Principal'); assert.equal(got.linkedin_url, one)
  // a result at another employer still proves nothing
  const other = await verifyBuyerEvidence(first as never, [site, { ...result, title: 'Jordan Fixture - Owner - Another Firm | LinkedIn', search_title: 'Jordan Fixture - Owner - Another Firm | LinkedIn' }] as never, record('Owner'), undefined, { narrowQuote: true })
  assert.equal(other.person ?? null, null)
})

// The person's own profile page on the company's website gives the role further down than the name.
test('on a person\'s own profile page of the company website the role may stand anywhere on the page', () => {
  const bio = 'Jordan Fixture\n' + 'Jordan grew up in Fixtureville and studied nearby before returning home to practise. '.repeat(6) + '\nToday Jordan is the Managing Partner of the firm and leads its work with local families.'
  const pageOf = (url: string, title: string, text = bio) => new Map([[url, { url, title, text }], ['https://fixturepractice.example/', { url: 'https://fixturepractice.example/', title: 'Fixture Practice', text: 'Fixture Practice has cared for families since 2004.' }]]) as never
  const ask = (url: string, title: string, role = 'Managing Partner', text = bio) => verifyContact(lead, { ...proposed(role), person_source_url: url } as never, pageOf(url, title, text))
  assert.equal(ask('https://fixturepractice.example/team/jordan-fixture/', 'Our team').person, 'Jordan Fixture', 'the address carries the name')
  assert.equal(ask('https://fixturepractice.example/people/7', 'Jordan Fixture | Fixture Practice').person, 'Jordan Fixture', 'the page title carries the name')
  assert.equal(ask('https://fixturepractice.example/about', 'About us').person, null, 'a general page still needs the role beside the name')
  assert.equal(ask('https://fixturepractice.example/team/jordan-fixture/', 'Our team', 'Chief Executive').person, null, 'a role the page does not print')
  assert.equal(ask('https://elsewhere.example/team/jordan-fixture/', 'Jordan Fixture').person, null, 'not the company\'s own website')
  assert.equal(ask('https://fixturepractice.example/team/jordan-fixture/', 'Our team', 'Managing Partner', bio.replace('Today Jordan is the Managing Partner', 'Jordan is the former Managing Partner')).person, null, 'a past role')
})

test('the fit question judges the main business whatever page it was found on, naming no kind of business', () => {
  const src = readFileSync(new URL('../lib/search/buyer-research-agent.ts', import.meta.url), 'utf8')
  const rule = /Decide by what the organisation mainly sells to its own customers[^`]*?only as a small part of it, is not\./.exec(src)?.[0] ?? ''
  assert.ok(rule.length > 100)
  assert.match(rule, /a listing of places for hire describes every organisation as a place for hire/)
  assert.doesNotMatch(rule, /restaurant|pub\b|bar\b|caf|bakery|caterer|hotel/i)
})

test('the research brief judges the main business the same way on every page: one that provides the offer\'s kind of thing as part of another business is a buyer', () => {
  const src = readFileSync(new URL('../lib/search/buyer-research-agent.ts', import.meta.url), 'utf8')
  const rule = /Judge every organisation by its MAIN business[^`]*?Apply this to any offer and any industry\./.exec(src)?.[0] ?? ''
  assert.ok(rule.length > 300)
  assert.match(rule, /judge it the same way whatever page it was found on/)
  assert.match(rule, /is an end_buyer, and it stays one when it has its own kitchen, staff or equipment for it/)
  assert.match(rule, /whose main business is making, preparing or serving the kind of thing the offer supplies, and selling that to the public, is same_category or close_substitute/)
  assert.match(src, /an outlet that orders the offer's kind of thing locally for its own guests, events or staff is the buyer, chain or not/)
})

test('what an organisation calls itself decides its main business, in both the fit question and the research brief', () => {
  const src = readFileSync(new URL('../lib/search/buyer-research-agent.ts', import.meta.url), 'utf8')
  assert.equal((src.match(/What an organisation calls itself decides its main business: one that describes itself as a place where the public comes to be served the kind of thing the (?:offer supplies|SELLER offers) is same_category or close_substitute, even when it also offers entertainment, games, activities or rooms for hire\./g) ?? []).length, 2)
})

test('a search carries the seller\'s rival kinds, and the fit question is decided by that list', async () => {
  const { researchBuyer } = await import('../lib/search/buyer-research-agent.ts')
  const url = 'https://venues.example/harbour-lounge'
  const text = 'Harbour Lounge is a licensed lounge and sports bar in Fixtureville with pool tables and private party bookings.'
  const seen: string[] = []
  const run = (rival_kinds?: string[]) => researchBuyer({ company: 'Harbour Lounge', domain: null, person: null, title: null, email: null, signal: text, why: text, evidence_url: url, proof: 'listed', confidence: 'medium' } as never,
    { location: 'Fixtureville', offer: 'Custom cakes for offices and events', roles: ['Office Manager'], ...(rival_kinds ? { rival_kinds } : {}) },
    { search: async () => [], read: async (u: string) => u === url ? { url, title: 'Harbour Lounge | Venues', page_age: null, text } : null, mx: async () => true, publish: () => {},
      fitCheck: async (p: string) => { seen.push(p); return { action: 'finish', record: { competitive_relation: 'same_category', located_in: 'Fixtureville', area: 'in_named_place', primary_business_quote: text } } },
      ask: async () => ({ action: 'finish', record: null }) } as never)
  const refused = await run(['restaurants', 'pubs and lounges', 'caterers'])
  assert.equal(refused.contact_research?.reason, 'competitor_excluded')
  assert.match(seen[0], /competitive_relation is decided by SELLER rival_kinds alone/)
  assert.match(seen[0], /"rival_kinds":\["restaurants","pubs and lounges","caterers"\]/)
  seen.length = 0; await run()
  assert.doesNotMatch(seen[0], /rival_kinds/, 'no list, no list rule')
  const search = readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8')
  assert.match(search, /Return them as rival_types, in this order: FIRST, one entry for every kind of organisation the brief or offer itself says is not a buyer or is not to be approached/)
  assert.match(search, /rival_kinds:plan\.rival_types/)
  assert.doesNotMatch(search + readFileSync(new URL('../lib/search/buyer-research-agent.ts', import.meta.url), 'utf8'), /rival_kinds:\s*\[['"]/, 'no kinds are written into the code')
})
