// Refs #2606. A real clinic's staff page names its office manager with their role, and its contact page (and its schema) prints their own
// first-name address: "You can also contact us by email via <first name>@<its domain>". Research verified the person and their role, then
// refused the address because it is not printed beside their name, although the same address was kept for a person whose role could not be
// verified. A named person's own address that the company prints on any page of its own site is theirs under one rule, whether or not
// their role is verified. Made-up clinic, people and domain; the pages follow the real ones' wording.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { discoverContact, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { verifyContact } from '../lib/discover/enrich.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { seenPage } from '../lib/search/hermes-search.ts'

const domain = 'lakeside-dental.example', origin = `https://${domain}`
const home = `${origin}/`, staff = `${origin}/about/meet-our-dental-staff/`, contact = `${origin}/contact/`
const quote = 'Lakeside Dental is a family dental office in Lakeside, open six days a week.'
const schema = (email: string) => `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Dentist',
  name: 'Lakeside Dental', url: home, telephone: '555-010-0100', email })}</script>`
const staffHtml = (extra = '') => `<title>Meet our dental staff | Lakeside Dental</title><h1>Meet our dental staff</h1>` +
  `<h2>Dr. Sam Patel</h2><p>Dr. Patel founded Lakeside Dental and is its principal dentist.</p>` +
  `<h2>Alex Rivera</h2><p>Our energetic and hard working Office Manager has been an instrumental player with the dental office since its ` +
  `opening twenty years ago. Born and raised in Fairview, Northshire, Alex is devoted to providing all patients with optimal care and attention.</p>${extra}`
const contactHtml = (email: string) => `<title>Contact | Lakeside Dental</title>${schema(email)}<h1>Contact us</h1>` +
  `<p>Lakeside Dental, 1 Main Street, Lakeside. Located inside the Lakeside mall, off Highway 1 and Fairview Road. You can also contact us by email via ${email}</p>`
const homeHtml = `<title>Lakeside Dental</title><p>${quote}</p><a href="/about/meet-our-dental-staff/">Our team</a><a href="/contact/">Contact</a>`
const page = (url: string, html: string) => seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
const pages = (email: string, extra = '') => new Map([[home, page(home, homeHtml)], [staff, page(staff, staffHtml(extra))], [contact, page(contact, contactHtml(email))]])
const lead = { company: 'Lakeside Dental', domain, person: null } as never
const proposed = (email: string | null, title = 'Office Manager') =>
  ({ domain, person: 'Alex Rivera', title, person_source_url: staff, email, email_source_url: email ? contact : null, linkedin_url: null })

test('#2606 a verified person keeps their own address printed on another page of the company\'s own site', () => {
  for (const local of ['alex', 'alex.rivera', 'arivera', 'rivera.alex']) {
    const email = `${local}@${domain}`
    const checked = verifyContact(lead, proposed(email), pages(email))
    assert.deepEqual([checked.person, checked.title, checked.person_source_url], ['Alex Rivera', 'Office Manager', staff], `${local}: the role stays verified`)
    assert.equal(checked.email, email, `${local}: the address the company printed for them is their email`)
    assert.equal(checked.email_source_url, contact, `${local}: cited on the page that prints it`)
  }
})

test('#2606 the address stays refused when it may be someone else\'s, is a desk, or is not on the company\'s own site', () => {
  const refused = (what: string, email: string, seen = pages(email), candidate = proposed(email)) =>
    assert.equal(verifyContact(lead, candidate, seen).email, null, what)
  refused('another person on the site has the same first name', `alex@${domain}`, pages(`alex@${domain}`, '<h2>Alex Chen</h2><p>Alex Chen is our hygienist.</p>'))
  refused('the namesake\'s first name also written in lower case', `alex@${domain}`, pages(`alex@${domain}`, '<h2>Alex Chen</h2><p>Questions about whitening? Just ask alex.</p>'))
  const billing = (email: string, line: string) => new Map([...pages(email), [contact, page(contact, `<title>Contact | Lakeside Dental</title><p>${line}</p>`)]])
  refused('the contact page prints it just after someone else\'s name', `alex@${domain}`, billing(`alex@${domain}`, `Billing questions? Write to Jordan Blake at alex@${domain}`))
  refused('someone else\'s entry on the contact page', `alex.rivera@${domain}`, billing(`alex.rivera@${domain}`, `Jordan Blake, Billing alex.rivera@${domain}`))
  refused('a shared desk', `info@${domain}`)
  refused('a desk word beside the name', `alex.reception@${domain}`)
  refused('another person\'s name', `sam.patel@${domain}`)
  refused('an address at another business', `alex.rivera@other-dental.example`)
  refused('a consumer mailbox', 'alex.rivera@gmail.com')
  const directory = 'https://dentist-directory.example/lakeside-dental'
  const listed = new Map([...pages(`alex@${domain}`), [directory, page(directory, `<title>Lakeside Dental listing</title><p>Lakeside Dental. Email alex@${domain}</p>`)]])
  refused('a first-name address on someone else\'s site, not beside the name', `alex@${domain}`, listed, { ...proposed(`alex@${domain}`), email_source_url: directory })
})

