// #2251: a work email the company's own page prints for a named person must not be lost because the name has letters an address
// cannot carry. Wording follows real team pages, anonymised.
import test from 'node:test'
import assert from 'node:assert/strict'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { publicPeople } from '../lib/contacts/public-schema.ts'
import { verifyBuyerEvidence } from '../lib/search/hermes-verify.ts'
import { isGenericInbox, nameBound, tiedToName } from '../lib/outreach/generic-inbox.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const COMPANY = 'Nordwind Atelier', SITE = 'nordwind.example', TEAM = `https://${SITE}/team`
const card = (name: string, title: string, email: string) => `<div><h3>${name}</h3><p>${title}</p><a href="mailto:${email}">E-Mail</a></div>`
const colleague = card('Eva Klein', 'Büroleitung', `eva.klein@${SITE}`)
async function contact(html: string, person: string, title: string, email: string | null) {
  const read = htmlToText(`<title>Team | ${COMPANY}</title><h1>${COMPANY}</h1>${html}`, true)
  const page: SeenPage = { url: TEAM, title: read.title, page_age: null, text: read.text, structured_contacts: publicPeople(read.structured) }
  const lead = { company: COMPANY, domain: SITE, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null,
    signal: `${COMPANY} is opening a second studio`, signal_date: null, evidence_url: TEAM, evidence_quote: null, date: null } as unknown as CheckedLead
  const r = await verifyBuyerEvidence(lead, [page], { domain: SITE, person, title, person_source_url: TEAM, email, email_source_url: email && TEAM },
    new Date('2026-12-20T00:00:00Z'), { narrowQuote: true, recoverPrintedMailbox: true })
  return { person: r.person, email: r.email }
}

for (const [person, title, local] of [
  ['Jörg Müller', 'Geschäftsführer', 'joerg.mueller'],
  ['Jörg Müller', 'Geschäftsführer', 'mueller.joerg'],
  ['Jörg Müller', 'Geschäftsführer', 'jorg.muller'],
  ['Nina Strauß', 'Inhaberin', 'nina.strauss'],
  ['Søren Møller', 'Direktør', 'soeren.moeller'],
  ['Paweł Małecki', 'Właściciel', 'pawel.malecki'],
]) test(`#2251 the address printed for ${person} (${local}@) is kept`, async () => {
  const email = `${local}@${SITE}`
  assert.deepEqual(await contact(card(person, title, email) + colleague, person, title, email), { person, email })
})

test('#2251 an address the research left out is recovered from the same card', async () => {
  const email = `joerg.mueller@${SITE}`
  assert.deepEqual(await contact(card('Jörg Müller', 'Geschäftsführer', email) + colleague, 'Jörg Müller', 'Geschäftsführer', null), { person: 'Jörg Müller', email })
})

