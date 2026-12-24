import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { verifyContact } from '../lib/discover/enrich.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { organisationName, sameOrganisation } from '../lib/search/buyer-candidate-filter.ts'

const page = (url: string, text: string) => [url, { url, title: 'page', page_age: null, text }] as const
const school = 'Lakeside Catholic Secondary School', dir = 'https://secondary.board.example/lakeside/contact-us/'
const directory = 'Lakeside Catholic Secondary School Main Office lakeside.school@board.example \n Dana Ruiz Principal RuizD@board.example \n Jordan Carroll Vice-Principal CarrollJ@board.example \n Sam Okafor Vice-Principal OkaforS@board.example'
const contact = (person: string, title: string, email: string, domain: string, text = directory) =>
  verifyContact({ company: school, domain: null, person: null, evidence_url: dir } as never, { domain, person, title, person_source_url: dir, email, email_source_url: dir, linkedin_url: null } as never, new Map([page(dir, text)]) as never)

test('a staff directory: the address right after the name that carries the surname is that person\'s', () => {
  assert.equal(contact('Dana Ruiz', 'Principal', 'RuizD@board.example', 'secondary.board.example').email, 'ruizd@board.example')
  assert.equal(contact('Jordan Carroll', 'Vice-Principal', 'CarrollJ@board.example', 'secondary.board.example').email, 'carrollj@board.example')
})

test('a neighbour\'s address, the office inbox, or an address that does not carry the name is never theirs', () => {
  assert.equal(contact('Dana Ruiz', 'Principal', 'CarrollJ@board.example', 'secondary.board.example').email ?? null, null)
  assert.equal(contact('Jordan Carroll', 'Vice-Principal', 'RuizD@board.example', 'secondary.board.example').email ?? null, null)
  assert.equal(contact('Dana Ruiz', 'Principal', 'lakeside.school@board.example', 'secondary.board.example').email ?? null, null)
  const desk = directory.replace('RuizD@board.example', 'frontdesk7@board.example')
  assert.equal(contact('Dana Ruiz', 'Principal', 'frontdesk7@board.example', 'secondary.board.example', desk).email ?? null, null)
})

test('the parent website named for a page read on a part of it establishes that part, not the parent', () => {
  const got = contact('Dana Ruiz', 'Principal', 'RuizD@board.example', 'board.example')
  assert.equal(got.domain, 'secondary.board.example'); assert.equal(got.email, 'ruizd@board.example')
  // a page that does not name the company establishes nothing
  assert.equal(contact('Dana Ruiz', 'Principal', 'RuizD@board.example', 'board.example', directory.replaceAll('Lakeside Catholic Secondary School', 'Staff list')).domain ?? null, null)
})

const club = 'Harbour Rangers Hockey Club', press = 'https://press.example/harbour-partnership', site = 'https://harbourrangers.example/'
const release = 'Sportwear Co partners with the club. Media Contacts: Robin Hill, VP Marketing. Harbour Rangers Hockey Club. rhill@harbourrangers.example. Jane Poe, Sportwear Co. jane@sportwear.example'
const quote = 'Harbour Rangers Hockey Club is a minor hockey association in Oakville.'
const seed = { company: club, domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: press, proof: 'listed', confidence: 'medium' } as CheckedLead
const record = { company: club, domain: null, person: 'Robin Hill', title: 'VP Marketing', person_source_url: press, email: 'rhill@harbourrangers.example', email_source_url: press, evidence_url: press, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }
const research = (front: string | null, ask: () => Promise<unknown> = async () => ({ action: 'finish', record })) => { const opened: string[] = []; return researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['VP Marketing'] }, {
  search: async () => [], mx: async () => true, publish: () => {}, ask,
  read: async u => { opened.push(u); return u === press ? { url: press, title: 'Partnership', page_age: null, text: release + ' ' + quote } : u === site && front ? { url: site, title: club, page_age: null, text: front } : null },
}).then(lead => ({ lead, opened })) }

test('an address at the company\'s own domain printed beside the name on another site is kept once that website is read and names the company', async () => {
  const { lead, opened } = await research(quote)
  assert.ok(opened.includes(site), 'the address\'s website front page is read once')
  assert.equal(lead.person, 'Robin Hill'); assert.equal(lead.email, 'rhill@harbourrangers.example')
})

test('the same address is refused when its website cannot be read or does not name the company; a colleague\'s address is never taken', async () => {
  assert.equal((await research(null)).lead.email ?? null, null)
  assert.equal((await research('Welcome to our website.')).lead.email ?? null, null)
  const seen = new Map([page(press, release), page(site, quote)])
  const other = verifyContact({ company: club, domain: null, person: null, evidence_url: press } as never, { domain: 'harbourrangers.example', person: 'Jane Poe', title: 'Sportwear Co', person_source_url: press, email: 'rhill@harbourrangers.example', email_source_url: press, linkedin_url: null } as never, seen as never)
  assert.equal(other.email ?? null, null)
})

