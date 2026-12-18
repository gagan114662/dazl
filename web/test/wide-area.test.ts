import { test } from 'node:test'
import assert from 'node:assert/strict'
import { areaOf, inWideArea, searchPlace } from '../lib/search/wide-area.ts'

const benchmark = 'United States, United Kingdom, Canada and Europe'

test('several countries or a continent make one wide area; one place stays the single-place rule', () => {
  assert.equal(areaOf(benchmark).wide, true)
  for (const c of ['US', 'GB', 'CA', 'FR', 'DE', 'SE']) assert.ok(areaOf(benchmark).countries.has(c), c)
  assert.equal(areaOf('Europe').wide, true)
  assert.equal(areaOf('United States and Canada').wide, true)
  for (const one of ['Auckland, New Zealand', 'Cape Town', 'Toronto, Ontario, Canada', 'New York, NY']) assert.equal(areaOf(one).wide, false, one)
  assert.equal(inWideArea('Auckland', 'Auckland, New Zealand'), null, 'single place: the usual rule decides')
})

test('a wide area keeps a company in any of its countries, or with no country stated, and refuses one elsewhere', () => {
  assert.equal(inWideArea('San Francisco, CA', benchmark), true, 'a US state is the United States')
  assert.equal(inWideArea('London, United Kingdom', benchmark), true)
  assert.equal(inWideArea('Berlin, Germany', benchmark), true, 'Europe covers Germany')
  assert.equal(inWideArea('Toronto, Canada', benchmark), true)
  assert.equal(inWideArea('Lisbon', benchmark), true, 'no country stated: not known to be outside')
  assert.equal(inWideArea(null, benchmark), true)
  assert.equal(inWideArea('Bangalore, India', benchmark), false)
  assert.equal(inWideArea('Sydney, Australia', benchmark), false)
  assert.equal(inWideArea('Sydney, Australia', 'worldwide'), true)
})

test('each search query names one place of a wide area in turn; a single place is used as typed', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(i => searchPlace(benchmark, i)), ['United States', 'United Kingdom', 'Canada', 'Europe', 'United States'])
  assert.equal(searchPlace('Auckland, New Zealand', 3), 'Auckland, New Zealand')
})

test('the target list rotates through positive countries only, including translated country names', () => {
  for (const [location, first, second] of [
    ['Allemagne et Autriche sauf la Suisse', 'Allemagne', 'Autriche'],
    ['Deutschland und Frankreich außer Österreich', 'Deutschland', 'Frankreich'],
    ['Francia y Alemania excepto Austria', 'Francia', 'Alemania'],
    ['France & Germany, excluding Austria', 'France', 'Germany'],
  ]) {
    assert.equal(areaOf(location).wide, true, location)
    assert.deepEqual([0, 1, 2].map(i => searchPlace(location, i)), [first, second, first])
    assert.equal(inWideArea('Berlin, Germany', location), true)
    assert.equal(inWideArea('Brussels, Belgium', location), false)
  }
})

test('an explicit exclusion takes precedence over a continent or worldwide, including on reviewed briefs', () => {
  assert.equal(inWideArea('Vienna, Austria', 'Europe except Austria'), false)
  assert.equal(inWideArea('Vienna, Austria', 'Europe sauf Autriche'), false)
  assert.equal(inWideArea('Zurich, Switzerland', 'Europe sauf la Suisse'), false)
  assert.equal(inWideArea('Vienna, Austria', 'Worldwide', 'Teams worldwide. Skip: Austria and Germany'), false)
  assert.equal(inWideArea('Vienna, Austria', 'Europe', 'Teams in Europe excluding distributors in Austria'), true)
  assert.equal(inWideArea('Madrid, Spain', 'Europe', 'Teams in Europe except Austria'), true)
  assert.equal(searchPlace('Belgium except Germany', 1), 'Belgium')
  assert.equal(areaOf('Belgium except Germany').wide, false)
})

test('excluded subjects are distinct from excluded places and country names keep their article', () => {
  assert.equal(inWideArea('Berlin, Germany', 'Europe', 'Teams excluding distributors in Austria and Germany'), true)
  assert.equal(inWideArea('Toronto, Ontario', 'Worldwide except Canada'), false)
  assert.equal(inWideArea('San Salvador, El Salvador', 'Worldwide except El Salvador'), false)
  assert.equal(inWideArea('Berlin, Germany', 'Europe', 'Teams. Skip: Austria and Germany'), false)
})
