// #1435: a requested city is read through general place data (GeoNames, lib/scan/city-names.ts), not a list of named cities. A
// company's own page that writes its city in its own language names the requested city; before this, the place check read it as
// another place and refused the lead's contact (contact_location_mismatch / contact_location_unconfirmed, the largest email losses
// on #2259). The controls keep every hold: another city, the same name in another country, and an ambiguous name.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { placeAgreement } from '../lib/scan/place-agreement.ts'
import { contactAgreement } from '../lib/scan/contact-agreement.ts'

// The company's own corporate information page, as published (siemens.com, read 2026-12-24), up to its address block.
const OWN_PAGE = 'Corporate information\nKonzernzentrale\nSiemens Aktiengesellschaft\nWerner-von-Siemens-Straße 1\n80333 München\nDeutschland'

test('#1435 a company page giving its own address in the city\'s own language agrees with the requested city', () => {
  assert.equal(placeAgreement(OWN_PAGE, ['Munich, Germany'], 'Siemens Aktiengesellschaft'), 'agrees')
  assert.equal(placeAgreement('Our office is in München, Germany.', ['Munich'], 'Example Co'), 'agrees')
})

test('#1435 a city no table in the code names is read in its own language too', () => {
  assert.equal(placeAgreement('Sede legale: Via Bologna 32, 10152 Torino, Italia.', ['Turin, Italy'], 'Example S.p.A.'), 'agrees')
})

test('#1435 a request written in the city\'s own language agrees with a page using the English name', () => {
  assert.equal(placeAgreement('Example GmbH is based in Cologne, Germany.', ['Köln'], 'Example GmbH'), 'agrees')
})

test('#1435 a contact record placed in the requested city under its own-language name is attached, another city is still refused', () => {
  assert.deepEqual(contactAgreement({ where: ['Munich, Germany'] }, { place: 'München, Deutschland' }), { ok: true, via: 'location' })
  const berlin = contactAgreement({ where: ['Munich, Germany'] }, { place: 'Berlin, Deutschland' })
  assert.equal(berlin.ok, false)
  assert.match(!berlin.ok ? berlin.reason : '', /^contact rejected: location mismatch Berlin, Deutschland vs Munich, Germany/)
})

test('#1435 the other names never widen the requested city', () => {
  // another city of the same country, in the same language
  assert.equal(placeAgreement('Unser Sitz: Berlin, Deutschland.', ['Munich, Germany'], 'Beispiel GmbH'), 'mismatch')
  // the company is bound elsewhere; an incidental mention of the requested city's own-language name does not rescue it
  assert.equal(placeAgreement('Beispiel GmbH is based in Berlin, Germany. It sponsors a meetup in München.', ['Munich, Germany'], 'Beispiel GmbH'), 'mismatch')
  // the company bound to the requested city under its own-language name, as written, outranks its second office elsewhere
  assert.equal(placeAgreement('Beispiel GmbH is based in München. Our second office is in Berlin, Germany.', ['Munich, Germany'], 'Beispiel GmbH'), 'agrees')
  // an English name of the requested city written in another country is that other place
  assert.equal(placeAgreement('Our office: 4280 Tamiami Trail N, Naples, FL 34103', ['Napoli'], 'Example LLC'), 'mismatch')
})

test('#1435 an ambiguous city name gets other names only with its country', () => {
  // Hamilton is a city of several countries: alone, the Maori name of the New Zealand one confirms nothing
  assert.equal(placeAgreement('Our office is in Kirikiriroa.', ['Hamilton'], 'Example Ltd'), 'unconfirmed')
  assert.equal(placeAgreement('Our office is in Kirikiriroa.', ['Hamilton, New Zealand'], 'Example Ltd'), 'agrees')
})

test('#1435 an other name is never a short form, a nickname or the same name in another state', () => {
  // a short form of the requested city's name is a London street here
  assert.equal(placeAgreement('Example Ltd, 12 Bury St, London SW1Y 6AU', ['Bury St Edmunds'], 'Example Ltd'), 'mismatch')
  // an English nickname of a town in an English-speaking country confirms nothing
  assert.equal(placeAgreement('Example Ltd is based in Monkey Town.', ['Heywood'], 'Example Ltd'), 'unconfirmed')
  // the request gives no state: Saint Joseph, Michigan is not the St. Joseph of the place data (Missouri)
  assert.equal(placeAgreement('Example Co is based in Saint Joseph, Michigan.', ['St. Joseph'], 'Example Co'), 'mismatch')
  assert.equal(placeAgreement('Example Co is based in Saint Joseph, Missouri.', ['St. Joseph'], 'Example Co'), 'agrees')
})
