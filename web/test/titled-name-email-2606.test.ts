// #2606: a person printed with a title before their name ("Dr. <first> <last>") had the title read as their first name, so their own
// first-name or first.last address carried no name and research and the lead card refused it. A real clinic's article ends with its
// author's byline and address: "Contributed by: Dr. <first> <last>, Founder and <role>, <clinic>, <city>. <first name>@<its domain>
// www.<its domain>". Made-up clinic, people and domain; the pages follow the real ones' wording.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { discoverContact, discoverEmailLabel, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { verifyContact } from '../lib/discover/enrich.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { seenPage } from '../lib/search/hermes-search.ts'

const domain = 'northgate-dental.example', origin = `https://${domain}`
const home = `${origin}/`, team = `${origin}/meet-the-team/`, article = `${origin}/why-treatment-planning-matters/`, contact = `${origin}/contact/`
const quote = 'Northgate Dental is a family and cosmetic dental office in Northgate.'
const homeHtml = `<title>Northgate Dental</title><h1>Northgate Dental</h1><p>${quote}</p><p>Meet Dr. Amira Haddad</p><a href="/meet-the-team/">Our team</a>`
const teamHtml = (extra = '') => `<title>Meet the team | Northgate Dental</title><h1>Meet the team</h1>` +
  `<h2>Dr. Amira Haddad</h2><p>Dentist</p><p>Dr. Haddad opened Northgate Dental in 2009 and has cared for its families since.</p>` +
  `<h2>Lena Park</h2><p>Dental Hygienist</p>${extra}`
const articleHtml = (email: string) => `<title>Why treatment planning matters | Northgate Dental</title><h1>Why treatment planning matters</h1>` +
  `<p>Before you start any treatment, make sure you have a clear understanding of the treatment and why it is necessary.</p>` +
  `<p>When you are the co-designer of your own smile, you cannot just stop smiling.</p>` +
  `<p>Contributed by: Dr. Amira Haddad, Founder and Principal Dentist, Northgate Dental, Northgate. ${email} www.${domain}</p>`
const contactHtml = (email: string) => `<title>Contact | Northgate Dental</title><h1>Contact us</h1><p>Northgate Dental, 1 Main Street, Northgate.</p>` +
  `<p>Questions about your treatment? Email ${email}</p>`
const page = (url: string, html: string) => seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
// The address printed beside their name in the article's byline, or apart from it on the contact page.
const pages = (email: string, where: 'byline' | 'contact', extra = '') => new Map([[home, page(home, homeHtml)], [team, page(team, teamHtml(extra))],
  where === 'byline' ? [article, page(article, articleHtml(email))] : [contact, page(contact, contactHtml(email))]])
const lead = { company: 'Northgate Dental', domain, person: null } as never
const proposed = (email: string, where: 'byline' | 'contact') =>
  ({ domain, person: 'Dr. Amira Haddad', title: 'Dentist', person_source_url: team, email, email_source_url: where === 'byline' ? article : contact, linkedin_url: null })
const card = (r: Pick<CheckedLead, 'person' | 'title' | 'person_source_url' | 'domain' | 'email' | 'email_source_url'>) => discoverContact({
  source_kind: 'discover', name: r.person, company_domain: r.domain, enrichments: [
    { connector: 'discover', kind: 'person', value: `${r.person}, ${r.title}`, source_url: r.person_source_url },
    ...(r.email ? [{ connector: 'discover', kind: 'email', value: r.email, source_url: r.email_source_url, label: discoverEmailLabel(r.email, r.person, r.title) }] : []),
  ] })

test('#2606 a person printed as "Dr. <first> <last>" keeps the own address their company printed for them', () => {
  for (const where of ['byline', 'contact'] as const) for (const local of ['amira', 'amira.haddad', 'ahaddad', 'haddad.amira', 'dr.haddad']) {
    const email = `${local}@${domain}`, what = `${local} on the ${where === 'byline' ? 'article\'s byline' : 'contact page'}`
    const checked = verifyContact(lead, proposed(email, where), pages(email, where))
    assert.deepEqual([checked.person, checked.title, checked.email, checked.email_source_url], ['Dr. Amira Haddad', 'Dentist', email, where === 'byline' ? article : contact], what)
    assert.equal(discoverEmailLabel(email, 'Dr. Amira Haddad', 'Dentist'), PAGE_PROVEN_EMAIL_LABEL, `${what}: stored as the address that carries their name`)
    assert.equal(card(checked)?.email?.address, email, `${what}: the card shows it as their own work email`)
  }
})

test('#2606 a colleague with the same first name keeps a first-name address printed apart from the name from both', () => {
  const email = `amira@${domain}`
  const checked = verifyContact(lead, proposed(email, 'contact'), pages(email, 'contact', '<h2>Dr. Amira Chen</h2><p>Associate Dentist</p>'))
  assert.equal(checked.email, null)
})

const seed: CheckedLead = { company: 'Northgate Dental', domain, person: null, title: null, person_source_url: null, linkedin_url: null, email: null,
  email_source_url: null, signal: quote, signal_date: null, why: quote, evidence_url: home, evidence_quote: quote, proof: 'confirmed',
  proof_read_by: 'dazl', signal_seen: true, quote_on_page: true, claim_lacks: [], date_on_page: false, page_age: null, date: null,
  date_source: null, confidence: 'medium' }
// Research opens the team page and the page that prints the address, then finishes with its record.
const research = (record: Record<string, unknown>, site: Map<string, ReturnType<typeof page>>) => {
  const steps: unknown[] = [{ action: 'read', url: team }, ...[article, contact].filter(u => site.has(u)).map(url => ({ action: 'read', url }))]
  return researchBuyer(seed, { location: 'Northgate', offer: 'Patient recall software', roles: ['Dentist', 'Owner'] }, {
    search: async () => [], read: async url => site.get(url) ?? null, mx: async () => true, publish: () => {},
    ask: async () => steps.shift() ?? { action: 'finish', record: { company: 'Northgate Dental', domain, person: 'Dr. Amira Haddad', title: 'Dentist',
      person_source_url: team, evidence_url: home, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete', ...record } },
  })
}

// Research finds an address it did not propose only apart from the name (a contact page); one beside the name it must propose, as for
// any name.
test('#2606 research keeps the dentist\'s own address, proposed or read from the contact page, and the card shows it', async () => {
  const email = `amira@${domain}`
  for (const [where, what, record] of [['byline', 'proposed by research', { email, email_source_url: article }], ['contact', 'proposed by research', { email, email_source_url: contact }],
    ['contact', 'not proposed', { email: null, email_source_url: null }]] as const) {
    const r = await research(record, pages(email, where))
    assert.deepEqual([r.person, r.title, r.email, r.email_source_url], ['Dr. Amira Haddad', 'Dentist', email, where === 'byline' ? article : contact], `${where}, ${what}`)
    assert.equal(card(r)?.email?.address, email, `${where}, ${what}: the card shows their own work email`)
  }
  const shared = await research({ email: null, email_source_url: null }, pages(email, 'contact', '<h2>Dr. Amira Chen</h2><p>Associate Dentist</p>'))
  assert.deepEqual([shared.person, shared.email], ['Dr. Amira Haddad', null], 'two Amiras on the site: neither gets amira@')
})
