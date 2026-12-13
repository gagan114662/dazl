// Lane PLACES (order C2): the job-board place reading no longer carries a list of cities (lib/sources/jobboards.ts had ~75 of them:
// Toronto, Oakville, Mississauga ... and a second list of "ambiguous" names). A bare city is read from what the place resolver answered
// for it (lib/geo/place-registry.ts), so a city nobody listed is handled exactly like one that was listed, and a city the resolver has
// not answered for is handled like any unknown word, whichever city it is.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { placeIn, placeSkipReason, profilePlaceText, worldCitiesIn } from '../lib/sources/jobboards.ts'
import { forgetPlaces } from '../lib/geo/place-registry.ts'
import { seedRecorded, resetGeo } from './helpers/geo-fixture.ts'

test.beforeEach(() => resetGeo())

test('a city that was on no list resolves like one that was: its own name, in its country', () => {
  seedRecorded(['Tallinn', 'Kraków', 'Accra', 'Quito', 'Toronto', 'Mumbai'])
  for (const [q, name, country, here, elsewhere] of [
    ['agencies hiring in Tallinn', 'Tallinn', 'EE', 'Tallinn, Estonia', 'Tallinn, Finland'],
    ['agencies hiring in Kraków', 'Kraków', 'PL', 'Kraków, Poland', 'Kraków, Germany'],
    ['agencies hiring in Accra', 'Accra', 'GH', 'Accra, Ghana', 'Accra, Nigeria'],
    ['agencies hiring in Quito', 'Quito', 'EC', 'Quito', 'Quito, Peru'],
    ['agencies hiring in Toronto', 'Toronto', 'CA', 'Toronto, ON, Canada', 'Toronto, Ohio'],     // was listed: same handling
    ['agencies hiring in Mumbai', 'Mumbai', 'IN', 'Mumbai, Maharashtra, India', 'Mumbai, Kenya'],
  ] as const) {
    const p = placeIn(q)
    assert.equal(p?.name, name, q); assert.equal(p?.country, country, q)
    assert.equal(p!.ok(here), true, here); assert.equal(p!.ok(elsewhere), false, elsewhere)
    assert.equal(p!.ok('Remote'), false)
  }
})
test('a city the resolver has not answered for is unknown, whichever city it is (no name is built in)', () => {
  for (const q of ['agencies hiring in Tallinn', 'agencies hiring in Toronto', 'agencies hiring in Oakville', 'agencies hiring in Mississauga', 'agencies hiring in Mumbai']) {
    assert.equal(placeIn(q), null, q)
    assert.match(placeSkipReason(q), /^skipped_no_place:city:/, q)
  }
})
test('a bare name two places share about equally names no place and says why; written with its region it resolves', () => {
  seedRecorded(['Springfield', 'Cambridge', 'Richmond', 'Valencia', 'Santiago', 'Lagos'])
  for (const name of ['Springfield', 'Cambridge', 'Richmond', 'Santiago', 'Valencia']) {
    assert.equal(placeIn(`startups in ${name}`), null, name)
    assert.equal(placeSkipReason(`startups in ${name}`), `skipped_no_place:ambiguous:${name}`, name)
  }
  assert.equal(placeIn('startups in Lagos')?.country, 'NG')             // one place plainly carries the name (millions of residents against a village)
  assert.equal(placeIn('startups in Springfield, IL')?.name, 'Springfield, IL')
  assert.equal(placeIn('startups in Cambridge, UK')?.name, 'Cambridge')
})
test('the same rule decides every name: a name one place dominates is that place', () => {
  seedRecorded(['Manchester', 'Paris', 'Dublin', 'Melbourne', 'Portland', 'Birmingham', 'Perth'])
  // These were on the old hand list of "ambiguous" names next to Springfield; by the map's own record one place plainly carries each name.
  for (const [name, country] of [['Manchester', 'GB'], ['Paris', 'FR'], ['Dublin', 'IE'], ['Melbourne', 'AU'], ['Birmingham', 'GB'], ['Perth', 'AU']] as const) assert.equal(placeIn(`startups in ${name}`)?.country, country, name)
  assert.equal(placeIn('startups in Portland')?.name, 'Portland, OR')
  assert.equal(placeIn('startups in Paris')!.ok('Paris, Texas'), false)
  assert.equal(placeIn('startups in Paris, Texas')?.name, 'Paris, TX')   // the written region always wins over the bare name's best reading
})
test('two cities are never narrowed to one, for any pair', () => {
  seedRecorded(['Tallinn', 'Accra', 'Dubai', 'Lagos'])
  assert.equal(placeIn('agencies in Tallinn or Accra'), null)
  assert.equal(placeSkipReason('agencies in Tallinn or Accra'), 'skipped_no_place:several:Tallinn, Accra')
  assert.equal(placeSkipReason('agencies in Dubai or Lagos'), 'skipped_no_place:several:Dubai, Lagos')
  assert.deepEqual(worldCitiesIn('agencies in Tallinn, Accra and Dubai'), ['Tallinn', 'Accra', 'Dubai'])
  assert.deepEqual(worldCitiesIn('Tallinn'), ['Tallinn'])               // a place field
})
test('an older name of a city is the same city, not a second one', () => {
  seedRecorded(['Mumbai', 'Bombay', 'Bangalore', 'Bengaluru'])
  assert.deepEqual(worldCitiesIn('agencies in Bombay or Mumbai'), ['Bombay'])
  assert.equal(placeIn('agencies in Bangalore or Bengaluru')?.country, 'IN')
})
test('a small or unknown word after a preposition is not read as a city', () => {
  seedRecorded(['Hiring'])                                              // the map knows a neighbourhood of that name
  assert.equal(placeIn('We are in Hiring mode'), null)
  assert.deepEqual(worldCitiesIn('We are in Hiring mode'), [])
})
test('a profile place: a bare city of the profile country resolves; one of another country does not', () => {
  seedRecorded(['Tallinn', 'Vancouver', 'Toronto'])
  assert.equal(profilePlaceText('Tallinn', null), 'Tallinn'); assert.equal(profilePlaceText('Tallinn', 'EE'), 'Tallinn')
  assert.equal(profilePlaceText('Tallinn', 'FI'), null)                 // the profile says another country: not that city
  assert.equal(profilePlaceText('Toronto', 'CA'), 'Toronto')
  forgetPlaces()
  assert.equal(profilePlaceText('Tallinn', null), null)                 // unresolved: unknown, like any other word
})
test('the source file names no city list', () => {
  const src = readFileSync(new URL('../lib/sources/jobboards.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /WORLD_CITIES|Mississauga|Oakville|Winnipeg|springfield\|portland/)
})