test('one unreadable model reply is asked again; a second ends that company only, and other errors still stop the search', async () => {
  let n = 0
  const once = await research(quote, async () => { if (n++ === 0) throw new Error('model_response_invalid'); return { action: 'finish', record } })
  assert.equal(once.lead.email, 'rhill@harbourrangers.example')
  const twice = await research(quote, async () => { throw new Error('model_response_invalid') })
  assert.equal(twice.lead.company, club); assert.equal(twice.lead.contact_research?.reason, 'research_response_unreadable')
  await assert.rejects(research(quote, async () => { throw new Error('spend_refused:scan_spend_cap') }), /spend_refused/)
})

test('an organisation filed under one of its people is that organisation, once', () => {
  assert.equal(organisationName('Nadia Maharaj, Royal LePage Real Estate Services Ltd., Brokerage'), 'Royal LePage Real Estate Services Ltd., Brokerage')
  assert.ok(sameOrganisation('Nadia Maharaj, Royal LePage Real Estate Services Ltd., Brokerage', 'Royal LePage Real Estate Services Ltd., Brokerage'))
  for (const filed of ['Nadia Maharaj – Royal LePage Real Estate Services Ltd., Brokerage', 'Nadia Maharaj - Royal LePage Real Estate Services Ltd., Brokerage', 'Nadia Maharaj | Royal LePage Real Estate Services Ltd., Brokerage'])
    assert.ok(sameOrganisation(filed, 'Royal LePage Real Estate Services Ltd., Brokerage'), filed)
  for (const kept of ['Goodale Miller Team - Century 21 Miller Real Estate', 'Coca-Cola Canada', 'Brokerage - Oakville', 'Milton, Ontario (Town of Milton)', 'Smith, Jones & Partners', 'Jane Weatherhead & Associates (RE/MAX Aboutowne Realty Corp., Brokerage)', 'Dana Ruiz, Inc.']) assert.equal(organisationName(kept), kept)
})

test('a company kept on its first proof still gets the LinkedIn search for its named person', async () => {
  const home = 'https://buyer.example/team', said = 'Buyer Offices operates an Oakville office for forty staff.'
  const body = 'Buyer Offices. Dana Ruiz, Office Manager. ' + said
  const first = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: said, why: said, evidence_url: home, proof: 'listed', confidence: 'medium' } as CheckedLead
  const weak = { company: 'Buyer Offices', domain: 'buyer.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: home, email: null, email_source_url: null, evidence_url: home, evidence_quote: 'A sentence the page does not print.', signal: 'A sentence the page does not print.', why: said, competitive_relation: 'end_buyer', status: 'complete' }
  const profile = { url: 'https://www.linkedin.com/in/dana-ruiz', title: 'Dana Ruiz - Office Manager - Buyer Offices | LinkedIn', text: null, page_age: null }
  const run = (results: unknown[]) => { const asked: string[][] = []; return researchBuyer(first, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async q => { asked.push(q); return results as never }, mx: async () => true, publish: () => {}, withdraw: () => {}, ask: async () => ({ action: 'finish', record: weak }),
    read: async u => u === home ? { url: home, title: 'Buyer Offices team', page_age: null, text: body } : null,
  }).then(lead => ({ lead, asked })) }
  const found = await run([profile])
  assert.ok(found.asked.some(q => q.some(s => /linkedin/i.test(s) && s.includes('Dana Ruiz'))), 'the profile search ran')
  assert.equal(found.lead.proof, 'confirmed'); assert.equal(found.lead.person, 'Dana Ruiz'); assert.equal(found.lead.linkedin_url, profile.url)
  assert.equal(found.lead.contact_research?.reason, 'linkedin_only_no_verified_work_email')
  // a profile at another employer is not hers at this company
  const wrong = await run([{ ...profile, title: 'Dana Ruiz - Office Manager - Other Company | LinkedIn' }])
  assert.equal(wrong.lead.linkedin_url ?? null, null)
})

