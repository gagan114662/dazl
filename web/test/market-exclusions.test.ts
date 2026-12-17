import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveSearchMarket, tinyfishMarket } from '../lib/scan/search-market.ts'

test('a trailing exclusion is never the destination of an edited search', () => {
  for (const [query, expected] of [
    ['Clinics in France excluding Canada', 'FR'],
    ['Cliniques en France sauf Canada', 'FR'],
    ['Empresas en España excepto Canadá', 'ES'],
    ['Firmen in Deutschland außer Canada', 'DE'],
    ['Companies in Portugal, not Canada', 'PT'],
    ['Hospitals in Germany except Canada', 'DE'],
  ]) {
    const market = resolveSearchMarket(query, { country: 'CA', language: 'en' })
    assert.deepEqual(tinyfishMarket(market), { location: expected }, query)
  }
})

test('excluded account and profile countries cannot leak in through locale fallback', () => {
  const ca = { country: 'CA', language: 'fr' }
  for (const query of ['Clinics excluding Canada', 'Cliniques sauf Canada', 'Clinics. Skip: firms in Canada']) {
    assert.deepEqual(tinyfishMarket(resolveSearchMarket(query, ca, ca)), {}, query)
    assert.equal(resolveSearchMarket(query, ca, { country: 'PT' }).country, 'PT', query)
  }
  assert.equal(resolveSearchMarket('Companies in France and Germany excluding Canada', ca).country, null)
  assert.equal(resolveSearchMarket('Not for profit clinics in France').country, 'FR')
  assert.equal(resolveSearchMarket('Companies not in Canada', ca).country, null)
  assert.equal(resolveSearchMarket('Companies not only in Canada').country, 'CA')
  assert.equal(resolveSearchMarket('Companies in Canada excluding franchises', ca).country, 'CA')
})

test('edited descriptions keep a negated destination out of the search market', () => {
  const ca = { country: 'CA', language: 'fr' }
  for (const [query, country] of [
    ['Clinics in France but not Canada', 'FR'],
    ['Cliniques en France mais pas au Canada', 'FR'],
    ['Empresas en España pero no en Canadá', 'ES'],
    ['Firmen in Deutschland aber nicht in Canada', 'DE'],
    ['Cliniques en France, pas au Canada', 'FR'],
    ['Businesses in France,not Canada', 'FR'],
    ['Clinics outside of Canada', null],
    ['Clinics not based in Canada', null],
  ] as const) {
    assert.equal(resolveSearchMarket(query, ca, ca).country, country, query)
  }
  assert.equal(resolveSearchMarket('Companies not only in Canada').country, 'CA')
  assert.equal(resolveSearchMarket('Outside sales reps in France', ca).country, 'FR')
  assert.equal(resolveSearchMarket('Companies hiring outside sales reps in Germany', ca).country, 'DE')
})

test('reviewed and edited exclusion lists block every excluded fallback, including the first country', () => {
  const ca = { country: 'CA', language: 'fr' }
  for (const query of [
    'Clinics. Skip: firms in Canada or Germany',
    'Clinics. Skip: in Canada and the US',
    'Cliniques. Skip: entreprises au Canada et en France',
    'Empresas. Skip: Canadá o España',
    'Clinics excluding Canada and Germany',
    'Clinics outside Canada or Germany',
    'Firmen ohne Canada und Deutschland',
  ]) {
    assert.deepEqual(tinyfishMarket(resolveSearchMarket(query, ca, ca)), {}, query)
    assert.deepEqual(tinyfishMarket(resolveSearchMarket(query, ca, { country: 'PT' })), { location: 'PT' }, query)
  }
})

test('two positive markets in another language do not inherit a single-country filter', () => {
  for (const query of ['Cliniques en France et en Belgique', 'Empresas en España y Portugal', 'Firmen in Deutschland und Österreich']) {
    assert.equal(resolveSearchMarket(query, { country: 'CA' }).country, null, query)
  }
})

test('#2257 localized country names steer the provider without making exclusions into a destination', () => {
  const ca = { country: 'CA', language: 'en' }
  for (const query of ['Cliniques en Allemagne sauf Canada', 'Empresas en Alemania excepto Canadá', 'Firmen in Deutschland außer Kanada', 'Cliniques, Allemagne. Skip: Canada']) {
    assert.deepEqual(tinyfishMarket(resolveSearchMarket(query, ca)), { location: 'DE' }, query)
  }
  for (const query of ['Firmen außer Kanada', 'Firmen. Skip: Kanada', 'Clinics. Skip: firms in Canada with franchises', 'Clinics excluding Canada with at least 20 staff']) {
    assert.deepEqual(tinyfishMarket(resolveSearchMarket(query, ca)), {}, query)
  }
  assert.deepEqual(tinyfishMarket(resolveSearchMarket('Empresas en Alemania y Francia', ca)), {})
  assert.deepEqual(tinyfishMarket(resolveSearchMarket('Empresas en Alemania, Francia', ca)), {})
  assert.deepEqual(tinyfishMarket(resolveSearchMarket('Companies in Toronto excluding Canada', ca)), {})
})

test('#2257 excluding a type of company within a country does not exclude the entire market', () => {
  assert.equal(resolveSearchMarket('Firms in Canada excluding firms in Canada with franchises').country, 'CA')
  assert.equal(resolveSearchMarket('Firms in Canada. Skip: local franchises in Canada').country, 'CA')
  assert.equal(resolveSearchMarket('Lawyers in Georgia').country, 'US')
})
