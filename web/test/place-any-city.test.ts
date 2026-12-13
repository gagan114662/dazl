// Lane PLACES (order C2): the place check gives EVERY city the handling it used to give only London and New York City.
//   - a request for a city is judged at city level: the region or country written beside it is context, never enough on its own;
//   - "same name, different region" is a mismatch for every name, in every way a page writes the region ("X, Region", "X (Region)", "X Region");
//   - what the request did not write (the city's region and country) comes from the place resolver's answer, when it has one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { placeAgreement, geoTerms, cityScoped } from '../lib/scan/place-agreement.ts'
import { contactAgreement, leadPlaceLabel } from '../lib/scan/contact-agreement.ts'
import { seedRecorded, resetGeo } from './helpers/geo-fixture.ts'

test.beforeEach(() => resetGeo())

test('a city request is judged at city level for every city: its region or country alone never agrees', () => {
  for (const [where, text] of [
    [['Oakville, Ontario'], 'Synthetic Co is an Ontario company.'],
    [['Austin', 'Texas'], 'Synthetic Co proudly serves Texas.'],
    [['Austin, Texas'], 'Synthetic Co is a Texas company.'],
    [['Pune, India'], 'Synthetic Co works across India.'],
    [['Tallinn', 'Estonia'], 'Synthetic Co is an Estonia-wide provider.'],
    [['London', 'UK'], 'Synthetic Co is a UK company.'],                    // the control: what London always did
  ] as [string[], string][]) {
    assert.equal(placeAgreement(text, where, 'Synthetic Co'), 'unconfirmed', `${where.join(' + ')}: ${text}`)   // not agreement, and not "another place" either: the page is in the request's own region
    assert.equal(cityScoped(where), true, where.join(' + '))
  }
  // the city itself still agrees, and a region-only request still accepts its region
  assert.equal(placeAgreement('Synthetic Co is based in Oakville.', ['Oakville, Ontario'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in Austin, TX.', ['Austin', 'Texas'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co proudly serves Texas.', ['Texas'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in Hamburg, Germany.', ['Germany'], 'Synthetic Co'), 'agrees')
  assert.equal(cityScoped(['Texas']), false); assert.equal(cityScoped(['Germany']), false); assert.equal(cityScoped([]), false)
  assert.deepEqual(geoTerms(['Oakville, Ontario']), ['oakville, ontario', 'oakville'])
  assert.deepEqual(geoTerms(['Austin', 'Texas']), ['austin'])
})
test('same name, different region is a mismatch for every name, however the page writes the region', () => {
  for (const [where, text] of [
    [['Paris, France'], 'Synthetic Co, Paris (Texas).'],
    [['Paris, France'], 'Synthetic Co is in Paris Texas.'],
    [['Paris, France'], 'Synthetic Co is in Paris, TX.'],
    [['Oakville, Ontario'], 'Synthetic Co, Oakville (Connecticut).'],
    [['Oakville, Ontario'], 'Synthetic Co is based in Oakville, CT.'],
    [['London'], 'Synthetic Co, London (Ontario).'],                        // the control: London, as before
    [['London', 'UK'], 'Synthetic Co is in London Ontario.'],
    [['London, UK'], 'Synthetic Co is based in London, Ontario.'],
  ] as [string[], string][]) assert.equal(placeAgreement(text, where, 'Synthetic Co'), 'mismatch', `${where.join(' + ')}: ${text}`)
  // the request's own region agrees
  assert.equal(placeAgreement('Synthetic Co, Paris (France).', ['Paris, France'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in Oakville, ON.', ['Oakville, Ontario'], 'Synthetic Co'), 'agrees')
  // and a request that names the OTHER one is that other one: nothing is special about either
  assert.equal(placeAgreement('Synthetic Co is based in London, Ontario.', ['London, Ontario'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in London, UK.', ['London, Ontario'], 'Synthetic Co'), 'mismatch')
  assert.equal(placeAgreement('Synthetic Co is based in Paris, France.', ['Paris, Texas'], 'Synthetic Co'), 'mismatch')
})
test('a preposition after the city is not a region: "in London on Monday", "Paris in spring"', () => {
  assert.equal(placeAgreement('Synthetic Co opened in London on Monday.', ['London'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co opened in Paris in March or so.', ['Paris, France'], 'Synthetic Co'), 'agrees')
})
test('a bare city in the request: its region and country come from the resolver, so a namesake elsewhere is a mismatch', () => {
  const text = 'Synthetic Co is based in Oakville, Connecticut.'
  assert.equal(placeAgreement(text, ['Oakville'], 'Synthetic Co'), 'agrees')     // nothing resolved: only the name is known (as before)
  seedRecorded(['Oakville', 'Tallinn', 'Pune'])
  assert.equal(placeAgreement(text, ['Oakville'], 'Synthetic Co'), 'mismatch')
  assert.equal(placeAgreement('Synthetic Co is based in Oakville, ON.', ['Oakville'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in Oakville.', ['Oakville'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in Tallinn, Finland.', ['Tallinn'], 'Synthetic Co'), 'mismatch')
  assert.equal(placeAgreement('Synthetic Co is based in Tallinn, Estonia.', ['Tallinn'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in Pune, Kenya.', ['Pune'], 'Synthetic Co'), 'mismatch')
  assert.equal(placeAgreement('Synthetic Co is based in Pune, India.', ['Pune'], 'Synthetic Co'), 'agrees')
  // the request punctuated another way is the same request
  assert.equal(placeAgreement('Synthetic Co is based in Toronto, Ohio.', ['Toronto Canada'], 'Synthetic Co'), 'mismatch')
  assert.equal(placeAgreement('Synthetic Co is a Canada-wide firm in Canada.', ['Toronto Canada'], 'Synthetic Co'), 'unconfirmed')
})
test('a bare name two places share about equally is not given a region the request did not write', () => {
  seedRecorded(['Springfield'])
  assert.equal(placeAgreement('Synthetic Co is based in Springfield, MO.', ['Springfield'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in Springfield, IL.', ['Springfield'], 'Synthetic Co'), 'agrees')
})
test('an older or other name of the asked city is the same city, for every city the map names twice', () => {
  seedRecorded(['Mumbai', 'Bangalore'])
  assert.equal(placeAgreement('Synthetic Co is based in Bombay.', ['Mumbai'], 'Synthetic Co'), 'agrees')
  assert.equal(placeAgreement('Synthetic Co is based in Bengaluru.', ['Bangalore'], 'Synthetic Co'), 'agrees')
})
test('a contact record: the lead country comes from the resolver for any city; the label is the place as the request wrote it', () => {
  const lead = (where: string[]) => ({ company_domain: null, where, evidence: null })
  // nothing resolved: no country is known for a bare city, so the record's place is judged by its words only
  assert.equal(contactAgreement(lead(['Tallinn']), { place: 'Tallinn, Finland' }).ok, true)
  seedRecorded(['Tallinn', 'London', 'New York City', 'Oakville'])
  const refused = contactAgreement(lead(['Tallinn']), { place: 'Tallinn, Finland' })
  assert.equal(refused.ok, false); assert.match((refused as { reason: string }).reason, /location mismatch Tallinn, Finland vs Tallinn \(country FI is not the lead's\)/)
  assert.deepEqual(contactAgreement(lead(['Tallinn']), { place: 'Tallinn, Estonia' }), { ok: true, via: 'location' })
  assert.equal(contactAgreement(lead(['Oakville']), { place: 'Oakville, CT, United States' }).ok, false)
  assert.deepEqual(contactAgreement(lead(['Oakville']), { place: 'Oakville, ON, Canada' }), { ok: true, via: 'location' })
  // the controls: London and New York City, by the same code path
  assert.equal(contactAgreement(lead(['London']), { place: 'London, Canada' }).ok, false)
  assert.equal(contactAgreement(lead(['New York City']), { place: 'New York, NY, Canada' }).ok, false)
  assert.equal(leadPlaceLabel(['Tallinn']), 'Tallinn'); assert.equal(leadPlaceLabel(['Oakville, Ontario']), 'Oakville, Ontario')
  assert.equal(leadPlaceLabel(['', '  Pune ']), 'Pune'); assert.equal(leadPlaceLabel([]), 'the requested place')
})
