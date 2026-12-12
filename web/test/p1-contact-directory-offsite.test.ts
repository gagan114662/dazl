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
  for (const kept of ['Milton, Ontario (Town of Milton)', 'Smith, Jones & Partners', 'Jane Weatherhead & Associates (RE/MAX Aboutowne Realty Corp., Brokerage)', 'Dana Ruiz, Inc.']) assert.equal(organisationName(kept), kept)
})
