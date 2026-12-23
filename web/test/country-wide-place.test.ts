// A search of a whole country (or state) is satisfied by a company inside it. Prod, Dec 2026: "United States" searches refused
// contacts with "location mismatch San Francisco, CA vs United States", because every US state read as another place.
// Every company and page here is invented.
import test from 'node:test'
import assert from 'node:assert/strict'
import { placeAgreement } from '../lib/scan/place-agreement.ts'
import { ownAddressElsewhere } from '../lib/connectors/sitecrawl.ts'
import { contactAgreement } from '../lib/scan/contact-agreement.ts'

const inside: [string, string][] = [
  ['United States', 'Fixture Robotics Inc. San Francisco, CA 94107'],
  ['United States', 'Fixture Robotics is based in Dallas, TX.'],
  ['USA', 'Our office: 12 Sample Street, Omaha, Nebraska 68102'],
  ['Canada', 'Fixture Payroll, 40 Sample Road, Halifax, Nova Scotia'],
  ['Germany', 'Fixture GmbH is based in Leipzig, Germany.'],
  ['Texas', 'Fixture Roofing, 9 Sample Road, Lubbock, TX 79401'],
]
for (const [ask, page] of inside) test(`a ${ask} search accepts: ${page}`, () => {
  assert.equal(placeAgreement(page, [ask], 'Fixture'), 'agrees')
})

const outside: [string, string][] = [
  ['United States', 'Fixture Robotics is based in Toronto, Ontario.'],
  ['United States', 'Fixture Robotics is based in Lyon, France. We also ship to Dallas, TX.'],
  ['Canada', 'Fixture Payroll is based in Dallas, TX.'],
  ['Texas', 'Fixture Roofing is based in Denver, CO.'],
  ['Chicago, IL', 'Fixture Dental is based in Dallas, TX.'],
  ['New York City', 'Fixture Dental is based in Pico Rivera, CA.'],
]
for (const [ask, page] of outside) test(`a ${ask} search still refuses: ${page}`, () => {
  assert.equal(placeAgreement(page, [ask], 'Fixture'), 'mismatch')
})

test('a page that states no place stays unconfirmed for a country search', () => {
  assert.equal(placeAgreement('Fixture Robotics builds warehouse software.', ['United States'], 'Fixture Robotics'), 'unconfirmed')
})
test('a page listing places inside and outside the country is not taken as proof', () => {
  assert.notEqual(placeAgreement('Customers in Dallas, TX and Lyon, France.', ['United States'], 'Fixture Robotics'), 'agrees')
})
test('a contact record in a US city is attached to a United States lead, and one abroad is not', () => {
  assert.deepEqual(contactAgreement({ where: ['United States'] }, { place: 'Dallas, TX' }), { ok: true, via: 'location' })
  assert.equal(contactAgreement({ where: ['United States'] }, { place: 'Toronto, Ontario' }).ok, false)
})
test('a country code that is also a state code is not read as the state', () => {
  assert.notEqual(placeAgreement('Fixture Robotik, Leipzig, DE', ['United States'], 'Fixture Robotik'), 'agrees')
  assert.notEqual(placeAgreement('Fixture Labs, Toronto, CA', ['United States'], 'Fixture Labs'), 'agrees')
  assert.equal(placeAgreement('Fixture Labs, Dover, DE 19901', ['United States'], 'Fixture Labs'), 'agrees')
})
test('a ZIP address is elsewhere for another state or city, never for the whole United States', () => {
  const page = 'Fixture Robotics, 5 Sample Road, Omaha, NE 68102'
  assert.equal(ownAddressElsewhere(page, ['United States']), false)
  assert.equal(ownAddressElsewhere(page, ['Texas']), true)
  assert.equal(ownAddressElsewhere(page, ['Chicago, IL']), true)
})