test('a company proven on a directory gets its own website\'s people pages read once, and the person they print', async () => {
  const listing = 'https://venues.example/harbour-hall', front = 'https://harbourhall.example/', team = 'https://harbourhall.example/our-team', said = 'Harbour Hall hosts corporate events in Oakville.'
  const first = { company: 'Harbour Hall', domain: null, person: null, title: null, email: null, signal: said, why: said, evidence_url: listing, proof: 'listed', confidence: 'medium' } as CheckedLead
  const base = { company: 'Harbour Hall', domain: 'harbourhall.example', evidence_url: listing, evidence_quote: said, signal: said, why: said, competitive_relation: 'end_buyer' }
  const nobody = { ...base, person: null, title: null, person_source_url: null, email: null, email_source_url: null, status: 'not_publicly_found' }
  const named = { ...base, person: 'Robin Vale', title: 'Events Manager', person_source_url: team, email: 'robin.vale@harbourhall.example', email_source_url: team, status: 'complete' }
  const run = (teamText: string | null) => { const opened: string[] = []; let asks = 0; return researchBuyer(first, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Events Manager'] }, {
    search: async () => [{ url: front, title: 'Harbour Hall', text: null, page_age: null }] as never, mx: async () => true, publish: () => {}, withdraw: () => {},
    ask: async p => { asks++; return { action: 'finish', record: teamText && p.includes(team) ? named : nobody } },
    read: async u => { opened.push(u); return u === listing ? { url: listing, title: 'Harbour Hall - venues', page_age: null, text: 'Harbour Hall. ' + said } : u === front ? { url: front, title: 'Harbour Hall', page_age: null, text: 'Welcome to Harbour Hall. ' + said, navigation_links: [team, 'https://harbourhall.example/menu', 'https://elsewhere.example/team'] } : u === team && teamText ? { url: team, title: 'Our team', page_age: null, text: teamText } : null },
  }).then(lead => ({ lead, opened, asks })) }
  const found = await run('Harbour Hall team. Robin Vale, Events Manager. robin.vale@harbourhall.example')
  assert.deepEqual(found.opened.filter(u => u !== listing), [front, team], 'the front page and its own team page only, once each')
  assert.equal(found.lead.person, 'Robin Vale'); assert.equal(found.lead.email, 'robin.vale@harbourhall.example')
  // nothing readable there: the lead stands as it was, with no extra turn
  const none = await run(null)
  assert.equal(none.lead.person ?? null, null); assert.equal(none.asks, 1)
})

import { pickSeenProfile } from '../lib/discover/enrich.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const results = (rows: [string, string][]) => new Map(rows.map(([url, title]) => [url, { url, title, search_title: title, page_age: null, text: null }])) as never
test('letters after a name on a profile are not part of the name', () => {
  const a = 'https://ca.linkedin.com/in/robin-vale-b-ed-953895108', b = 'https://ca.linkedin.com/in/robinvaleceo'
  assert.equal(pickSeenProfile('Robin Vale', 'The Harbour Nation', results([[a, 'Robin Vale B.ED - The Harbour Nation® | LinkedIn']])), a)
  assert.equal(pickSeenProfile('Robin Vale', 'The Harbour Nation', results([[a, 'Robin Vale B.ED - The Harbour Nation® | LinkedIn'], [b, 'Robin Vale B.Ed. - The Harbour Nation® | LinkedIn']])), null, 'two profiles that both fit are still left for a person to settle')
  assert.equal(pickSeenProfile('Amadou Ba', 'Harbour Labs', results([['https://ca.linkedin.com/in/amadou-ba', 'Amadou Ba - Harbour Labs | LinkedIn']])), 'https://ca.linkedin.com/in/amadou-ba', 'a short surname is not a designation')
  assert.equal(pickSeenProfile('Robin Vale', 'Harbour Labs', results([['https://ca.linkedin.com/in/robin-vale-mba', 'Robin Vale MBA - Harbour Labs | LinkedIn']])), 'https://ca.linkedin.com/in/robin-vale-mba')
})
test('a profile at another employer, or two different people who both fit, is still nobody\'s', () => {
  assert.equal(pickSeenProfile('Nicky Saini', 'Royal LePage Realty Plus Oakville', results([['https://ca.linkedin.com/in/nicky-saini', 'Nicky Saini - Pontis Realty Inc., Brokerage | LinkedIn']])), null)
  assert.equal(pickSeenProfile('Dana Ruiz', 'Northwind Dental', results([['https://ca.linkedin.com/in/dana-ruiz', 'Dana Ruiz - Northwind Dental | LinkedIn'], ['https://ca.linkedin.com/in/dana-m-ruiz', 'Dana Maria Ruiz - Northwind Dental | LinkedIn']])), null)
  assert.equal(pickSeenProfile('Robin Vale', 'Harbour Labs', results([['https://ca.linkedin.com/in/robin-vale-smith', 'Robin Vale Smith - Harbour Labs | LinkedIn']])), null, 'a longer surname is another person')
})

test('a team or unit of the same brokerage is that brokerage; another office of the brand under its own name is a separate buyer', () => {
  const place = 'Oakville, Ontario, Canada'
  assert.ok(sameOrganisation('Royal LePage Real Estate Services Ltd., Brokerage', 'Royal LePage Real Estate Services Success Team, Brokerage', place))
  assert.ok(sameOrganisation('Royal LePage Real Estate Services Ltd., Brokerage', 'Royal LePage Real Estate Services Ltd., Brokerage - Oakville', place))
  assert.equal(sameOrganisation('Royal LePage Real Estate Services Ltd., Brokerage', 'Royal LePage Realty Plus Oakville, Brokerage', place), false)
  assert.equal(sameOrganisation('RE/MAX Aboutowne Realty Corp., Brokerage', 'RE/MAX Escarpment Realty Inc., Brokerage', place), false)
  assert.equal(sameOrganisation('Oakville Soccer Club', 'Oakville Hockey Club', place), false)
  assert.equal(sameOrganisation('Harbour Inc.', 'Harbour Ltd. Catering Supplies', place), false, 'one word in common is not a name')
})