const structured = (employee: object) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'Organization', name: COMPANY, employee })}</script>`
test('#2251 structured data that lists the role and the email keeps the person and their address', async () => {
  const email = `dana.ruiz@${SITE}`
  assert.deepEqual(await contact(structured({ '@type': 'Person', name: 'Dana Ruiz', jobTitle: ['Owner', 'Designer'], email: [email] }), 'Dana Ruiz', 'Owner', email), { person: 'Dana Ruiz', email })
})
test('#2251 control: several addresses in one structured record are not assigned to the person', () => {
  const [p] = publicPeople([JSON.stringify({ '@type': 'Person', name: 'Dana Ruiz', jobTitle: 'Owner', email: [`dana@${SITE}`, `office@${SITE}`] })])
  assert.equal(p.email, null)
})

test('#2251 control: a colleague with the same surname and initial keeps their own address', async () => {
  const r = await contact('<div><h3>Jörg Müller</h3><p>Geschäftsführer</p></div>' + card('Jan Mueller', 'Büroleitung', `j.mueller@${SITE}`), 'Jörg Müller', 'Geschäftsführer', `j.mueller@${SITE}`)
  assert.equal(r.email, null)
  const ascii = await contact('<div><h3>Dana Ruiz</h3><p>Owner</p></div>' + card('Diego Ruiz', 'Designer', `druiz@${SITE}`), 'Dana Ruiz', 'Owner', `druiz@${SITE}`)
  assert.equal(ascii.email, null)
})
test('#2251 control: a shared desk, another name and a stray initial are never the person\'s', async () => {
  assert.equal((await contact(card('Jörg Müller', 'Geschäftsführer', `kontakt@${SITE}`), 'Jörg Müller', 'Geschäftsführer', `kontakt@${SITE}`)).email, null)
  assert.equal(isGenericInbox(`kontakt@${SITE}`), true)
  assert.equal(nameBound('eva.klein', 'Jörg Müller'), false)
  assert.equal(nameBound('s', 'Søren Møller'), false)
  assert.equal(tiedToName('vertrieb', 'Jörg Müller'), false)
})
test('#2251 a directory that prints the surname first keeps the address that carries it', async () => {
  const email = `joerg.mueller@${SITE}`
  assert.deepEqual(await contact(`<p>Müller, Jörg ${email}</p><p>Klein, Eva eva.klein@${SITE}</p>`, 'Jörg Müller', 'Geschäftsführer', email), { person: 'Jörg Müller', email })
})
test('#2251 control: a written-out letter does not make a short name long enough, and spellings are not mixed', () => {
  assert.equal(nameBound('joe', 'Jö'), false)
  assert.equal(tiedToName('loewe', 'Anna Lö'), false)
  assert.equal(nameBound('jorg.mueller', 'Jörg Müller'), false)
  assert.equal(nameBound('eva.mueller', 'Jörg Müller'), false)
  const [p] = publicPeople([JSON.stringify({ '@type': 'Person', name: 'Dana Ruiz', email: [`dana@${SITE}`, { value: 'office' }] })])
  assert.equal(p.email, null)
})
test('#2251 control: a namesake with a middle name, or listed beside a surname-first entry, keeps their own address', async () => {
  const email = `j.mueller@${SITE}`
  for (const page of [
    `<p>Jörg Müller</p><p>Geschäftsführer</p><p>CEO Jan Peter Mueller</p><p>COO ${email}</p>`,
    `<p>Jörg Müller, Geschäftsführer</p><p>Müller, Jörg</p><p>Jan Mueller ${email}</p>`,
    `<p>Jörg Müller, Geschäftsführer</p><p>Müller, Jan ${email}</p>`,
    `<p>Jörg Müller</p><p>Geschäftsführer</p><p>CEO Jan van Mueller ${email}</p>`,
  ]) assert.equal((await contact(page, 'Jörg Müller', 'Geschäftsführer', email)).email, null, page)
})
test('#2251 the surname printed again as the business name does not take the address away', async () => {
  const email = `ruiz@${SITE}`
  assert.deepEqual(await contact(`<p>Dana M. Ruiz, Owner, Ruiz Design ${email}</p><p>Eva Klein eva.klein@${SITE}</p>`, 'Dana M. Ruiz', 'Owner', email), { person: 'Dana M. Ruiz', email })
})
test('#2251 a practice named after the buyer does not take their address away', async () => {
  const email = `druiz@${SITE}`
  assert.deepEqual(await contact(`<p>Dana Ruiz, DDS</p><p>Owner</p><p>Dr. Ruiz Family Dental ${email}</p><p>Eva Klein eva.klein@${SITE}</p>`, 'Dana Ruiz', 'Owner', email), { person: 'Dana Ruiz', email })
})

// Two people can fit a short address; only one that carries both full names is read through a written-out spelling.
test('#2251 control: a short address is not given to the buyer when a namesake is printed before it', async () => {
  const j = `j.mueller@${SITE}`, page = (...lines: string[]) => ['Jörg Müller', 'Geschäftsführer', ...lines].map(l => `<p>${l}</p>`).join('')
  for (const [email, ...lines] of [
    [j, 'Jan Mueller', 'Leiter der Werkstatt', 'Autohaus Müller GmbH', j],
    [j, 'Jan Mueller, Werkstatt, Autohaus Müller GmbH', j],
    [j, 'Jan Mueller leitet die Werkstatt der Schreinerei Müller.', j],
    [j, 'Mueller Jan', 'Werkstatt', j],
    [j, 'Jan (Hansi) Mueller', 'Werkstatt', j],
    [j, 'Jan Mueller', 'Werkstatt', 'er '.repeat(90), j],
    [`joerg@${SITE}`, 'Jörg Klein', 'Werkstatt', `joerg@${SITE}`],
  ]) assert.equal((await contact(page(...lines), 'Jörg Müller', 'Geschäftsführer', email)).email, null, lines.join(' / '))
  const druiz = `druiz@${SITE}`
  assert.equal((await contact(`<p>Dana Ruiz</p><p>Owner</p><p>Diego Ruiz</p><p>Head of the Workshop</p><p>Casa Ruiz LLC</p><p>${druiz}</p>`, 'Dana Ruiz', 'Owner', druiz)).email, null)
})
test('#2251 control: a written-out spelling needs both full names', () => {
  for (const local of ['j.mueller', 'joerg', 'mueller', 'joergm']) { assert.equal(nameBound(local, 'Jörg Müller'), false, local); assert.equal(tiedToName(local, 'Jörg Müller'), false, local) }
  assert.equal(nameBound('j.mueller', 'J. Müller'), false)
  for (const local of ['joerg.mueller', 'muellerjoerg', 'j.muller']) assert.equal(nameBound(local, 'Jörg Müller'), true, local)
  assert.equal(nameBound('nina', 'Nina Strauß'), true)
})

// #2406: another person printed on the page who fits the address takes it away from the buyer, wherever they stand around it.
const bio = 'She has run the workshop for many years and looks after every order that leaves the building, from the first sketch to delivery. '.repeat(4)
const lines = (...l: string[]) => l.map(x => `<p>${x}</p>`).join('')
const druiz = `druiz@${SITE}`, dana = `dana@${SITE}`, eva = `eva.klein@${SITE}`
for (const [label, email, html, buyer = 'Dana Ruiz'] of [
  ['1. nickname in brackets', `j.muller@${SITE}`, lines('Jan Muller', 'Owner', 'Jens (Hansi) Muller', 'Workshop', `j.muller@${SITE}`), 'Jan Muller'],
  ['1. nickname in brackets, own card', druiz, lines('Dana Ruiz', 'Owner') + card('Diego (Dee) Ruiz', 'Designer', druiz)],
  ['1. nickname in quotes', druiz, lines('Dana Ruiz', 'Owner') + card('Diego "Dee" Ruiz', 'Designer', druiz)],
  ['2. same first name, first-name address, own card', dana, lines('Dana Ruiz', 'Owner') + card('Dana Klein', 'Designer', dana)],
  ['2. same first name, first-name address', dana, lines('Dana Ruiz', 'Owner', 'Dana Klein', 'Designer', dana)],
  ['3. long text before the address', druiz, lines('Dana Ruiz', 'Owner', 'Diego Ruiz', 'Designer', bio, druiz)],
  ['3. long text in the colleague card', druiz, lines('Dana Ruiz', 'Owner') + card('Diego Ruiz', `Designer. ${bio}`, druiz)],
  ['3. long text, same first name', dana, lines('Dana Ruiz', 'Owner', 'Dana Klein', 'Designer', bio, dana)],
  ['4. address before the colleague', druiz, lines('Dana Ruiz', 'Owner', druiz, 'Diego Ruiz', 'Designer')],
  ['4. address opens the colleague card', druiz, `<div><h3>Dana Ruiz</h3><p>Owner</p></div><div><a href="mailto:${druiz}">${druiz}</a><h3>Diego Ruiz</h3><p>Designer</p></div>`],
  ['4. surname-first colleague after the address', druiz, lines('Dana Ruiz, Owner', `${druiz} Ruiz, Diego, Designer`)],
  ['4. surname-first colleague before the address', druiz, lines('Dana Ruiz, Owner', 'Ruiz, Diego, Designer', druiz)],
  ['4. address first in a list line', druiz, lines(`${druiz} Diego Ruiz, Designer`, 'Dana Ruiz, Owner')],
  ['4. first-name address before the colleague', dana, lines('Dana Ruiz', 'Owner', dana, 'Dana Klein', 'Designer')],
  ['4. address before the colleague, after a long text', druiz, lines('Dana Ruiz', 'Owner', bio, druiz, 'Diego Ruiz', 'Designer')],
]) test(`#2406 control: a colleague who also fits the address keeps it from the buyer (${label})`, async () => {
  assert.equal((await contact(html, buyer, 'Owner', email)).email, null, html)
})
for (const [label, email, html] of [
  ['colleague does not fit', druiz, lines('Dana Ruiz', 'Owner', druiz, 'Eva Klein', 'Designer', eva)],
  ['first-name address, colleague does not fit', dana, lines('Dana Ruiz', 'Owner', dana, 'Eva Klein', 'Designer', eva)],
  ['long text, colleague does not fit', druiz, lines('Dana Ruiz', 'Owner', bio, druiz, 'Eva Klein', 'Designer', eva)],
  ['namesake colleague has their own address', druiz, lines('Dana Ruiz', 'Owner', druiz, 'Diego Ruiz', 'Designer', `diego.ruiz@${SITE}`)],
  ['the buyer with a nickname', druiz, lines('Dana (Dee) Ruiz', 'Owner', druiz, 'Eva Klein', 'Designer', eva)],
]) test(`#2406 the buyer keeps their own address (${label})`, async () => {
  assert.deepEqual(await contact(html, 'Dana Ruiz', 'Owner', email), { person: 'Dana Ruiz', email }, html)
})