const seed: CheckedLead = { company: 'Lakeside Dental', domain, person: null, title: null, person_source_url: null, linkedin_url: null, email: null,
  email_source_url: null, signal: quote, signal_date: null, why: quote, evidence_url: home, evidence_quote: quote, proof: 'confirmed',
  proof_read_by: 'dazl', signal_seen: true, quote_on_page: true, claim_lacks: [], date_on_page: false, page_age: null, date: null,
  date_source: null, confidence: 'medium' }
// Research opens the staff page and the contact page, as it does on a real site, then finishes with its record.
const research = (email: string, record: Record<string, unknown>, site = pages(email)) => {
  const steps: unknown[] = [{ action: 'read', url: staff }, { action: 'read', url: contact }]
  return researchBuyer(seed, { location: 'Lakeside', offer: 'Patient recall software', roles: ['Office Manager'] }, {
    search: async () => [], read: async url => site.get(url) ?? null, mx: async () => true, publish: () => {},
    ask: async () => steps.shift() ?? { action: 'finish', record: { company: 'Lakeside Dental', domain, person: 'Alex Rivera', title: 'Office Manager',
      person_source_url: staff, evidence_url: home, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete', ...record } },
  })
}
const card = (r: CheckedLead) => discoverContact({ source_kind: 'discover', name: r.person, company_domain: r.domain, enrichments: [
  { connector: 'discover', kind: 'person', value: `${r.person}, ${r.title}`, source_url: r.person_source_url },
  ...(r.email ? [{ connector: 'discover', kind: 'email', value: r.email, source_url: r.email_source_url, label: PAGE_PROVEN_EMAIL_LABEL }] : []),
] })

test('#2606 research keeps the person\'s own address the company printed elsewhere on its site, proposed or not', async () => {
  const email = `alex@${domain}`
  for (const [what, record] of [['proposed by research', { email, email_source_url: contact }], ['not proposed: read from the pages research opened', { email: null, email_source_url: null }]] as const) {
    const r = await research(email, record)
    assert.deepEqual([r.person, r.title, r.email, r.email_source_url], ['Alex Rivera', 'Office Manager', email, contact], what)
    const shown = card(r)
    assert.equal(shown?.email?.address, email, `${what}: the card shows their own work email`)
    assert.equal(shown?.companyInbox, undefined, `${what}: not as a company inbox`)
  }
  const desk = await research(`info@${domain}`, { email: null, email_source_url: null })
  assert.deepEqual([desk.person, desk.email], ['Alex Rivera', null], 'only a desk is printed: no address is given to them')
  const billing = pages(email)
  billing.set(contact, page(contact, `<title>Contact | Lakeside Dental</title><h1>Contact us</h1><p>Billing questions? Write to Jordan Blake at ${email}</p>`))
  const other = await research(email, { email: null, email_source_url: null }, billing)
  assert.deepEqual([other.person, other.title, other.email], ['Alex Rivera', 'Office Manager', null], 'the contact page gives the address to someone else')
})


test('#2606 a surname-first colleague blocks an ambiguous cross-page mailbox', () => {
  const email = `alex@${domain}`
  const seen = pages(email, '<h2>Chen, Alex</h2><p>Our hygienist.</p>')
  assert.equal(verifyContact(lead, proposed(email), seen).email, null)
  const own = pages(email, '<p>Rivera, Alex is our office manager.</p>')
  assert.equal(verifyContact(lead, proposed(email), own).email, email, 'own surname-first rendering is not a colleague')
})


test('#2606 explicit recipient labels survive unrelated lowercase name reuse', () => {
  const email = `alex@${domain}`
  for (const line of [
    `Billing questions? Write to Jordan Blake at ${email}. For help ask jordan.`,
    `Billing questions? Jordan Blake: ${email}. For help ask blake.`,
    `Billing questions? Blake, Jordan at ${email}. For help ask jordan.`,
  ]) {
    const seen = pages(email)
    seen.set(contact, page(contact, `<title>Contact</title><p>${line}</p>`))
    assert.equal(verifyContact(lead, proposed(email), seen).email, null, line)
  }
  assert.equal(verifyContact(lead, proposed(email), pages(email)).email, email, 'ordinary contact prose still keeps a unique personal mailbox')
})
