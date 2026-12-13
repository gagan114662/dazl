// Lane HARDCODING-2: the place check carries no list of cities, districts or metropolitan areas. What it knows about a place a page
// states comes from the place resolver's answer for that place (lib/geo/place-area.ts reads the map's levels, box and centre), so a town
// nobody ever listed is judged exactly like a capital. Every place below is MADE UP (test/helpers/geo-invented.ts): five continents, one
// name shared by two places of one country, one name shared across two countries.
// Replaces, each by one general rule: the list of one city's districts, the lists of cities by country, the list of metropolitan areas
// with their alternate names, the short list of world cities read as bare names, and the two-city guessed-domain rule.
import test from 'node:test'
import assert from 'node:assert/strict'
import { placeAgreement, guessedDomainNeedsPlace, eventPlaceOk, geoTerms } from '../lib/scan/place-agreement.ts'
import { seedPlaces, resetGeo } from './helpers/geo-fixture.ts'
import { INVENTED, INVENTED_PLACES } from './helpers/geo-invented.ts'

const SC = 'Synthetic Co'
const seed = (names: string[] = INVENTED_PLACES) => seedPlaces(names, INVENTED)
test.beforeEach(() => resetGeo())

test('a district the map places in the asked city is the same area; the next town along and its district are not (three continents)', async () => {
  await seed()
  for (const [city, district, otherTown, otherDistrict] of [
    ['Zarumbe', 'Old Quay', 'Mirembo', 'Mirembo Gate'],          // Africa
    ['Quillavista', 'Barrio Lunero', 'Pampa Roja', null],        // South America
    ['Tarawhiti', 'Ngaio Flat', null, null],                     // Oceania
  ] as const) {
    assert.equal(placeAgreement(`${SC} is based in ${district}.`, [city], SC), 'agrees', `${district} is in ${city}`)
    assert.equal(placeAgreement(`Our office is in ${district}. We ship everywhere.`, [city], SC), 'agrees', district)
    assert.equal(placeAgreement(`${SC} is based in ${city}.`, [city], SC), 'agrees', city)
    if (otherTown) {
      assert.equal(placeAgreement(`${SC} is based in ${otherTown}.`, [city], SC), 'mismatch', `${otherTown} is another town`)
      assert.equal(placeAgreement(`${SC}, a ${otherTown} firm, won a contract.`, [city], SC), 'mismatch', `a ${otherTown} firm`)
      assert.equal(placeAgreement(`${SC} is a ${otherTown}-based firm.`, [city], SC), 'mismatch', `${otherTown}-based`)
      // the company bound to the other town outranks an incidental mention of the asked one; bound to both, it is in the area
      assert.equal(placeAgreement(`${SC} is based in ${otherTown}. Market news from ${city}.`, [city], SC), 'mismatch')
      assert.equal(placeAgreement(`${SC} is based in ${otherTown}. Our second office is in ${district}.`, [city], SC), 'agrees')
      // the reverse request: the district of the first city is not in the second town
      assert.equal(placeAgreement(`${SC} is based in ${district}.`, [otherTown], SC), 'mismatch', `${district} is not in ${otherTown}`)
    }
    if (otherDistrict) assert.equal(placeAgreement(`${SC} is based in ${otherDistrict}.`, [city], SC), 'mismatch', `${otherDistrict} lies in the other town`)
  }
})
test('a place the map lists no city for is inside when its centre lies in the asked city\'s box, outside when it does not', async () => {
  await seed()
  assert.equal(placeAgreement(`${SC} is based in Kisima Yard.`, ['Zarumbe'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Far Market.`, ['Zarumbe'], SC), 'mismatch')
})
test('the asked city\'s own county or region is around it: never agreement, never another place', async () => {
  await seed()
  assert.equal(placeAgreement(`${SC} works across Vorani County.`, ['Zarumbe'], SC), 'unconfirmed')
  // ...while a request for the county itself takes every town the map lists under it
  assert.equal(placeAgreement(`${SC} is based in Mirembo.`, ['Vorani County'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Old Quay.`, ['Vorani County'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Pampa Roja.`, ['Vorani County'], SC), 'mismatch')
})
test('another city named on the page is a mismatch for any city, in any wording a page states a place in', async () => {
  await seed()
  for (const text of [`${SC} is based in Vellanur.`, `${SC}, a Vellanur startup, raised a seed round.`, `${SC} is a Vellanur-based startup.`, `${SC} opened its first office in Vellanur this month.`,
    `${SC} is headquartered in Vellanur. We attended a conference in Koramandal.`, `Our headquarters is in Vellanur. Our founder spoke at an event in Koramandal.`])
    assert.equal(placeAgreement(text, ['Koramandal'], SC), 'mismatch', text)
  for (const text of [`${SC} is based in Koramandal.`, `${SC} has offices in Vellanur and Koramandal.`, `${SC}, a Vellanur startup, opened an office in Koramandal.`, `${SC} is based in Koramandal, with a sales office in Vellanur.`])
    assert.equal(placeAgreement(text, ['Koramandal'], SC), 'agrees', text)
  // a small town across the world, asked for in turn
  assert.equal(placeAgreement(`${SC} is based in Soovalla.`, ['Kivilinn'], SC), 'mismatch')
  assert.equal(placeAgreement(`${SC} is based in Kivilinn.`, ['Kivilinn'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Tarawhiti.`, ['Kivilinn'], SC), 'mismatch', 'another country')
  // the quote that carries an event is held to the same reading
  assert.equal(eventPlaceOk(`${SC}, a Vellanur startup, raised a seed round`, ['Koramandal'], SC), false)
  assert.equal(eventPlaceOk(`${SC}, a Vellanur startup in Koramandal, raised a seed round`, ['Koramandal'], SC), true)
})
test('an older name the map records for the asked city is the same city', async () => {
  await seed()
  assert.equal(placeAgreement(`${SC} is based in Koromandel.`, ['Koramandal'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Villa del Quillay.`, ['Quillavista'], SC), 'agrees')
  assert.ok(geoTerms(['Koramandal']).includes('koromandel'))
})
test('one name, two places: the region or country written beside it decides, by the one shared-name rule', async () => {
  await seed()
  // the request writes its region: the other one is another place, however the page writes it
  for (const text of [`${SC} is based in Brackwater, Ohio.`, `${SC} is based in Brackwater, OH.`, `${SC}, Brackwater (Ohio).`, `${SC} is in Brackwater Ohio.`])
    assert.equal(placeAgreement(text, ['Brackwater, Texas'], SC), 'mismatch', text)
  assert.equal(placeAgreement(`${SC} is based in Brackwater, TX.`, ['Brackwater, Texas'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Brackwater, Texas.`, ['Brackwater, Ohio'], SC), 'mismatch')
  // a district of the asked one agrees; a town of the same state that is not it does not
  assert.equal(placeAgreement(`${SC} is based in Pinegate, TX.`, ['Brackwater, Texas'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Hollowmere, TX.`, ['Brackwater, Texas'], SC), 'mismatch')
  // a bare name two places share about equally is given no region the request did not write
  assert.equal(placeAgreement(`${SC} is based in Brackwater, OH.`, ['Brackwater'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Brackwater, TX.`, ['Brackwater'], SC), 'agrees')
  // one name in two countries, one place far the larger: the bare request is the larger, the other is a mismatch
  assert.equal(placeAgreement(`${SC} is based in Tessmere, Australia.`, ['Tessmere'], SC), 'mismatch')
  assert.equal(placeAgreement(`${SC} is based in Tessmere, Ontario.`, ['Tessmere'], SC), 'agrees')
  assert.equal(placeAgreement(`${SC} is based in Tessmere, Canada.`, ['Tessmere, Australia'], SC), 'mismatch')
})
test('a stated address in another town of the asked city\'s country outranks an unbound mention of the asked city, for every city', async () => {
  await seed()
  const W = ['Brackwater, Texas']
  // what the page says of the company is an address elsewhere; the asked city is only mentioned
  assert.equal(placeAgreement('Offices in Hollowmere, TX and Pinegate', W), 'mismatch')
  assert.equal(placeAgreement('Synthetic Co, 12 State St, Hollowmere, TX 76000. We also serve clients from Brackwater.', W), 'mismatch')
  assert.equal(placeAgreement('Synthetic Co in Brackwater, Ohio. News from Brackwater, Texas.', W), 'mismatch')
  // the company's own address in the asked city binds it, even beside another office
  assert.equal(placeAgreement('Synthetic Co, 5 Mill Road, Brackwater, TX 76500. Second office in Hollowmere, TX', W, SC), 'agrees')
  assert.equal(placeAgreement('Synthetic Co in Brackwater, Ohio. Our Texas office: 5 Mill Road, Brackwater, TX 76500.', W), 'agrees')
  // another party's address there does not
  assert.equal(placeAgreement('Synthetic Co in Brackwater, Ohio. Their lawyer works at 5 Mill Road, Brackwater, TX 76500.', W, SC), 'mismatch')
  assert.equal(placeAgreement('Synthetic Co in Brackwater, Ohio. Supplier address: 5 Mill Road, Brackwater, TX 76500.', W, SC), 'mismatch')
})
test('when the resolver has no answer, the page is read by its words alone: never accepted, never refused, for that reason', async () => {
  // nothing resolved at all (a failed lookup leaves the registry exactly like this)
  assert.equal(placeAgreement(`${SC} is based in Old Quay.`, ['Zarumbe'], SC), 'unconfirmed', 'an unknown name is not the asked city')
  assert.equal(placeAgreement(`${SC} is based in Mirembo.`, ['Zarumbe'], SC), 'unconfirmed', 'an unknown name is not called another place either')
  assert.equal(placeAgreement(`${SC}, a Vellanur startup, raised a seed round.`, ['Koramandal'], SC), 'unconfirmed')
  assert.equal(placeAgreement(`${SC} is based in Zarumbe.`, ['Zarumbe'], SC), 'agrees', 'the asked name itself needs no lookup')
  assert.equal(placeAgreement(`${SC} is based in Hollowmere, TX.`, ['Brackwater, Texas'], SC), 'mismatch', 'a written place with its own region is still another place')
  assert.equal(placeAgreement(`${SC} is based in Brackwater, Ohio.`, ['Brackwater, Texas'], SC), 'mismatch', 'the shared-name rule reads the written regions')
  // only the asked place resolved: an unresolved name on the page stays unknown
  await seed(['Zarumbe'])
  assert.equal(placeAgreement(`${SC} is based in Old Quay.`, ['Zarumbe'], SC), 'unconfirmed')
  assert.equal(placeAgreement(`${SC} is based in Mirembo.`, ['Zarumbe'], SC), 'unconfirmed')
  // only the page's place resolved, the request's not (and the request writes no country): nothing says where the asked place is, so
  // the page's place cannot be called another one
  resetGeo(); await seed(['Mirembo', 'Old Quay'])
  assert.equal(placeAgreement(`${SC} is based in Mirembo.`, ['Zarumbe'], SC), 'unconfirmed')
  assert.equal(placeAgreement(`${SC} is based in Old Quay.`, ['Zarumbe'], SC), 'unconfirmed')
  // ...unless the request itself writes its country: a place the map puts in another country is elsewhere
  assert.equal(placeAgreement(`${SC} is based in Mirembo.`, ['Zarumbe, Peru'], SC), 'mismatch')
})
test('an ordinary capitalised word is not read as a place: only names written where a place is written, and never a small hamlet on its own', async () => {
  await seedPlaces(['Zarumbe', 'Our', 'Hiring'], INVENTED)   // the map knows a village and a neighbourhood by those two words (recorded answers)
  for (const text of ['Our Mission is simple. We are in Hiring mode.', 'Find Us In Hiring Season.', 'Meet Our Team. Read Our Story.'])
    assert.equal(placeAgreement(text, ['Zarumbe'], SC), 'unconfirmed', text)
})
test('a guessed domain needs the site to state the place for every request place whose name is not its alone', async () => {
  assert.equal(guessedDomainNeedsPlace(['Tessmere']), false, 'nothing resolved: unknown, as for any unknown place')
  await seed()
  assert.equal(guessedDomainNeedsPlace(['Tessmere']), true, 'a namesake in another country')
  assert.equal(guessedDomainNeedsPlace(['Tessmere, Ontario']), true, 'the same place written with its region')
  assert.equal(guessedDomainNeedsPlace(['Brackwater, Texas']), true, 'a namesake in another region')
  assert.equal(guessedDomainNeedsPlace(['Santa Lumen']), true, 'a city that carries its state\'s name')
  assert.equal(guessedDomainNeedsPlace(['Zarumbe']), false, 'a name one place carries alone')
  assert.equal(guessedDomainNeedsPlace(['Kivilinn', 'Zarumbe']), false)
  assert.equal(guessedDomainNeedsPlace(['Zarumbe', 'Tessmere']), true)
  assert.equal(guessedDomainNeedsPlace([]), false)
})
