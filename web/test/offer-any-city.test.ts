// Lane PLACES (order C2): the offer grammar (lib/scan/play-offer-text.ts) no longer carries a list of ~170 cities (New York City ...
// Oakville, Mississauga ... Tel Aviv). "Clinics in <City>" is a targeting instruction when the place resolver has answered for that city
// (lib/geo/place-registry.ts), for any city on earth; a city it has not answered for is an unverified place, whichever city it is.
// Countries, US states and the names of parts of the world stay data tables.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sameOffer, effectiveOffer } from '../lib/scan/play-offer-text.ts'
import { seedRecorded, resetGeo } from './helpers/geo-fixture.ts'

const P = 'We sell appointment booking and reminder software.'
test.beforeEach(() => resetGeo())

test('a city that was on no list is a verified place once resolved: the request only targets, the offer is unchanged', () => {
  seedRecorded(['Tallinn', 'Accra', 'Kraków', 'Dubai Marina', 'Leeds'])
  for (const q of [`Clinics in Tallinn who are hiring office managers. ${P}`, `Find agencies in Accra, Tallinn and Leeds. ${P}`, `Find clinics near Dubai Marina. ${P}`, `Tallinn dental practices hiring a receptionist. ${P}`]) {
    assert.equal(sameOffer(q, P), true, q)
    assert.equal(effectiveOffer({ seller: `${P} - https://seller.example`, query: q }, '').source !== 'conflict', true, q)
  }
})
test('a city the resolver has not answered for is unverified, whichever city it is: the sentence stays material', () => {
  for (const city of ['Tallinn', 'Leeds', 'Oakville', 'Mississauga', 'Toronto']) assert.equal(sameOffer(`Clinics in ${city} who are hiring office managers. ${P}`, P), false, city)
})
test('countries, US states and parts of the world are data: verified with nothing resolved', () => {
  for (const place of ['Canada', 'Estonia', 'Texas', 'New York', 'the UK', 'Europe', 'North America']) assert.equal(sameOffer(`Clinics in ${place} who are hiring office managers. ${P}`, P), true, place)
})
test('an obscure place that shares an ordinary word, and a product name, are never taken for a place', () => {
  seedRecorded(['Hiring', 'Tallinn'])                                // the map knows a neighbourhood called "Hiring"
  assert.equal(sameOffer(`Email providers in Hiring cost extra. ${P}`, P), false)
  assert.equal(sameOffer(`Email providers in Premium Tiers. ${P}`, P), false)
  assert.equal(sameOffer(`Email providers in Tallinn Cost Extra. ${P}`, P), false)   // a verified place followed by a predicate is still material
})
test('the source file names no city', () => {
  const src = readFileSync(new URL('../lib/scan/play-offer-text.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /mississauga|oakville|manchester\|leeds|los angeles|tel aviv|brooklyn/i)
})
