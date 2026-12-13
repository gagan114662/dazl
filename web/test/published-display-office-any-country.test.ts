// Lane PLACES (order J): the "own postal office" check behind a displayed published address (lib/connectors/sitecrawl.ts
// publishedDisplayOffice) was written for two countries by name: `country === 'CA' ? <Canadian shape and provinces> : <UK ones>`.
// It now takes any ISO country: the postal shape from a data table (lib/geo/postal-shapes.ts), the regions from the region table.
// Which countries display a published named address at all is a separate, unchanged decision (publishedDisplayCountry).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { publishedDisplayOffice } from '../lib/connectors/sitecrawl.ts'
import { publishedDisplayCountry } from '../lib/people/published-display.ts'
import { postalShape } from '../lib/geo/postal-shapes.ts'

const page = (statements: string[], offices: { heading: string; address: string; ownSection: boolean }[] = []) => [{ url: 'https://synthetic.example/contact', statements, offices, footerOffices: [], hiringMarkets: [] }]

test('the two countries it was written for read as before', () => {
  assert.equal(publishedDisplayOffice(page(['Synthetic Co, 12 King Street West, Toronto, ON M5H 1A1']), ['Toronto, ON'], 'Synthetic Co', 'CA'), true)
  assert.equal(publishedDisplayOffice(page(['Synthetic Co, 12 King Street West, Toronto, ON']), ['Toronto, ON'], 'Synthetic Co', 'CA'), false, 'no postal code: not a postal office')
  assert.equal(publishedDisplayOffice(page(['Synthetic Co, 1 Old Street, London EC1V 9HX']), ['London', 'UK'], 'Synthetic Co', 'GB'), true)
  assert.equal(publishedDisplayOffice(page(['Our customer Other Ltd, 1 Old Street, London EC1V 9HX']), ['London', 'UK'], 'Synthetic Co', 'GB'), false, 'a customer address is not the company office')
  assert.equal(publishedDisplayOffice(page([], [{ heading: 'Toronto, Ontario', address: '12 King Street West, Toronto, ON M5H 1A1', ownSection: true }]), ['Toronto, Ontario'], 'Synthetic Co', 'CA'), true)
  assert.equal(publishedDisplayOffice(page([], [{ heading: 'Toronto, Ontario', address: '12 King Street West, Toronto, BC V6B 1A1', ownSection: true }]), ['Toronto, Ontario'], 'Synthetic Co', 'CA'), false, 'the address names another province')
})
test('any other country is read by the same code: its own postal shape, a street, the requested place, the company as owner', () => {
  assert.equal(publishedDisplayOffice(page(['Synthetic Co, 500 Congress Avenue, Austin, TX 78701']), ['Austin, TX'], 'Synthetic Co', 'US'), true)
  assert.equal(publishedDisplayOffice(page(['Synthetic Co, 500 Congress Avenue, Austin, TX']), ['Austin, TX'], 'Synthetic Co', 'US'), false, 'no postal code')
  assert.equal(publishedDisplayOffice(page(['Synthetic Co, 500 Congress Avenue, Dallas, TX 75201']), ['Austin, TX'], 'Synthetic Co', 'US'), false, 'another city')
  assert.equal(publishedDisplayOffice(page(['Synthetic Co, 12 Viru Street, 10140 Tallinn']), ['Tallinn'], 'Synthetic Co', 'EE'), true, 'a country with no row of its own: the general shape')
  assert.equal(publishedDisplayOffice(page(['Synthetic Co, 12 Viru Street, Tallinn']), ['Tallinn'], 'Synthetic Co', 'EE'), false)
  assert.equal(publishedDisplayOffice(page(['Our partner Other OÜ, 12 Viru Street, 10140 Tallinn']), ['Tallinn'], 'Synthetic Co', 'EE'), false)
})
test('the shape table: one row per country, a general shape for the rest', () => {
  assert.equal(postalShape('CA').test('M5H 1A1'), true); assert.equal(postalShape('gb').test('EC1V 9HX'), true); assert.equal(postalShape('US').test('78701-1234'), true)
  assert.equal(postalShape('CA').test('78701'), false); assert.equal(postalShape('GB').test('M5H 1A1'), false)
  assert.equal(postalShape('EE').test('10140'), true); assert.equal(postalShape('IN').test('411001'), true); assert.equal(postalShape('EE').test('12'), false)
})
test('no country is branched on in the check; the display decision itself is unchanged', () => {
  const src = readFileSync(new URL('../lib/connectors/sitecrawl.ts', import.meta.url), 'utf8')
  const fn = src.slice(src.indexOf('export function publishedDisplayOffice'), src.indexOf('function postingStatements'))
  assert.doesNotMatch(fn, /'CA'|'GB'|Alberta|England|Ontario/)
  assert.equal(publishedDisplayCountry(['Toronto, ON']), 'CA'); assert.equal(publishedDisplayCountry(['London, UK']), 'GB'); assert.equal(publishedDisplayCountry(['Austin, TX']), null)
})
