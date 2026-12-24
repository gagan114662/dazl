// #2606: a live dental search named 32 people and showed none of their own work addresses. 20 of the 32 were printed with a title
// before their name ("Dr. <first> <last>"), and over two weeks no lead whose person had such a title showed an own address, against
// about one in five of the others. The one dentist whose own site printed her address wrote it in a signed update on that site: "If you
// have any questions or concerns, do not hesitate to email me at <first name>@<its domain>." Research, the team read and the lead card
// read "Dr." as her first name, so her first-name address did not carry her name and was refused. An address is read against the name
// without the title before it, as a draft greets the person. Made-up clinic, people and domain; the pages follow the real ones' wording.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { discoverContact, discoverEmailLabel, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { verifyContact } from '../lib/discover/enrich.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { seenPage } from '../lib/search/hermes-search.ts'

const domain = 'northgate-dental.example', origin = `https://${domain}`
const home = `${origin}/`, team = `${origin}/meet-the-team/`, update = `${origin}/covid-19-update/`
const quote = 'Northgate Dental is a family and cosmetic dental office in Northgate.'
const homeHtml = `<title>Northgate Dental</title><h1>Northgate Dental</h1><p>${quote}</p><p>Meet Dr. Amira Haddad</p><a href="/meet-the-team/">Our team</a>`
const teamHtml = (extra = '') => `<title>Meet the team | Northgate Dental</title><h1>Meet the team</h1>` +
  `<h2>Dr. Amira Haddad</h2><p>Dentist</p><p>Dr. Haddad opened Northgate Dental in 2009 and has cared for its families since.</p>` +
  `<h2>Lena Park</h2><p>Dental Hygienist</p>${extra}`
const updateHtml = (email: string) => `<title>COVID-19 Update | Northgate Dental</title><h1>COVID-19 Update</h1>` +
  `<p>As we re-open our office and begin scheduling appointments, you will receive an email with more information regarding your appointment.</p>` +
  `<h2>COVID-19 Update: More Info to Come</h2><p>As more information is received, I will be posting further updates. If you have any questions ` +
  `or concerns, do not hesitate to email me at ${email}. Your safety and comfort is my main concern.</p>`
const page = (url: string, html: string) => seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
const pages = (email: string, extra = '') => new Map([[home, page(home, homeHtml)], [team, page(team, teamHtml(extra))], [update, page(update, updateHtml(email))]])
const lead = { company: 'Northgate Dental', domain, person: null } as never
const proposed = (email: string | null, person = 'Dr. Amira Haddad') =>
  ({ domain, person, title: 'Dentist', person_source_url: team, email, email_source_url: email ? update : null, linkedin_url: null })
const card = (r: Pick<CheckedLead, 'person' | 'title' | 'person_source_url' | 'domain' | 'email' | 'email_source_url'>) => discoverContact({
  source_kind: 'discover', name: r.person, company_domain: r.domain, enrichments: [
    { connector: 'discover', kind: 'person', value: `${r.person}, ${r.title}`, source_url: r.person_source_url },
    ...(r.email ? [{ connector: 'discover', kind: 'email', value: r.email, source_url: r.email_source_url, label: discoverEmailLabel(r.email, r.person, r.title) }] : []),
  ] })

test('#2606 a person printed as "Dr. <first> <last>" keeps the own address their company printed for them', () => {
  for (const local of ['amira', 'amira.haddad', 'ahaddad', 'haddad.amira', 'dr.haddad']) {
    const email = `${local}@${domain}`
    const checked = verifyContact(lead, proposed(email), pages(email))
    assert.deepEqual([checked.person, checked.title, checked.email, checked.email_source_url], ['Dr. Amira Haddad', 'Dentist', email, update], local)
    assert.equal(discoverEmailLabel(email, 'Dr. Amira Haddad', 'Dentist'), PAGE_PROVEN_EMAIL_LABEL, `${local}: stored as the address that carries her name`)
    assert.equal(card(checked)?.email?.address, email, `${local}: the card shows it as her own work email`)
  }
})

test('#2606 a title before the name lends nobody else\'s address', () => {
  const refused = (what: string, email: string, seen = pages(email), candidate = proposed(email)) =>
    assert.equal(verifyContact(lead, candidate, seen).email, null, what)
  refused('a colleague the site names has the same first name', `amira@${domain}`, pages(`amira@${domain}`, '<h2>Dr. Amira Chen</h2><p>Associate Dentist</p>'))
  refused('the hygienist\'s own address', `lena.park@${domain}`)
  refused('a shared desk', `info@${domain}`)
  refused('a consumer mailbox', 'amira.haddad@gmail.com')
})

const seed: CheckedLead = { company: 'Northgate Dental', domain, person: null, title: null, person_source_url: null, linkedin_url: null, email: null,
  email_source_url: null, signal: quote, signal_date: null, why: quote, evidence_url: home, evidence_quote: quote, proof: 'confirmed',
  proof_read_by: 'dazl', signal_seen: true, quote_on_page: true, claim_lacks: [], date_on_page: false, page_age: null, date: null,
  date_source: null, confidence: 'medium' }
// Research opens the team page and the update, then finishes with its record.
const research = (email: string, record: Record<string, unknown>, site = pages(email)) => {
  const steps: unknown[] = [{ action: 'read', url: team }, { action: 'read', url: update }]
  return researchBuyer(seed, { location: 'Northgate', offer: 'Patient recall software', roles: ['Dentist', 'Owner'] }, {
    search: async () => [], read: async url => site.get(url) ?? null, mx: async () => true, publish: () => {},
    ask: async () => steps.shift() ?? { action: 'finish', record: { company: 'Northgate Dental', domain, person: 'Dr. Amira Haddad', title: 'Dentist',
      person_source_url: team, evidence_url: home, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete', ...record } },
  })
}

test('#2606 research keeps the dentist\'s own address from her signed update, proposed or read from the pages', async () => {
  const email = `amira@${domain}`
  for (const [what, record] of [['proposed by research', { email, email_source_url: update }], ['not proposed', { email: null, email_source_url: null }]] as const) {
    const r = await research(email, record)
    assert.deepEqual([r.person, r.title, r.email, r.email_source_url], ['Dr. Amira Haddad', 'Dentist', email, update], what)
    assert.equal(card(r)?.email?.address, email, `${what}: the card shows her own work email`)
  }
  const shared = await research(`amira@${domain}`, { email: null, email_source_url: null }, pages(`amira@${domain}`, '<h2>Dr. Amira Chen</h2><p>Associate Dentist</p>'))
  assert.deepEqual([shared.person, shared.email], ['Dr. Amira Haddad', null], 'two Amiras on the site: neither gets amira@')
})
